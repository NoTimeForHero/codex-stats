import fs from 'node:fs';
import path from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import type { ImportIssue, ImportReport, Thread, Turn, UsageEvent } from '../shared/types.js';
import { openIndex } from './db.js';
import { PARSER_VERSION, RolloutParser, hash, type ParserState } from './parser.js';
import { blankThread, readCatalog } from './source.js';

export interface Progress { completed: number; total: number; phase: string }
type StoredFile = { path: string; size: number; mtime: number; birth: number; head: string; offset: number; state: string; issues: string };
export function mergeTurn(old: Turn | undefined, turn: Turn): Turn {
  if (!old) return turn;
  // A copied historical turn keeps its original owner. Catalogs are imported in
  // creation order, followed by journals; new start markers cannot erase a finish.
  const start = old.start === null ? turn.start : turn.start === null ? old.start : Math.min(old.start,turn.start);
  const end = turn.end ?? old.end;
  return { ...old, start, end, duration: turn.duration ?? old.duration, status: end !== null && turn.status === 'inProgress' ? old.status : turn.status };
}
async function readLines(file: string, start: number, size: number, onLine: (line: string, position: number) => void, onLarge: () => void) {
  const compressed = file.endsWith('.zst');
  if (!size || (!compressed && start >= size)) return start;
  const source = fs.createReadStream(file, compressed ? {} : { start, end: size-1 });
  const stream = compressed ? source.pipe(createZstdDecompress()) : source;
  let pending = Buffer.alloc(0), consumed = compressed ? 0 : start, discarding = false;
  try {
    for await (const chunk of stream) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      let lf: number;
      while ((lf = pending.indexOf(10)) !== -1) {
        if (!discarding) onLine(pending.subarray(0,lf).toString('utf8'),consumed);
        consumed += lf+1; pending=pending.subarray(lf+1); discarding=false;
      }
      if (pending.length > 64*1024*1024) { onLarge(); consumed+=pending.length; pending=Buffer.alloc(0); discarding=true; }
    }
    if (compressed && pending.length && !discarding) onLine(pending.toString('utf8'),consumed);
    return compressed ? size : consumed;
  } finally { source.destroy(); stream.destroy(); }
}

