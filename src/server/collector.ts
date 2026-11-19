import fs from 'node:fs';
import path from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import type { ImportIssue, ImportReport, Thread, Turn, UsageEvent } from '../shared/types.js';
import { openIndex } from './db.js';
import { PARSER_VERSION, RolloutParser, hash, speedEvidence, type ParserState } from './parser.js';
import { blankThread, readCatalog, type Catalog } from './source.js';
import { IncompleteZstdError, validateZstdFile, zstdFrames } from './zstd.js';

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
async function* chunks(file:string,start:number,size:number) {
  const compressed=file.endsWith('.zst');
  if (compressed) validateZstdFile(file,size);
  const ranges=compressed ? zstdFrames(file,size) : [{start,end:size}];
  for (const range of ranges) {
    const source=fs.createReadStream(file,{start:range.start,end:range.end-1});
    const stream=compressed ? source.pipe(createZstdDecompress()) : source;
    if (compressed) source.on('error',error=>stream.destroy(error));
    try { yield* stream; }
    finally { source.destroy();stream.destroy(); }
  }
}
async function readLines(file: string, start: number, size: number, onLine: (line: string, position: number) => void, onLarge: () => void) {
  const compressed = file.endsWith('.zst');
  if (!compressed && (!size || start >= size)) return start;
  let pending = Buffer.alloc(0), consumed = compressed ? 0 : start, discarding = false;
    for await (const chunk of chunks(file,start,size)) {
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
}

export async function collect(sourcePath: string, indexDir: string, onProgress: (p: Progress) => void = () => {}, suppliedCatalog?: Catalog): Promise<ImportReport> {
  const began=Date.now();
  if (!fs.existsSync(sourcePath)) throw new Error('Папка источника недоступна. Проверьте настройки.');
  onProgress({completed:0,total:0,phase:'Чтение каталога'});
  const catalog=suppliedCatalog ?? readCatalog(sourcePath), db=openIndex(indexDir);
  const threads=new Map<string,Thread>((db.prepare('SELECT data FROM threads').all() as any[]).map(r => {const t=JSON.parse(r.data);return [t.id,{...t,available:false}];}));
  const turns=new Map<string,Turn>((db.prepare('SELECT data FROM turns').all() as any[]).map(r => {const t=JSON.parse(r.data);return [t.id,t];}));
  for (const t of catalog.threads) {
    const old=threads.get(t.id);
    const parentId=t.parentId||old?.parentId||null;
    threads.set(t.id, { ...old, ...t,
      originator:t.originator||old?.originator||null,
      source:t.source==='unknown' ? old?.source||t.source : t.source,
      provider:t.provider==='unknown' ? old?.provider||t.provider : t.provider,
      cwd:t.cwd||old?.cwd||'',
      projectId:t.projectId==='unknown' ? old?.projectId||t.projectId : t.projectId,
      project:t.projectId==='unknown' ? old?.project||t.project : t.project,
      parentId,kind:t.kind==='user' ? old?.kind==='service' ? 'service' : parentId ? 'subagent' : 'user' : t.kind,
      lastMessageAt: Math.max(old?.lastMessageAt||0,t.lastMessageAt||0)||null, forkedFrom:old?.forkedFrom||null });
  }
  for (const t of catalog.turns.sort((a,b)=>(threads.get(a.threadId)?.createdAt||0)-(threads.get(b.threadId)?.createdAt||0))) turns.set(t.id,mergeTurn(turns.get(t.id),t));
  const candidates=new Map<string,string>();
  const missingIds=new Set<string>(),discoveryIssues:ImportIssue[]=[];
  for (const [id,raw] of catalog.paths) {
    const resolved=fs.existsSync(raw) ? raw : fs.existsSync(raw+'.zst') ? raw+'.zst' : null;
    if (resolved) candidates.set(path.resolve(resolved),id); else missingIds.add(id);
  }
  for (const dir of ['sessions','archived_sessions']) {
    const folder=path.join(sourcePath,dir);
    if (!fs.existsSync(folder)) continue;
    let entries:fs.Dirent[];
    try { entries=fs.readdirSync(folder,{recursive:true,withFileTypes:true}); }
    catch { discoveryIssues.push({code:'source_folder_read_error',threadId:null,count:1});continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.jsonl(?:\.zst)?$/.test(entry.name)) continue;
      const full=path.resolve(entry.parentPath,entry.name);
      const id=entry.name.match(/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl/)?.[1] || `file-${hash(full)}`;
      if (!candidates.has(full)) candidates.set(full,id);
    }
  }
  for (const id of candidates.values()) missingIds.delete(id);
  const missing=missingIds.size;
  const allIssues: ImportIssue[]=[...catalog.issues.map(code=>({code,threadId:null,count:1})),...discoveryIssues];
  const fileGet=db.prepare('SELECT * FROM files WHERE path=?');
  const saveFile=db.prepare('INSERT OR REPLACE INTO files VALUES (@path,@size,@mtime,@birth,@head,@offset,@state,@issues)');
  const eventGet=db.prepare('SELECT data FROM events WHERE id=?');
  const eventInsert=db.prepare('INSERT INTO events VALUES (@id,@threadId,@at,@data)');
  const occurrence=db.prepare('INSERT OR IGNORE INTO occurrences VALUES (?,?)');
  const refreshLegacy=(db.prepare('SELECT path,state FROM files').all() as {path:string;state:string}[])
    .some(row=>candidates.has(row.path) && JSON.parse(row.state).version!==PARSER_VERSION);
  const regeneratedLegacy=new Set<string>();
  const replaceEvent=db.prepare('UPDATE events SET thread_id=@threadId,at=@at,data=@data WHERE id=@id');
  const files=[...candidates].sort((a,b)=>(threads.get(a[1])?.createdAt||0)-(threads.get(b[1])?.createdAt||0));
  let scanned=0,skipped=0,compressed=0,completed=0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [file,id] of files) {
      const thread=threads.get(id)||blankThread(id); threads.set(id,thread);
      const old=fileGet.get(file) as StoredFile|undefined;
      let stat:fs.Stats,head:string,sameHead=false;
      try {
        stat=fs.statSync(file);
        const fd=fs.openSync(file,'r'); const buffer=Buffer.alloc(Math.min(1024,stat.size));
        try { fs.readSync(fd,buffer,0,buffer.length,0); } finally { fs.closeSync(fd); }
        head=hash(buffer.toString('base64'));
        sameHead=!!old && hash(buffer.subarray(0,Math.min(1024,old.size)).toString('base64'))===old.head;
      } catch {
        allIssues.push({code:'file_read_error',threadId:id,count:1});scanned++;completed++;
        onProgress({completed,total:files.length,phase:'Импорт журналов'});continue;
      }
      if (file.endsWith('.zst')) compressed++;
      if (old && JSON.parse(old.state).version===PARSER_VERSION && (!file.endsWith('.zst') || JSON.parse(old.state).zstdValidated===1) &&
        old.size===stat.size && old.mtime===stat.mtimeMs && old.head===head) {
        thread.available=true;
        const state=JSON.parse(old.state) as ParserState;
        const actual=threads.get(state.threadId); if (actual) actual.available=true;
        allIssues.push(...JSON.parse(old.issues)); skipped++; completed++;
        onProgress({completed,total:files.length,phase:'Проверка изменений'}); continue;
      }
      const canAppend=old && !file.endsWith('.zst') && stat.size>=old.size &&
        (stat.size>old.size || stat.mtimeMs===old.mtime) && stat.birthtimeMs===old.birth && sameHead && JSON.parse(old.state).version===PARSER_VERSION;
      const issueMap=new Map<string,ImportIssue>((canAppend ? JSON.parse(old.issues) as ImportIssue[] : []).map(i=>[`${i.code}:${i.threadId}`,i]));
      const issue=(code:string,threadId:string|null)=>{
        const key=`${code}:${threadId}`,old=issueMap.get(key);issueMap.set(key,{code,threadId,count:(old?.count||0)+1});
      };
      const beforeThreads=new Map(threads),beforeTurns=new Map(turns),beforeLegacy=new Set(regeneratedLegacy);
      db.exec('SAVEPOINT import_file');
      if (old && !canAppend) {
        db.prepare('DELETE FROM occurrences WHERE file_path=?').run(file);
        const physicallyReplaced=!sameHead || stat.birthtimeMs!==old.birth || stat.size<old.size ||
          (stat.size===old.size && stat.mtimeMs!==old.mtime) ||
          (file.endsWith('.zst') && (stat.size!==old.size || stat.mtimeMs!==old.mtime));
        if (physicallyReplaced) issue('source_replaced',id);
      }
      const parser=new RolloutParser(thread,{
        event(event:UsageEvent) {
          if (!threads.has(event.threadId)) threads.set(event.threadId,blankThread(event.threadId));
          const prior=eventGet.get(event.id) as {data:string}|undefined;
          if (prior) {
            const oldEvent=JSON.parse(prior.data) as UsageEvent;
            if (refreshLegacy && event.quality==='legacy' && oldEvent.quality==='legacy' && !regeneratedLegacy.has(event.id)) {
              replaceEvent.run({...event,data:JSON.stringify(event)});regeneratedLegacy.add(event.id);
            } else if (['input','cached','write','output','reasoning','total'].some(k => oldEvent[k as keyof UsageEvent]!==event[k as keyof UsageEvent])) {
              issue('duplicate_conflict',event.threadId);
            } else if (speedEvidence(event)>speedEvidence(oldEvent)) {
              const updated={...oldEvent,speed:event.speed,speedFromResponse:event.speedFromResponse};
              replaceEvent.run({...updated,data:JSON.stringify(updated)});
            } else if (event.speed && oldEvent.speed && event.speed!==oldEvent.speed && speedEvidence(event)===speedEvidence(oldEvent)) {
              issue('duplicate_conflict',event.threadId);
            }
          } else eventInsert.run({...event,data:JSON.stringify(event)});
          return occurrence.run(file,event.id).changes>0;
        },
        patch(threadId,patch) {
          const t=threads.get(threadId)||blankThread(threadId);
          const lastMessageAt=Math.max(t.lastMessageAt||0,patch.lastMessageAt||0)||null;
          const project=patch.cwd && t.projectId==='unknown' ? {
            projectId:`cwd:${patch.cwd.replace(/\\/g,'/').toLowerCase()}`,
            project:path.win32.basename(patch.cwd.replace(/\/$/,''))||patch.cwd,
          } : {};
          threads.set(threadId,{...t,...patch,...project,lastMessageAt,available:true});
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
        if (file.endsWith('.zst')) {
          const after=fs.statSync(file);
          if (after.size!==stat.size || after.mtimeMs!==stat.mtimeMs || after.birthtimeMs!==stat.birthtimeMs)
            throw new Error('Сжатый журнал изменился во время чтения');
        }
        const mismatch=parser.reconciliation();
        // Reconciliation is a current state, not a historical accumulating count.
        issueMap.delete(`reconciliation_mismatch:${parser.state.threadId}`);
        issueMap.delete(`gui_counter_lag:${parser.state.threadId}`);
        if (mismatch) issue(mismatch,parser.state.threadId);
        if (!parser.state.events) issueMap.set(`no_usage:${parser.state.threadId}`,{code:'no_usage',threadId:parser.state.threadId,count:1});
        else issueMap.delete(`no_usage:${parser.state.threadId}`);
        saveFile.run({path:file,size:stat.size,mtime:stat.mtimeMs,birth:stat.birthtimeMs,head,offset,
          state:JSON.stringify({...parser.state,...(file.endsWith('.zst') ? {zstdValidated:1} : {})}),issues:JSON.stringify([...issueMap.values()])});
        const actual=threads.get(parser.state.threadId);if(actual)actual.available=true;
        db.exec('RELEASE import_file');
      } catch (error) {
        db.exec('ROLLBACK TO import_file');db.exec('RELEASE import_file');
        threads.clear();for(const [key,value] of beforeThreads)threads.set(key,value);
        turns.clear();for(const [key,value] of beforeTurns)turns.set(key,value);
        regeneratedLegacy.clear();for(const id of beforeLegacy)regeneratedLegacy.add(id);
        issueMap.clear();for(const i of old ? JSON.parse(old.issues) as ImportIssue[] : [])issueMap.set(`${i.code}:${i.threadId}`,i);
        if (error instanceof IncompleteZstdError) issue('incomplete_zstd',id);
        issue('file_read_error',id);
      }
      allIssues.push(...issueMap.values());scanned++;completed++;
      onProgress({completed,total:files.length,phase:'Импорт журналов'});
    }
    if (refreshLegacy) {
      // Derived facts from an older parser are regenerated, not carried forward
      // after their accessible source has been successfully re-read. Facts with
      // unavailable sources remain visible, explicitly marked as unverified.
      db.exec("DELETE FROM events WHERE json_extract(data,'$.quality')='legacy' AND NOT EXISTS (SELECT 1 FROM occurrences WHERE event_id=events.id)");
    }
    const unverified=db.prepare(`SELECT DISTINCT e.thread_id FROM events e
      WHERE json_extract(e.data,'$.quality')='legacy'
      AND NOT EXISTS (SELECT 1 FROM occurrences o JOIN files f ON f.path=o.file_path
        WHERE o.event_id=e.id AND json_extract(f.state,'$.version')=?)`).all(PARSER_VERSION) as {thread_id:string}[];
    for(const row of unverified)allIssues.push({code:'legacy_unverified',threadId:row.thread_id,count:1});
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
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('remote_catalog',?)").run(JSON.stringify(catalog.remoteThreads ?? []));
    const weeklyLimit = db.prepare(`
      SELECT json_extract(state, '$.weeklyLimit') AS value
      FROM files
      WHERE json_extract(state, '$.weeklyLimit.observedAt') IS NOT NULL
      ORDER BY json_extract(state, '$.weeklyLimit.observedAt') DESC, path
      LIMIT 1
    `).get() as {value:string}|undefined;
    db.prepare("INSERT OR REPLACE INTO meta VALUES ('weekly_limit',?)").run(weeklyLimit?.value ?? 'null');
    db.exec('COMMIT');return report;
  } catch(e) { db.exec('ROLLBACK');throw e; }
  finally { db.close(); }
}
