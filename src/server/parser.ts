import { createHash } from 'node:crypto';
import type { Thread, Tokens, Turn, UsageEvent } from '../shared/types.js';
import { tokenFields } from '../shared/types.js';

export const PARSER_VERSION = 1;
export const hash = (v: unknown) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex').slice(0, 24);
export function milliseconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 100_000_000_000 ? value * 1000 : value;
  if (typeof value === 'string') { const n = Date.parse(value); return Number.isFinite(n) ? n : null; }
  return null;
}
const value = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
export function tokens(raw: any): Tokens {
  const input = value(raw?.input_tokens), output = value(raw?.output_tokens);
  return {
    input, output, cached: value(raw?.cached_input_tokens), write: value(raw?.cache_write_input_tokens),
    reasoning: value(raw?.reasoning_output_tokens),
    total: input !== null && output !== null ? input + output : value(raw?.total_tokens),
  };
}
const zero = (): Tokens => ({ input: 0, cached: 0, write: 0, output: 0, reasoning: 0, total: 0 });
function add(a: Tokens, b: Tokens): Tokens {
  return Object.fromEntries(tokenFields.map(k => [k, a[k] === null || b[k] === null ? null : a[k]! + b[k]!])) as Tokens;
}
function subtract(a: Tokens, b: Tokens): Tokens {
  return Object.fromEntries(tokenFields.map(k => [k, a[k] === null || b[k] === null ? null : a[k]! - b[k]!])) as Tokens;
}
export interface ParserState {
  version: number; threadId: string; turnId: string | null; model: string | null; provider: string;
  account: string; previous: Tokens | null; pending: Tokens; sum: Tokens;
  checkpoint: Tokens | null; checkpointSum: Tokens | null; reset: boolean; events: number;
}
export interface ParserSink {
  event(event: UsageEvent): boolean;
  turn(turn: Turn): void;
  patch(threadId: string, patch: Partial<Thread>): void;
  issue(code: string, threadId: string | null): void;
}
export class RolloutParser {
  state: ParserState;
  constructor(thread: Thread, private sink: ParserSink, state?: ParserState) {
    this.state = state || {
      version: PARSER_VERSION, threadId: thread.id, turnId: null, model: null,
      provider: thread.provider, account: thread.account, previous: null, pending: zero(), sum: zero(),
      checkpoint: null, checkpointSum: null, reset: false, events: 0,
    };
  }
  private emit(usage: Tokens, id: string, at: number, quality: UsageEvent['quality'], owner = this.state.threadId, turnId = this.state.turnId) {
    if (usage.total === null) this.sink.issue('unknown_tokens', owner);
    if (usage.input !== null && ((usage.cached || 0) + (usage.write || 0) > usage.input)) this.sink.issue('invalid_cache', owner);
    const event: UsageEvent = { ...usage, id, at, quality, threadId: owner, turnId, model: this.state.model, provider: this.state.provider };
    const added = this.sink.event(event);
    if (added) { this.state.sum = add(this.state.sum, usage); this.state.events++; }
    return added;
  }
  feed(e: any, position: number) {
    if (!e || typeof e !== 'object' || typeof e.type !== 'string') { this.sink.issue('unknown_format', this.state.threadId); return; }
    const p = e.payload || {}, s = this.state;
    const at = milliseconds(e.timestamp);
    if (e.type === 'session_meta') {
      s.threadId = p.id || p.session_id || s.threadId;
      s.provider = p.model_provider || s.provider;
      s.account = p.creator_account_id ? hash(p.creator_account_id) : s.account;
      const source = typeof p.source === 'string' ? p.source : JSON.stringify(p.source || 'unknown');
      const spawn = p.source?.subagent?.thread_spawn;
      this.sink.patch(s.threadId, {
        originator: p.originator || null, source, provider: s.provider, account: s.account,
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.forked_from_id ? { forkedFrom: p.forked_from_id } : {}),
        ...(spawn?.parent_thread_id ? { parentId: spawn.parent_thread_id, kind: 'subagent' } : {}),
        ...((p.thread_source === 'guardian_review' || p.source?.subagent?.other === 'guardian') ? { kind: 'service' } : {}),
      });
    }
    if (e.type === 'turn_context') {
      s.model = typeof p.model === 'string' ? p.model : s.model;
      s.turnId = p.turn_id || s.turnId;
    }
    if (e.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_settings?.model) s.model = p.thread_settings.model;
    if ((e.type === 'event_msg' && p.type === 'model_rerouted') || e.type === 'model_rerouted') s.model = p.to_model || p.toModel || s.model;
    if (e.type === 'token_usage_record') {
      if (at === null) { this.sink.issue('missing_timestamp', s.threadId); return; }
      const usage = tokens(p.usage), owner = p.thread_id || s.threadId;
      const id = p.response_id ? `${s.account}:response:${p.response_id}` : `${s.account}:record:${owner}:${e.ordinal ?? position}`;
      if (this.emit(usage, id, at, 'record', owner, p.turn_id || s.turnId)) s.pending = add(s.pending, usage);
      return;
    }
    if (e.type === 'event_msg' && p.type === 'token_count') {
      const raw = p.info?.total_token_usage;
      if (!raw) return;
      const current = tokens(raw);
      let delta = subtract(current, s.previous || zero());
      if (tokenFields.some(k => delta[k] !== null && delta[k]! < 0)) {
        s.reset = true;
        this.sink.issue('counter_reset', s.threadId);
        // A new counter sequence is only attributable when its complete initial
        // value is also the explicitly reported last request. Otherwise retain
        // modern records and flag the unresolvable legacy boundary.
        const last = tokens(p.info?.last_token_usage);
        delta = current.total !== null && current.total === last.total ? current : s.pending;
      }
      const residual = subtract(delta, s.pending);
      if (residual.total !== null && residual.total > 0) {
        if (tokenFields.some(k => residual[k] !== null && residual[k]! < 0)) this.sink.issue('checkpoint_conflict', s.threadId);
        else if (at === null) this.sink.issue('missing_timestamp', s.threadId);
        else {
          const identity = s.turnId || s.threadId;
          const id = `${s.account}:legacy:${identity}:${hash(current)}`;
          this.emit(residual, id, at, 'legacy');
        }
      }
      s.previous = current; s.pending = zero();
      s.checkpoint = current; s.checkpointSum = { ...s.sum };
    }
    if (e.type === 'event_msg' && ['task_started','task_complete','turn_aborted'].includes(p.type)) {
      const turnId = p.turn_id || s.turnId;
      if (turnId) {
        if (p.type === 'task_started') s.turnId = turnId;
        this.sink.turn({ id: turnId, threadId: s.threadId,
          start: milliseconds(p.started_at) ?? (p.type === 'task_started' ? at : null),
          end: milliseconds(p.completed_at) ?? (p.type === 'task_started' ? null : at),
          duration: value(p.duration_ms),
          status: p.type === 'task_started' ? 'inProgress' : p.type === 'task_complete' ? 'completed' : 'interrupted',
        });
      }
    }
    if (at !== null && ((e.type === 'response_item' && p.type === 'message' && ['user','assistant'].includes(p.role)) ||
      (e.type === 'event_msg' && ['user_message','agent_message'].includes(p.type)))) {
      this.sink.patch(s.threadId, { lastMessageAt: at });
    }
  }
  reconciliation(): string | null {
    const s = this.state;
    if (!s.checkpoint || !s.checkpointSum || s.reset) return null;
    return tokenFields.some(k => s.checkpoint![k] !== null && s.checkpointSum![k] !== null && s.checkpoint![k] !== s.checkpointSum![k]) ? 'reconciliation_mismatch' : null;
  }
}