export async function collect(sourcePath: string, indexDir: string, onProgress: (p: Progress) => void = () => {}): Promise<ImportReport> {
  const began=Date.now();
  if (!fs.existsSync(sourcePath)) throw new Error('Папка источника недоступна. Проверьте настройки.');
  onProgress({completed:0,total:0,phase:'Чтение каталога'});
  const catalog=readCatalog(sourcePath), db=openIndex(indexDir);
  const threads=new Map<string,Thread>((db.prepare('SELECT data FROM threads').all() as any[]).map(r => {const t=JSON.parse(r.data);return [t.id,{...t,available:false}];}));
  const turns=new Map<string,Turn>((db.prepare('SELECT data FROM turns').all() as any[]).map(r => {const t=JSON.parse(r.data);return [t.id,t];}));
  for (const t of catalog.threads) {
    const old=threads.get(t.id);
    threads.set(t.id, { ...old, ...t, lastMessageAt: Math.max(old?.lastMessageAt||0,t.lastMessageAt||0)||null, forkedFrom:old?.forkedFrom||null });
  }
  for (const t of catalog.turns.sort((a,b)=>(threads.get(a.threadId)?.createdAt||0)-(threads.get(b.threadId)?.createdAt||0))) turns.set(t.id,mergeTurn(turns.get(t.id),t));
  const candidates=new Map<string,string>();
  let missing=0;
  for (const [id,raw] of catalog.paths) {
    const resolved=fs.existsSync(raw) ? raw : fs.existsSync(raw+'.zst') ? raw+'.zst' : null;
    if (resolved) candidates.set(path.resolve(resolved),id); else missing++;
  }
  for (const dir of ['sessions','archived_sessions']) {
    const folder=path.join(sourcePath,dir);
    if (!fs.existsSync(folder)) continue;
    for (const entry of fs.readdirSync(folder,{recursive:true,withFileTypes:true})) {
      if (!entry.isFile() || !/\.jsonl(?:\.zst)?$/.test(entry.name)) continue;
      const full=path.resolve(entry.parentPath,entry.name);
      const id=entry.name.match(/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl/)?.[1] || `file-${hash(full)}`;
      if (!candidates.has(full)) candidates.set(full,id);
    }
  }
  const allIssues: ImportIssue[]=catalog.issues.map(code=>({code,threadId:null,count:1}));
  const fileGet=db.prepare('SELECT * FROM files WHERE path=?');
  const saveFile=db.prepare('INSERT OR REPLACE INTO files VALUES (@path,@size,@mtime,@birth,@head,@offset,@state,@issues)');
  const eventGet=db.prepare('SELECT data FROM events WHERE id=?');
  const eventInsert=db.prepare('INSERT INTO events VALUES (@id,@threadId,@at,@data)');
  const occurrence=db.prepare('INSERT OR IGNORE INTO occurrences VALUES (?,?)');
  const files=[...candidates].sort((a,b)=>(threads.get(a[1])?.createdAt||0)-(threads.get(b[1])?.createdAt||0));
  let scanned=0,skipped=0,compressed=0,completed=0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [file,id] of files) {
      const thread=threads.get(id)||blankThread(id); threads.set(id,thread);
      thread.available=true;
      const stat=fs.statSync(file), old=fileGet.get(file) as StoredFile|undefined;
      if (file.endsWith('.zst')) compressed++;
      const fd=fs.openSync(file,'r'); const buffer=Buffer.alloc(Math.min(1024,stat.size));
      try { fs.readSync(fd,buffer,0,buffer.length,0); } finally { fs.closeSync(fd); }
      const head=hash(buffer.toString('base64'));
      if (old && JSON.parse(old.state).version===PARSER_VERSION && old.size===stat.size && old.mtime===stat.mtimeMs && old.head===head) {
        const state=JSON.parse(old.state) as ParserState;
        const actual=threads.get(state.threadId); if (actual) actual.available=true;
        allIssues.push(...JSON.parse(old.issues)); skipped++; completed++;
        onProgress({completed,total:files.length,phase:'Проверка изменений'}); continue;
      }
      const canAppend=old && !file.endsWith('.zst') && stat.size>=old.size && stat.birthtimeMs===old.birth && old.head===head && JSON.parse(old.state).version===PARSER_VERSION;
      const issueMap=new Map<string,ImportIssue>((canAppend ? JSON.parse(old.issues) as ImportIssue[] : []).map(i=>[`${i.code}:${i.threadId}`,i]));
      const issue=(code:string,threadId:string|null)=>{
        const key=`${code}:${threadId}`,old=issueMap.get(key);issueMap.set(key,{code,threadId,count:(old?.count||0)+1});
      };
      if (old && !canAppend) { db.prepare('DELETE FROM occurrences WHERE file_path=?').run(file); issue('source_replaced',id); }
      const parser=new RolloutParser(thread,{
        event(event:UsageEvent) {
          if (!threads.has(event.threadId)) threads.set(event.threadId,blankThread(event.threadId));
          const prior=eventGet.get(event.id) as {data:string}|undefined;
          if (prior) {
            const oldEvent=JSON.parse(prior.data) as UsageEvent;
            if (['input','cached','write','output','reasoning','total'].some(k => oldEvent[k as keyof UsageEvent]!==event[k as keyof UsageEvent])) issue('duplicate_conflict',event.threadId);
          } else eventInsert.run({...event,data:JSON.stringify(event)});
          return occurrence.run(file,event.id).changes>0;
        },
        patch(threadId,patch) {
          const t=threads.get(threadId)||blankThread(threadId);
          const lastMessageAt=Math.max(t.lastMessageAt||0,patch.lastMessageAt||0)||null;
          threads.set(threadId,{...t,...patch,lastMessageAt,available:true});
        },
        turn(turn) { turns.set(turn.id,mergeTurn(turns.get(turn.id),turn)); }, issue,
      },canAppend ? JSON.parse(old.state) : undefined);
      let offset=canAppend ? old.offset : 0;
      try {
        offset=await readLines(file,offset,stat.size,(line,pos)=>{
          if (!line.trim()) return;
          let e:unknown;
          try { e=JSON.parse(line); } catch { issue('invalid_json',parser.state.threadId); return; }
          parser.feed(e,pos);
        },()=>issue('line_too_large',parser.state.threadId));
        const mismatch=parser.reconciliation();
        // Reconciliation is a current state, not a historical accumulating count.
        issueMap.delete(`reconciliation_mismatch:${parser.state.threadId}`);
        if (mismatch) issue(mismatch,parser.state.threadId);
        if (!parser.state.events) issueMap.set(`no_usage:${parser.state.threadId}`,{code:'no_usage',threadId:parser.state.threadId,count:1});
        else issueMap.delete(`no_usage:${parser.state.threadId}`);
        saveFile.run({path:file,size:stat.size,mtime:stat.mtimeMs,birth:stat.birthtimeMs,head,offset,state:JSON.stringify(parser.state),issues:JSON.stringify([...issueMap.values()])});
      } catch { issue('file_read_error',id); }
      allIssues.push(...issueMap.values());scanned++;completed++;
      onProgress({completed,total:files.length,phase:'Импорт журналов'});
    }
    const saveThread=db.prepare('INSERT OR REPLACE INTO threads VALUES (?,?)');
    for (const t of threads.values()) saveThread.run(t.id,JSON.stringify(t));
    const saveTurn=db.prepare('INSERT OR REPLACE INTO turns VALUES (?,?,?)');
    for (const t of turns.values()) saveTurn.run(t.id,t.threadId,JSON.stringify(t));
    const stats=db.prepare('SELECT COUNT(*) AS n,MIN(at) AS first,MAX(at) AS last FROM events').get() as any;
    const previous=db.prepare("SELECT value FROM meta WHERE key='report'").get() as {value:string}|undefined;
    const grouped=new Map<string,ImportIssue>();
    for (const i of allIssues) {const key=`${i.code}:${i.threadId}`; const old=grouped.get(key);grouped.set(key,{...i,count:i.count+(old?.count||0)});}
    const report:ImportReport={revision:(previous?JSON.parse(previous.value).revision:0)+1,completedAt:Date.now(),durationMs:Date.now()-began,sourcePath,
      files:files.length,scanned,skipped,compressed,missing,events:stats.n,threads:threads.size,remote:catalog.remote,
      issues:[...grouped.values()],firstEvent:stats.first,lastEvent:stats.last};
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('report',?)").run(JSON.stringify(report));
    db.exec('COMMIT');return report;
  } catch(e) { db.exec('ROLLBACK');throw e; }
  finally { db.close(); }
}
