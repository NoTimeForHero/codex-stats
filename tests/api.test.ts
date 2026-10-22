import { afterEach,describe,it,expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createApp,parseFilters } from '../src/server/app.js';
import { Engine,SnapshotPager } from '../src/server/engine.js';
import { hash } from '../src/server/parser.js';
import { Analytics } from '../src/server/analytics.js';
import { blankThread } from '../src/server/source.js';

const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});});
function temp(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-stats-api-'));dirs.push(dir);return dir;}
describe('history snapshots',()=>{
  it('keeps all pages stable across live reordering and price changes',()=>{
    const a=new Analytics(Array.from({length:65},(_,i)=>({...blankThread('t'+i),source:'vscode',catalogAt:i})),[],[],{sourcePath:'test',timezone:'Europe/Moscow',aliases:{}});
    const pager=new SnapshotPager();
    const first=pager.page({},()=>a.history(),1);
    for(const t of a.threads.values()){t.catalogAt=1000-t.catalogAt;t.title='changed';}
    const second=pager.page({},()=>a.history(),2,first.nextCursor!);
    const third=pager.page({},()=>a.history(),2,second.nextCursor!);
    expect(first.items).toHaveLength(30);expect(second.items).toHaveLength(30);expect(third.items).toHaveLength(5);
    expect(new Set([...first.items,...second.items,...third.items].map(r=>r.thread.id)).size).toBe(65);
    expect(second.items[0].thread.title).toBe('Без названия');expect(third.nextCursor).toBeNull();
  });
  it('expires explicitly and rejects cursors reused with different filters',()=>{
    const pager=new SnapshotPager(100);
    const rows=Array.from({length:31},()=>({thread:{id:'a'}})) as any;
    const first=pager.page({},()=>rows,1,undefined,0);
    expect(()=>pager.page({search:'x'},()=>rows,1,first.nextCursor!,1)).toThrow('Список устарел');
    expect(()=>pager.page({},()=>rows,1,first.nextCursor!,101)).toThrow('Список устарел');
  });
});
describe('local HTTP boundary',()=>{
  it('serves real API shapes, rejects foreign origins and bad filters',async()=>{
    const {app}=await createApp({directory:temp(),autoStart:false,serveClient:false});
    try{
      const inject=(url:string,headers:Record<string,string>={})=>app.inject({url,headers:{host:'127.0.0.1:3210',...headers}});
      expect((await inject('/api/status')).json()).toMatchObject({running:false,report:null,dataVersion:expect.any(String)});
      expect((await inject('/api/config')).json()).toHaveProperty('prices.models');
      expect((await inject('/api/overview?period=all')).json()).toHaveProperty('series');
      expect((await inject('/api/history')).json()).toMatchObject({items:[],nextCursor:null,total:0});
      expect((await inject('/api/status',{host:'evil.example:3210'})).statusCode).toBe(403);
      expect((await inject('/api/status',{origin:'https://evil.example'})).statusCode).toBe(403);
      expect((await inject('/api/status',{'sec-fetch-site':'cross-site'})).statusCode).toBe(403);
      expect((await inject('/api/overview?period=bad')).statusCode).toBe(400);
      expect((await inject('/api/history?from=NaN')).statusCode).toBe(400);
      expect((await app.inject({url:'/api/sync',method:'POST',headers:{host:'127.0.0.1:3210','content-type':'text/plain'},payload:'x'})).statusCode).toBe(415);
      expect((await app.inject({url:'/api/settings',method:'POST',headers:{host:'127.0.0.1:3210'},payload:{sourcePath:os.tmpdir(),aliases:{}}})).statusCode).toBe(400);
      expect((await app.inject({url:'/api/settings',method:'POST',headers:{host:'127.0.0.1:3210'},payload:{sourcePath:os.tmpdir(),timezone:'Europe/Moscow',aliases:{alias:'invented-model'}}})).statusCode).toBe(400);
      expect((await app.inject({url:'/api/settings',method:'POST',headers:{host:'127.0.0.1:3210'},payload:{sourcePath:os.tmpdir(),timezone:'UTC+3',aliases:{}}})).statusCode).toBe(400);
    }finally{await app.close();}
  });
  it('validates dates and does not accept nested query objects as file paths',()=>{
    expect(()=>parseFilters({from:'100',to:'99'})).toThrow();expect(()=>parseFilters({project:{path:'C:/'}})).toThrow();
    expect(()=>parseFilters({from:'1',to:'0'})).toThrow();expect(()=>parseFilters({activityDay:'2026-02-31'})).toThrow();
  });
  it('keeps old settings and data if a new source index cannot be prepared',async()=>{
    const directory=temp(),source=temp(),engine=new Engine(directory),before=structuredClone(engine.settings);
    const target=path.join(directory,'sources',hash(source));fs.mkdirSync(target,{recursive:true});fs.writeFileSync(path.join(target,'index.sqlite'),'damaged index');
    try{
      const analytics=engine.analytics;
      expect(()=>engine.updateSettings({...before,sourcePath:source})).toThrow();
      expect(engine.settings).toEqual(before);expect(engine.analytics).toBe(analytics);expect(fs.existsSync(path.join(directory,'settings.json'))).toBe(false);
    }finally{await engine.close();}
  });
});
