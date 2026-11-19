import { createHash } from 'node:crypto';
import type { SpeedMode, Thread, Tokens, Turn, UsageEvent } from '../shared/types.js';
import { tokenFields } from '../shared/types.js';

export const PARSER_VERSION = 6;
export const WEEKLY_LIMIT_MINUTES = 7 * 24 * 60;
export interface WeeklyLimitSnapshot {
  observedAt: number;
  resetsAt: number | null;
}
export const hash = (v: unknown) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex').slice(0, 24);
export function milliseconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 100_000_000_000 ? value * 1000 : value;
  if (typeof value === 'string') { const n = Date.parse(value); return Number.isFinite(n) ? n : null; }
  return null;
}
const value = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
function speedMode(value: unknown): SpeedMode | undefined {
  if (typeof value !== 'string' || !value) return;
  switch (value) {
    case 'auto':
    case 'default':
    case 'standard': return 'standard';
    case 'priority':
    case 'fast': return 'fast';
    case 'ultrafast': return 'ultrafast';
    default: return 'other';
  }
}
export function speedEvidence(event: UsageEvent) {
  return event.speedFromResponse ? 2 : event.speed ? 1 : 0;
}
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
function remaining(a: Tokens, covered: Tokens): Tokens {
  return Object.fromEntries(tokenFields.map(k => [k, a[k] === null || covered[k] === null ? null : Math.max(0, a[k]! - covered[k]!)])) as Tokens;
}
export interface ParserState {
  version: number; threadId: string; turnId: string | null; model: string | null; provider: string;
  threadSpeed?: SpeedMode;
  turnSpeed?: { id: string; speed: SpeedMode };
  account: string; previous: Tokens | null; pending: Tokens; sum: Tokens;
  checkpoint: Tokens | null; checkpointSum: Tokens | null; recordCheckpoint: Tokens | null;
  checkpointRecord: Tokens | null; reset: boolean; events: number;
  forkedFrom: string | null; firstRecordOwner: string | null; lastRecord: Tokens | null;
  counterBase: Tokens; recordBase: Tokens;
  weeklyLimit?: WeeklyLimitSnapshot;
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
      checkpoint: null, checkpointSum: null, recordCheckpoint: null, checkpointRecord: null, reset: false, events: 0,
      forkedFrom:thread.forkedFrom,firstRecordOwner:null,lastRecord:null,counterBase:zero(),recordBase:zero(),
    };
  }
  private emit(usage: Tokens, id: string, at: number, quality: UsageEvent['quality'], owner = this.state.threadId, turnId = this.state.turnId, responseSpeed?: SpeedMode) {
    if (usage.total === null) this.sink.issue('unknown_tokens', owner);
    if (usage.input !== null && ((usage.cached || 0) + (usage.write || 0) > usage.input)) this.sink.issue('invalid_cache', owner);
    const event: UsageEvent = { ...usage, id, at, quality, threadId: owner, turnId, model: this.state.model, provider: this.state.provider };
    if (responseSpeed) {
      event.speed = responseSpeed;
      event.speedFromResponse = true;
    } else if (quality === 'record' && owner === this.state.threadId) {
      event.speed = this.state.turnSpeed?.id === turnId ? this.state.turnSpeed.speed : this.state.threadSpeed;
    }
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
      s.threadSpeed = speedMode(p.service_tier);
      s.turnSpeed = undefined;
      s.account = p.creator_account_id ? hash(p.creator_account_id) : s.account;
      s.forkedFrom=p.forked_from_id||s.forkedFrom;
      const source = typeof p.source === 'string' ? p.source : p.source ? JSON.stringify(p.source) : null;
      const spawn = p.source?.subagent?.thread_spawn;
      this.sink.patch(s.threadId, {
        ...(p.originator ? {originator:p.originator} : {}), ...(source ? {source} : {}), provider: s.provider, account: s.account,
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.forked_from_id ? { forkedFrom: p.forked_from_id } : {}),
        ...(spawn?.parent_thread_id ? { parentId: spawn.parent_thread_id, kind: 'subagent' } : {}),
        ...((p.thread_source === 'guardian_review' || p.source?.subagent?.other === 'guardian') ? { kind: 'service' } : {}),
      });
    }
    if (e.type === 'turn_context') {
      s.model = typeof p.model === 'string' ? p.model : s.model;
      s.turnId = p.turn_id || s.turnId;
      if (s.turnSpeed?.id !== s.turnId) s.turnSpeed = undefined;
      if (s.turnId && Object.hasOwn(p, 'service_tier')) {
        const speed = speedMode(p.service_tier);
        s.turnSpeed = speed ? { id: s.turnId, speed } : undefined;
      }
    }
    if (e.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_settings) {
      s.model = p.thread_settings.model || s.model;
      s.threadSpeed = speedMode(p.thread_settings.service_tier);
    }
    if ((e.type === 'event_msg' && p.type === 'model_rerouted') || e.type === 'model_rerouted') s.model = p.to_model || p.toModel || s.model;
    if (e.type === 'token_usage_record') {
      if (at === null) { this.sink.issue('missing_timestamp', s.threadId); return; }
      const usage = tokens(p.usage), owner = p.thread_id || s.threadId;
      const id = p.response_id ? `${s.account}:response:${p.response_id}` : `${s.account}:record:${owner}:${e.ordinal ?? position}`;
      if (s.events===0 && s.forkedFrom && owner===s.threadId && p.thread_token_usage) {
        const initial=subtract(tokens(p.thread_token_usage),usage);
        if (tokenFields.every(k=>initial[k]===null||initial[k]!>=0)) s.recordBase=initial;
      }
      const responseSpeed = speedMode(p.response_service_tier ?? p.usage?.service_tier ?? p.service_tier);
      if (this.emit(usage, id, at, 'record', owner, p.turn_id || s.turnId, responseSpeed)) {
        s.firstRecordOwner ||= owner;s.lastRecord=usage;
        s.pending = add(s.pending, usage);
        if (p.thread_token_usage) s.recordCheckpoint=subtract(tokens(p.thread_token_usage),s.recordBase);
      }
      return;
    }
    if (e.type === 'event_msg' && p.type === 'token_count') {
      const limits = p.rate_limits;
      if (at !== null && limits && (limits.limit_id == null || limits.limit_id === 'codex') &&
          at >= (s.weeklyLimit?.observedAt ?? -Infinity)) {
        const window = [limits.primary, limits.secondary].find(window => window?.window_minutes === WEEKLY_LIMIT_MINUTES);
        const seconds = window?.resets_at;
        if (seconds === null || (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8.64e12)) {
          s.weeklyLimit = { observedAt: at, resetsAt: seconds === null ? null : seconds * 1000 };
        }
      }
      const raw = p.info?.total_token_usage;
      if (!raw) return;
      const current = tokens(raw);
      let delta = subtract(current, s.previous || zero());
      const last=tokens(p.info?.last_token_usage);
      // Some forks copy cumulative counters but omit their parent transcript.
      // The first own request is identifiable through the explicit last usage;
      // inherited counters are a baseline, not newly spent tokens of the fork.
      if (!s.previous && s.forkedFrom && current.total!==null && last.total!==null && current.total>last.total) {
        const modernStart=s.firstRecordOwner===s.threadId && s.lastRecord &&
          tokenFields.every(k=>last[k]===null||s.lastRecord![k]===null||last[k]===s.lastRecord![k]);
        const covered=modernStart ? s.pending : !s.firstRecordOwner ? last : null;
        if (covered?.total!==null && covered?.total!==undefined && current.total>=covered.total) {
          const baseline=subtract(current,covered);
          if (tokenFields.every(k=>baseline[k]===null||baseline[k]!>=0)) {
            s.counterBase=baseline;delta=covered;
            this.sink.issue('fork_counter_baseline',s.threadId);
          }
        }
      }
      if (tokenFields.some(k => delta[k] !== null && delta[k]! < 0)) {
        s.reset = true;
        this.sink.issue('counter_reset', s.threadId);
        // A new counter sequence is only attributable when its complete initial
        // value is also the explicitly reported last request. Otherwise retain
        // modern records and flag the unresolvable legacy boundary.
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
      // A GUI notification may cover only an earlier prefix of the modern
      // records. Keep their uncovered balance until a later notification catches
      // up; clearing it here would reconstruct the same usage as legacy later.
      s.pending = remaining(s.pending, delta);
      s.previous = current;
      s.checkpoint = subtract(current,s.counterBase); s.checkpointSum = { ...s.sum };
      s.checkpointRecord = s.recordCheckpoint ? {...s.recordCheckpoint} : null;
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
    const mismatch=tokenFields.some(k => s.checkpoint![k] !== null && s.checkpointSum![k] !== null && s.checkpoint![k] !== s.checkpointSum![k]);
    if(!mismatch)return null;
    const recordsMatch=s.checkpointRecord?.total !== null && s.checkpointRecord?.total !== undefined &&
      tokenFields.every(k=>s.checkpointRecord![k]===null||s.checkpointSum![k]===null||s.checkpointRecord![k]===s.checkpointSum![k]);
    const checkpointBehind=tokenFields.every(k=>s.checkpoint![k]===null||s.checkpointSum![k]===null||s.checkpoint![k]!<=s.checkpointSum![k]!);
    return recordsMatch && checkpointBehind?'gui_counter_lag':'reconciliation_mismatch';
  }
}
