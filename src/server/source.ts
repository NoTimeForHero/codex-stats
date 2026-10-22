import fs from 'node:fs';
import path from 'node:path';
import type { Thread, Turn } from '../shared/types.js';
import { findDatabase, openSource } from './db.js';
import { hash, milliseconds } from './parser.js';

export interface Catalog { threads: Thread[]; paths: Map<string,string>; turns: Turn[]; remote: Record<string,number>; issues: string[] }
export function blankThread(id: string): Thread {
  return { id, title: 'Без названия', createdAt: 0, catalogAt: 0, lastMessageAt: null,
    originator: null, source: 'unknown', kind: 'user', parentId: null, forkedFrom: null,
    provider: 'unknown', model: null, projectId: 'unknown', project: 'Без проекта', cwd: '',
    archived: false, dbTokens: null, available: false, account: 'local' };
}
export function readCatalog(root: string): Catalog {
  const result: Catalog = { threads: [], paths: new Map(), turns: [], remote: {}, issues: [] };
  const file = findDatabase(root, 'state', 'threads');
  if (file) {
    const db = openSource(file);
    try {
      const names = new Map<string,string>();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='projects'").get()) for (const r of db.prepare('SELECT id,name FROM projects').all() as any[]) names.set(r.id, r.name);
      const cols = new Set((db.prepare('PRAGMA table_info(threads)').all() as any[]).map(r => r.name));
      const wanted = ['id','title','name','created_at','created_at_ms','updated_at','recency_at','rollout_path','originator','source','thread_source','model_provider','model','project_id','cwd','archived','tokens_used','creator_account_id'];
      const created=cols.has('created_at_ms')?'created_at_ms':cols.has('created_at')?'created_at':'id';
      const rows = db.prepare(`SELECT ${wanted.filter(n => cols.has(n)).join(',')} FROM threads ORDER BY ${created} ASC`).all() as any[];
      const parents = new Map<string,string>();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='thread_spawn_edges'").get()) for (const r of db.prepare('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges').all() as any[]) parents.set(r.child_thread_id,r.parent_thread_id);
      for (const r of rows) {
        let source: any = {}; try { source = JSON.parse(r.source); } catch { /* string source */ }
        const cwd = r.cwd || '', parentId = parents.get(r.id) || source?.subagent?.thread_spawn?.parent_thread_id || null;
        const kind = r.thread_source === 'guardian_review' || source?.subagent?.other === 'guardian' ? 'service' : parentId || r.thread_source === 'subagent' || source?.subagent ? 'subagent' : 'user';
        const projectId = r.project_id ? `project:${r.project_id}` : cwd ? `cwd:${cwd.replace(/\\/g,'/').toLowerCase()}` : 'unknown';
        result.threads.push({ ...blankThread(r.id), title: r.name || r.title || 'Без названия', createdAt: r.created_at_ms || milliseconds(r.created_at) || 0,
          catalogAt: milliseconds(r.recency_at ?? r.updated_at) || 0, originator: r.originator || null, source: r.source || 'unknown', kind, parentId,
          provider: r.model_provider || 'unknown', model: r.model || null, projectId,
          project: names.get(r.project_id) || (cwd ? path.win32.basename(cwd.replace(/\/$/,'')) || cwd : 'Без проекта'), cwd,
          archived: !!r.archived, dbTokens: r.tokens_used ?? null, account: r.creator_account_id ? hash(r.creator_account_id) : 'local' });
        if (r.rollout_path) result.paths.set(r.id, r.rollout_path);
      }
    } catch { result.issues.push('state_schema_unsupported'); }
    finally { db.close(); }
  } else result.issues.push('state_db_missing');
  const history = findDatabase(root, 'thread_history', 'thread_turns');
  if (history) {
    const db = openSource(history);
    try {
      for (const r of db.prepare('SELECT thread_id,turn_id,status,started_at,completed_at,duration_ms FROM thread_turns').all() as any[]) {
        result.turns.push({ id: r.turn_id, threadId: r.thread_id, start: milliseconds(r.started_at), end: milliseconds(r.completed_at), duration: r.duration_ms, status: r.status });
      }
      const dates = db.prepare("SELECT thread_id,MAX(COALESCE(completed_at_ms,created_at_ms)) AS at FROM thread_items WHERE item_type IN ('userMessage','agentMessage') GROUP BY thread_id").all() as any[];
      const map = new Map(result.threads.map(t => [t.id,t]));
      for (const r of dates) { const thread=map.get(r.thread_id); if (thread && r.at) thread.lastMessageAt = r.at; }
    } catch { result.issues.push('history_schema_unsupported'); }
    finally { db.close(); }
  }
  const app = path.join(root,'sqlite','codex-dev.db');
  if (fs.existsSync(app)) {
    const db = openSource(app);
    try {
      for (const r of db.prepare('SELECT h.host_kind AS kind,COUNT(*) AS n FROM local_thread_catalog c JOIN local_thread_catalog_hosts h ON h.host_id=c.host_id GROUP BY h.host_kind').all() as any[]) if (r.kind !== 'local') result.remote[r.kind] = r.n;
    } catch { result.issues.push('gui_catalog_unsupported'); }
    finally { db.close(); }
  }
  return result;
}
export function isDesktop(thread: Thread, all: Map<string,Thread>, seen = new Set<string>()): boolean {
  if (seen.has(thread.id)) return false; seen.add(thread.id);
  // Spawn lineage identifies the user-facing client; helper processes can carry
  // a CLI originator even when their parent task was started in Desktop.
  if (thread.parentId && all.has(thread.parentId)) return isDesktop(all.get(thread.parentId)!,all,seen);
  if (thread.originator === 'codex-tui' || thread.source === 'cli') return false;
  return thread.originator === 'Codex Desktop' || thread.source === 'vscode';
}
