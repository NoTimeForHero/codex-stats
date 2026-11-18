import { describe,it,expect,vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { collect } from '../src/server/collector.js';
import { openIndex } from '../src/server/db.js';
import { blankThread, readCatalog, sessionClient } from '../src/server/source.js';
import { IncompleteZstdError, validateZstdFile } from '../src/server/zstd.js';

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
      expect(thread.originator).toBe('Codex Desktop');expect(sessionClient(thread,new Map())).toBe('desktop');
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
    expect(sessionClient(child,new Map([[parent.id,parent],[child.id,child]]))).toBe('desktop');
    expect(sessionClient({...child,parentId:null},new Map())).toBe('cli');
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
  it('enriches already indexed requests with their historical speed during migration',async()=>{
    const f=fixture();
    try {
      const settings=event('event_msg',{type:'thread_settings_applied',thread_settings:{model:'gpt-6.1-sol',service_tier:'priority'}});
      fs.writeFileSync(f.file,f.content.replace(event('turn_context',{turn_id:'turn',model:'gpt-6.1-sol'}),settings+event('turn_context',{turn_id:'turn',model:'gpt-6.1-sol'})));
      await collect(f.source,f.index);
      const old=openIndex(f.index);
      old.exec("UPDATE files SET state=json_set(state,'$.version',4); UPDATE events SET data=json_remove(data,'$.speed')");
      old.close();
      expect((await collect(f.source,f.index)).events).toBe(1);
      const db=openIndex(f.index);
      try {
        const saved=db.prepare('SELECT data FROM events').get() as {data:string};
        expect(JSON.parse(saved.data)).toMatchObject({speed:'fast',total:120});
      } finally {db.close();}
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
  it('rejects a truncated ZST before import and recovers when its final bytes arrive',async()=>{
    const f=fixture();
    try {
      const file=f.file+'.zst',compressed=zstdCompressSync(f.content,{params:{[constants.ZSTD_c_checksumFlag]:1}});
      fs.writeFileSync(file,compressed.subarray(0,-1));
      const failed=await collect(f.source,f.index);
      expect(failed.events).toBe(0);expect(failed.issues.some(i=>i.code==='incomplete_zstd')).toBe(true);
      fs.writeFileSync(file,compressed);
      const recovered=await collect(f.source,f.index);
      expect(recovered.events).toBe(1);expect(recovered.issues.some(i=>i.code==='incomplete_zstd')).toBe(false);
    } finally {f.close();}
  });
  it('imports every concatenated ZST frame, joining split JSON lines and skipping metadata frames',async()=>{
    const f=fixture();
    try {
      const split=f.content.indexOf('token_usage_record')+5;
      const extra=event('token_usage_record',{response_id:'r2',thread_id:'t',usage:{input_tokens:200,output_tokens:30,total_tokens:230}});
      const skip=Buffer.alloc(11);skip.writeUInt32LE(0x184d2a5f);skip.writeUInt32LE(3,4);skip.write('xyz',8);
      const file=f.file+'.zst';
      fs.writeFileSync(file,Buffer.concat([skip,zstdCompressSync(f.content.slice(0,split)),skip,zstdCompressSync(f.content.slice(split)+extra),skip]));
      const report=await collect(f.source,f.index);expect(report.events).toBe(2);expect(report.issues.some(i=>i.code==='file_read_error')).toBe(false);
      expect((await collect(f.source,f.index)).scanned).toBe(0);
    } finally {f.close();}
  });
  it('rolls back every frame when a later frame has a bad checksum',async()=>{
    const f=fixture();
    try {
      const bad=zstdCompressSync('\n',{params:{[constants.ZSTD_c_checksumFlag]:1}});bad[bad.length-1]^=1;
      fs.writeFileSync(f.file+'.zst',Buffer.concat([zstdCompressSync(f.content),bad]));
      const failed=await collect(f.source,f.index);expect(failed.events).toBe(0);expect(failed.issues.some(i=>i.code==='file_read_error')).toBe(true);
    } finally {f.close();}
  });
});

describe('Zstandard frame completeness',()=>{
  it('rejects every truncated prefix of a native checksummed frame, including its footer',()=>{
    const f=fixture(),file=f.file+'.zst',compressed=zstdCompressSync(f.content,{params:{[constants.ZSTD_c_checksumFlag]:1}});
    try {
      for(let size=0;size<compressed.length;size++){
        fs.writeFileSync(file,compressed.subarray(0,size));
        expect(()=>validateZstdFile(file,size)).toThrow(IncompleteZstdError);
      }
      fs.writeFileSync(file,compressed);expect(()=>validateZstdFile(file,compressed.length)).not.toThrow();
    } finally {f.close();}
  });
  it('requires exact EOF after complete and skippable frames',()=>{
    const f=fixture(),file=f.file+'.zst',frame=zstdCompressSync(f.content);
    try {
      const malformed=[Buffer.concat([frame,Buffer.from('junk')]),Buffer.from([0x50,0x2a,0x4d,0x18,3,0,0,0,1,2])];
      for(const content of malformed){fs.writeFileSync(file,content);expect(()=>validateZstdFile(file,content.length)).toThrow();}
    } finally {f.close();}
  });
  it('recognizes raw, RLE and multiple blocks with and without single-segment headers',()=>{
    const f=fixture(),file=f.file+'.zst',magic=Buffer.from([0x28,0xb5,0x2f,0xfd]);
    try {
      const frames=[
        {bytes:Buffer.from([0x20,3,25,0,0,97,98,99]),text:'abc'},
        {bytes:Buffer.from([0x20,3,27,0,0,97]),text:'aaa'},
        {bytes:Buffer.from([0x20,3,8,0,0,97,17,0,0,98,99]),text:'abc'},
        {bytes:Buffer.from([0,0,25,0,0,97,98,99]),text:'abc'},
      ];
      for(const {bytes,text} of frames){
        const frame=Buffer.concat([magic,bytes]);expect(zstdDecompressSync(frame).toString()).toBe(text);
        fs.writeFileSync(file,frame);expect(()=>validateZstdFile(file,frame.length)).not.toThrow();
      }
    } finally {f.close();}
  });
  it('handles all dictionary-ID and content-size field widths',()=>{
    const f=fixture(),file=f.file+'.zst',magic=Buffer.from([0x28,0xb5,0x2f,0xfd]);
    try {
      for(let dictionaryFlag=0;dictionaryFlag<4;dictionaryFlag++)for(let sizeFlag=0;sizeFlag<4;sizeFlag++){
        const length=sizeFlag===1 ? 256 : 3,content=Buffer.alloc(length,97),size=Buffer.alloc([1,2,4,8][sizeFlag]);
        if(sizeFlag===3)size.writeBigUInt64LE(BigInt(length));else size.writeUIntLE(sizeFlag===1 ? length-256 : length,0,size.length);
        const block=Buffer.alloc(3);block.writeUIntLE((length<<3)|1,0,3);
        const frame=Buffer.concat([magic,Buffer.from([(sizeFlag<<6)|0x20|dictionaryFlag]),Buffer.alloc([0,1,2,4][dictionaryFlag]),size,block,content]);
        expect(zstdDecompressSync(frame)).toEqual(content);
        fs.writeFileSync(file,frame);expect(()=>validateZstdFile(file,frame.length)).not.toThrow();
      }
    } finally {f.close();}
  });
});
