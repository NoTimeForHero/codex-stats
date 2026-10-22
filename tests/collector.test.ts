import { describe,it,expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { collect } from '../src/server/collector.js';
import { openIndex } from '../src/server/db.js';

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
      fs.appendFileSync(f.file,f.content.slice(-2));expect((await collect(f.source,f.index)).events).toBe(1);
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
});
