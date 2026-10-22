import { describe,it,expect,vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { collect } from '../src/server/collector.js';
import { openIndex } from '../src/server/db.js';
import { blankThread, isDesktop, readCatalog } from '../src/server/source.js';

const event=(type:string,payload:any)=>JSON.stringify({type,payload,timestamp:'2026-10-22T12:00:00Z'})+'\n';
function fixture(){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'codex-stats-test-')),source=path.join(base,'source'),index=path.join(base,'index');
  fs.mkdirSync(path.join(source,'sessions'),{recursive:true});
  const content=event('session_meta',{id:'t',originator:'Codex Desktop',source:'vscode',model_provider:'openai'})+
    event('turn_context',{turn_id:'turn',model:'gpt-6.1-sol'})+
    event('token_usage_record',{response_id:'r1',thread_id:'t',usage:{input_tokens:100,output_tokens:20,cached_input_tokens:50,cache_write_input_tokens:0,total_tokens:120}});
  return {base,source,index,content,file:path.join(source,'sessions','rollout.jsonl'),close:()=>fs.rmSync(base,{recursive:true,force:true})};
}
describe('streaming local collection',()=>{
  it('is idempotent, reads ZST, survives archive moves and preserves missing sources',async()=>{
    const f=fixture();
    try {
      fs.writeFileSync(f.file,f.content);expect((await collect(f.source,f.index)).events).toBe(1);
      const second=await collect(f.source,f.index);expect(second.scanned).toBe(0);expect(second.events).toBe(1);
      fs.mkdirSync(path.join(f.source,'archived_sessions'));const archive=path.join(f.source,'archived_sessions','rollout.jsonl.zst');
      fs.writeFileSync(archive,zstdCompressSync(f.content));fs.unlinkSync(f.file);
      expect((await collect(f.source,f.index)).events).toBe(1);
      fs.unlinkSync(archive);await collect(f.source,f.index);
      const db=openIndex(f.index);const t=JSON.parse((db.prepare("SELECT data FROM threads WHERE id='t'").get() as any).data);db.close();expect(t.available).toBe(false);
    } finally {f.close();}
  });
  it('waits for a partial line then reads it once, including after truncation',async()=>{
    const f=fixture();
    try {
      fs.writeFileSync(f.file,f.content.slice(0,-2));expect((await collect(f.source,f.index)).events).toBe(0);
      fs.appendFileSync(f.file,f.content.slice(-2));const appended=await collect(f.source,f.index);expect(appended.events).toBe(1);
      expect(appended.issues.some(i=>i.code==='source_replaced')).toBe(false);
      fs.writeFileSync(f.file,f.content);expect((await collect(f.source,f.index)).events).toBe(1);
    } finally {f.close();}
  });
  it('continues after malformed rows and does not index transcript text',async()=>{
    const f=fixture();
    try {
      fs.writeFileSync(f.file,'not-json\n'+f.content+event('response_item',{type:'message',role:'assistant',content:[{text:'PRIVATE_TEST_TEXT'}]}));
      const report=await collect(f.source,f.index);expect(report.events).toBe(1);expect(report.issues.some(i=>i.code==='invalid_json')).toBe(true);
      const db=openIndex(f.index);const dump=['threads','events','turns','files'].flatMap(t=>db.prepare('SELECT * FROM '+t).all());db.close();
      expect(JSON.stringify(dump)).not.toContain('PRIVATE_TEST_TEXT');
    } finally {f.close();}
  });
  it('retains journal provenance when a sparse catalog refresh skips the unchanged file',async()=>{
    const f=fixture();
    try {
      const catalog=new Database(path.join(f.source,'state_1.sqlite'));
      catalog.exec('CREATE TABLE threads (id TEXT,title TEXT,created_at_ms INTEGER,originator TEXT,source TEXT,rollout_path TEXT)');
      catalog.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?)').run('t','Task',1792670400000,null,null,f.file);catalog.close();
      fs.writeFileSync(f.file,f.content);
      await collect(f.source,f.index);await collect(f.source,f.index);
      const db=openIndex(f.index),thread=JSON.parse((db.prepare("SELECT data FROM threads WHERE id='t'").get() as any).data);db.close();
      expect(thread.originator).toBe('Codex Desktop');expect(isDesktop(thread,new Map())).toBe(true);
      expect(readCatalog(f.source).issues).not.toContain('state_schema_unsupported');
    } finally {f.close();}
  });
  it('does not count an archived journal as missing when the catalog still points to its former path',async()=>{
    const f=fixture(),id='00000000-0000-4000-8000-000000000000';
    try {
      const catalog=new Database(path.join(f.source,'state_1.sqlite'));
      catalog.exec('CREATE TABLE threads (id TEXT,title TEXT,created_at INTEGER,rollout_path TEXT)');
      catalog.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(id,'Task',1792670400,f.file);catalog.close();
      fs.mkdirSync(path.join(f.source,'archived_sessions'));
      const content=f.content.replaceAll('"t"',JSON.stringify(id));
      fs.writeFileSync(path.join(f.source,'archived_sessions',`rollout-${id}.jsonl.zst`),zstdCompressSync(content));
      const report=await collect(f.source,f.index);expect(report.events).toBe(1);expect(report.missing).toBe(0);
    } finally {f.close();}
  });
  it('rolls back a stream that fails after reading some records and retries without duplicate usage',async()=>{
    const f=fixture();
    try {
      fs.writeFileSync(f.file,f.content);
      vi.spyOn(fs,'createReadStream').mockImplementationOnce(()=>Readable.from((async function*(){yield Buffer.from(f.content);throw new Error('Simulated I/O failure');})()) as fs.ReadStream);
      const failed=await collect(f.source,f.index);expect(failed.events).toBe(0);expect(failed.issues.some(i=>i.code==='file_read_error')).toBe(true);
      expect((await collect(f.source,f.index)).events).toBe(1);
      expect((await collect(f.source,f.index)).events).toBe(1);
    } finally {vi.restoreAllMocks();f.close();}
  });
  it('includes a CLI-originated helper when its known parent belongs to Desktop',()=>{
    const parent={...blankThread('parent'),originator:'Codex Desktop'},child={...blankThread('child'),parentId:'parent',originator:'codex-tui',source:'cli'};
    expect(isDesktop(child,new Map([[parent.id,parent],[child.id,child]]))).toBe(true);
    expect(isDesktop({...child,parentId:null},new Map())).toBe(false);
  });
  it('regenerates legacy facts on a parser upgrade without marking unchanged sources as replaced',async()=>{
    const f=fixture();
    try {
      fs.writeFileSync(f.file,f.content);await collect(f.source,f.index);
      const db=openIndex(f.index),saved=db.prepare('SELECT state FROM files WHERE path=?').get(f.file) as any,state=JSON.parse(saved.state);
      state.version=1;db.prepare('UPDATE files SET state=? WHERE path=?').run(JSON.stringify(state),f.file);
      const invented={id:'old-derived',threadId:'t',at:1792670400000,turnId:'turn',quality:'legacy',model:'gpt-6.1-sol',provider:'openai',input:1000,output:0,cached:0,write:0,reasoning:0,total:1000};
      db.prepare('INSERT INTO events VALUES (?,?,?,?)').run(invented.id,'t',invented.at,JSON.stringify(invented));
      db.prepare('INSERT INTO occurrences VALUES (?,?)').run(f.file,invented.id);db.close();
      const report=await collect(f.source,f.index);
      expect(report.events).toBe(1);expect(report.issues.some(i=>i.code==='source_replaced')).toBe(false);
    } finally {f.close();}
  });
  it('retains unavailable facts from an older parser with an explicit unverified warning',async()=>{
    const f=fixture();
    try {
      fs.writeFileSync(f.file,event('session_meta',{id:'t',originator:'Codex Desktop',source:'vscode'})+
        event('turn_context',{turn_id:'turn',model:'gpt-6.1-sol'})+
        event('event_msg',{type:'token_count',info:{total_token_usage:{input_tokens:100,output_tokens:20,total_tokens:120}}}));
      await collect(f.source,f.index);
      const db=openIndex(f.index),saved=db.prepare('SELECT state FROM files WHERE path=?').get(f.file) as any,state=JSON.parse(saved.state);
      state.version=1;db.prepare('UPDATE files SET state=? WHERE path=?').run(JSON.stringify(state),f.file);db.close();fs.unlinkSync(f.file);
      const report=await collect(f.source,f.index);
      expect(report.events).toBe(1);expect(report.issues.some(i=>i.code==='legacy_unverified')).toBe(true);
    } finally {f.close();}
  });
});
