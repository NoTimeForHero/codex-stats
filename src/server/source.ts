import fs from 'node:fs';
import path from 'node:path';
import type { Thread, Turn } from '../shared/types.js';
import { findDatabase, openSource } from './db.js';
import { hash, milliseconds } from './parser.js';

export interface Catalog { threads: Thread[]; paths: Map<string,string>; turns: Turn[]; remote: Record<string,number>; issues: string[]; remoteThreads?:{kind:string;id:string}[] }
export const threadMetadataColumns=['id','title','name','created_at','created_at_ms','updated_at','recency_at','rollout_path','originator','source','thread_source','model_provider','model','project_id','cwd','archived','tokens_used','creator_account_id'] as const;
export interface CatalogMetadata {
  threads:Record<string,any>[];projects:{id:string;name:string}[];parents:{parent_thread_id:string;child_thread_id:string}[];
  turns:Record<string,any>[];dates:{thread_id:string;at:number|null}[];issues:string[];
  remoteThreads?:{kind:string;id:string}[];
}
export interface CatalogOptions { mapPath?:(value:string)=>string; projectScope?:string; caseSensitivePaths?:boolean }
export function blankThread(id: string): Thread {
  return { id, title: 'Без названия', createdAt: 0, catalogAt: 0, lastMessageAt: null,
    originator: null, source: 'unknown', kind: 'user', parentId: null, forkedFrom: null,
    provider: 'unknown', model: null, projectId: 'unknown', project: 'Без проекта', cwd: '',
    archived: false, dbTokens: null, available: false, account: 'local' };
}
export function catalogFromMetadata(metadata:CatalogMetadata,options:CatalogOptions={}):Catalog {
  const result:Catalog={threads:[],paths:new Map(),turns:[],remote:{},issues:[...metadata.issues],remoteThreads:[]};
  const names=new Map(metadata.projects.map(r=>[r.id,r.name])),parents=new Map(metadata.parents.map(r=>[r.child_thread_id,r.parent_thread_id]));
  for(const r of metadata.threads){
    if(typeof r.id!=='string'||!r.id){result.issues.push('state_schema_unsupported');continue;}
    let source:any={};try{source=typeof r.source==='string'?JSON.parse(r.source):r.source||{};}catch{/* plain string source */}
    const cwd=typeof r.cwd==='string'?r.cwd:'',parentId=parents.get(r.id)||source?.subagent?.thread_spawn?.parent_thread_id||null;
    const kind=r.thread_source==='guardian_review'||source?.subagent?.other==='guardian'?'service':parentId||r.thread_source==='subagent'||source?.subagent?'subagent':'user';
    const normalized=cwd.replace(/\\/g,'/');
    const projectId=r.project_id?`project:${r.project_id}`:cwd?`cwd:${options.caseSensitivePaths?normalized:normalized.toLowerCase()}`:'unknown';
    result.threads.push({...blankThread(r.id),title:r.name||r.title||'Без названия',createdAt:r.created_at_ms||milliseconds(r.created_at)||0,
      catalogAt:milliseconds(r.recency_at??r.updated_at)||0,originator:r.originator||null,source:typeof r.source==='string'?r.source:r.source?JSON.stringify(r.source):'unknown',kind,parentId,
      provider:r.model_provider||'unknown',model:r.model||null,projectId:projectId.startsWith('cwd:')?`${options.projectScope||''}${projectId}`:projectId,
      project:names.get(r.project_id)||(cwd?path.win32.basename(cwd.replace(/\/$/,''))||cwd:'Без проекта'),cwd,
      archived:!!r.archived,dbTokens:r.tokens_used??null,account:r.creator_account_id?hash(r.creator_account_id):'local'});
    if(typeof r.rollout_path==='string'&&r.rollout_path){
      try{result.paths.set(r.id,options.mapPath?options.mapPath(r.rollout_path):r.rollout_path);}
      catch{result.issues.push('wsl_path_unsupported');}
    }
  }
  for(const r of metadata.turns)result.turns.push({id:r.turn_id,threadId:r.thread_id,start:milliseconds(r.started_at),end:milliseconds(r.completed_at),duration:r.duration_ms??null,status:r.status||'unknown'});
  const threads=new Map(result.threads.map(t=>[t.id,t]));
  for(const r of metadata.dates){const thread=threads.get(r.thread_id);if(thread&&r.at)thread.lastMessageAt=r.at;}
  for(const r of metadata.remoteThreads||[])if(r.kind!=='local'){
    result.remote[r.kind]=(Object.hasOwn(result.remote,r.kind)?result.remote[r.kind]:0)+1;
    result.remoteThreads!.push({kind:r.kind,id:r.id});
  }
  return result;
}
export function readCatalog(root: string): Catalog {
  const metadata:CatalogMetadata={threads:[],projects:[],parents:[],turns:[],dates:[],issues:[],remoteThreads:[]};
  const file = findDatabase(root, 'state', 'threads');
  if (file) {
    const db = openSource(file);
    try {
      db.exec('BEGIN');
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='projects'").get()) metadata.projects=db.prepare('SELECT id,name FROM projects').all() as any[];
      const cols = new Set((db.prepare('PRAGMA table_info(threads)').all() as any[]).map(r => r.name));
      const created=cols.has('created_at_ms')?'created_at_ms':cols.has('created_at')?'created_at':'id';
      metadata.threads=db.prepare(`SELECT ${threadMetadataColumns.filter(n=>cols.has(n)).join(',')} FROM threads ORDER BY ${created} ASC`).all() as any[];
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='thread_spawn_edges'").get())metadata.parents=db.prepare('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges').all() as any[];
    } catch { metadata.issues.push('state_schema_unsupported'); }
    finally { db.close(); }
  } else metadata.issues.push('state_db_missing');
  const history = findDatabase(root, 'thread_history', 'thread_turns');
  if (history) {
    const db = openSource(history);
    try {
      db.exec('BEGIN');
      metadata.turns=db.prepare('SELECT thread_id,turn_id,status,started_at,completed_at,duration_ms FROM thread_turns').all() as any[];
      metadata.dates=db.prepare("SELECT thread_id,MAX(COALESCE(completed_at_ms,created_at_ms)) AS at FROM thread_items WHERE item_type IN ('userMessage','agentMessage') GROUP BY thread_id").all() as any[];
    } catch { metadata.issues.push('history_schema_unsupported'); }
    finally { db.close(); }
  }
  const app = path.join(root,'sqlite','codex-dev.db');
  if (fs.existsSync(app)) {
    const db = openSource(app);
    try {
      db.exec('BEGIN');
      metadata.remoteThreads=db.prepare('SELECT h.host_kind AS kind,c.thread_id AS id FROM local_thread_catalog c JOIN local_thread_catalog_hosts h ON h.host_id=c.host_id').all() as any[];
    } catch { metadata.issues.push('gui_catalog_unsupported'); }
    finally { db.close(); }
  }
  return catalogFromMetadata(metadata);
}
export function sessionClient(thread: Thread, all: Map<string,Thread>, seen = new Set<string>()): 'desktop' | 'cli' | 'unknown' {
  if (seen.has(thread.id)) return 'unknown';
  seen.add(thread.id);
  // Spawn lineage identifies the user-facing client; helper processes can carry
  // different client metadata than the task that started them.
  const parent = thread.parentId ? all.get(thread.parentId) : undefined;
  if (parent) return sessionClient(parent, all, seen);
  if (thread.source === 'cli' || thread.source === 'exec' || thread.originator === 'codex-tui' || thread.originator === 'codex_exec') return 'cli';
  if (thread.originator === 'Codex Desktop' || thread.source === 'vscode') return 'desktop';
  return 'unknown';
}
