import { afterEach,describe,it,expect,vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createApp,parseFilters } from '../src/server/app.js';
import { Engine,SnapshotPager } from '../src/server/engine.js';
import { hash } from '../src/server/parser.js';
import { Analytics } from '../src/server/analytics.js';
import { blankThread } from '../src/server/source.js';
import { collectSources } from '../src/server/sources.js';
import { saveSettings } from '../src/server/config.js';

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
  it('starts the weekly overview at the latest Codex limit boundary, including after a reset',async()=>{
    const directory=temp(),sourcePath=temp();
    const settings={sourcePath,timezone:'Europe/Moscow',aliases:{},wsl:{enabled:false,sources:[]}};
    saveSettings(settings,directory);
    const {app,engine}=await createApp({directory,autoStart:false,serveClient:false});
    const overview=async(period:string)=>{
      const response=await app.inject({url:`/api/overview?period=${period}`,headers:{host:'127.0.0.1:3210'}});
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const now=Math.floor(Date.now()/1000)*1000,day=86_400_000;
    const initialStart=now-5*day,restartedAt=now-2*day;
    const line=(type:string,payload:unknown,at:number)=>JSON.stringify({type,payload,timestamp:new Date(at).toISOString()})+'\n';
    const limit=(at:number,resetsAt:number,slot='primary',limitId='codex')=>line('event_msg',{type:'token_count',
      rate_limits:{limit_id:limitId,[slot]:{window_minutes:10080,resets_at:resetsAt/1000}}},at);
    const consumption=(id:string,at:number,output_tokens:number)=>line('token_usage_record',{
      response_id:id,usage:{input_tokens:0,output_tokens,cached_input_tokens:0},
    },at);
    const sessions=path.join(sourcePath,'sessions'),file=path.join(sessions,'rollout.jsonl');
    fs.mkdirSync(sessions);
    try{
      expect(await overview('week')).toMatchObject({weeklyResetAt:null,series:[]});
      fs.writeFileSync(file,line('session_meta',{id:'thread',originator:'Codex Desktop',source:'vscode',model_provider:'openai'},initialStart-1000)
        +consumption('before-first-window',initialStart-1,100)
        +consumption('before-reset',restartedAt-1,20)
        +consumption('at-reset',restartedAt,30)
        +consumption('after-reset',now-1000,40)
        +limit(now-7000,initialStart+7*day));
      await collectSources(settings,directory);engine.reload();
      expect(await overview('week')).toMatchObject({start:initialStart,weeklyResetAt:initialStart+7*day,bucket:'day',totals:{total:90,calls:3}});

      fs.appendFileSync(file,limit(now-6000,restartedAt+7*day,'secondary')
        +limit(now-8000,initialStart+7*day)
        +limit(now-5000,now+6*day,'primary','other'));
      await collectSources(settings,directory);engine.reload();
      expect(await overview('week')).toMatchObject({start:restartedAt,weeklyResetAt:restartedAt+7*day,totals:{total:70,calls:2}});
      expect(await overview('7')).toMatchObject({totals:{total:190,calls:4}});
      expect(engine.analytics.overview('week',{},restartedAt+7*day)).toMatchObject({weeklyResetAt:null,series:[],totals:{calls:0}});
    }finally{await app.close();}
  });
  it('persists the overview checkbox independently of imports, source access and history snapshots', async () => {
    const directory = temp(), sourcePath = path.join(directory, 'missing-source');
    const settings = { sourcePath, timezone: 'Europe/Moscow', aliases: {}, wsl: { enabled: false, sources: [] } };
    saveSettings(settings, directory);
    const { app, engine } = await createApp({ directory, autoStart: false, serveClient: false });
    const headers = { host: '127.0.0.1:3210' };
    const save = (showDiscountsOnOverview: unknown) => app.inject({
      method: 'POST', url: '/api/settings/overview', headers, payload: { showDiscountsOnOverview },
    });
    const config = async () => (await app.inject({ url: '/api/config', headers })).json().settings;
    const original = engine.analytics, version = engine.status().dataVersion;
    const clear = vi.spyOn(engine.pager, 'clear'), sync = vi.spyOn(engine, 'sync').mockReturnValue(false);
    try {
      expect((await config()).showDiscountsOnOverview).toBe(false);
      for (const invalid of ['true', 1, null, undefined]) expect((await save(invalid)).statusCode).toBe(400);
      expect((await save(true)).statusCode).toBe(200);
      expect(await config()).toMatchObject({ ...settings, showDiscountsOnOverview: true });
      engine.reload();
      expect(engine.analytics).toBe(original);
      expect(engine.status().dataVersion).toBe(version);
      expect(clear).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      const restarted = new Engine(directory);
      try { expect(restarted.settings.showDiscountsOnOverview).toBe(true); }
      finally { await restarted.close(); }
      const blocked = path.join(directory, 'settings.json.tmp');
      fs.mkdirSync(blocked);
      expect((await save(false)).statusCode).toBe(500);
      expect((await config()).showDiscountsOnOverview).toBe(true);
      fs.rmdirSync(blocked);
      expect((await save(false)).statusCode).toBe(200);
      expect((await config()).showDiscountsOnOverview).toBe(false);
    } finally { await app.close(); }
  });

  it('applies history discounts on save, keeps overrides after rebuilding and restores the default', async () => {
    const directory = temp(), sourcePath = temp();
    const settings = { sourcePath, timezone: 'Europe/Moscow', aliases: {}, wsl: { enabled: false, sources: [] } };
    saveSettings(settings, directory);
    const line = (type: string, payload: unknown) => JSON.stringify({ type, payload, timestamp: '2026-10-22T09:00:00Z' }) + '\n';
    fs.mkdirSync(path.join(sourcePath, 'sessions'));
    fs.writeFileSync(path.join(sourcePath, 'sessions', 'rollout.jsonl'),
      line('session_meta', { id: 'task', originator: 'Codex Desktop', source: 'vscode', model_provider: 'openai' }) +
      line('turn_context', { turn_id: 'turn', model: 'gpt-6.3-astra' }) +
      line('token_usage_record', { response_id: 'one', usage: { input_tokens: 0, cached_input_tokens: 0,
        cache_write_input_tokens: 0, output_tokens: 225000, reasoning_output_tokens: 0 } }));
    await collectSources(settings, directory);
    const { app, engine } = await createApp({ directory, autoStart: false, serveClient: false });
    const headers = { host: '127.0.0.1:3210' };
    const get = async (url: string) => (await app.inject({ url, headers })).json();
    const save = (discounts: unknown) => app.inject({ method: 'POST', url: '/api/settings', headers, payload: { ...settings, discounts } });
    const totals = async () => (await get('/api/history')).items[0].totals;
    const sync = vi.spyOn(engine, 'sync').mockReturnValue(true);
    try {
      expect((await get('/api/config')).settings.discounts).toMatchObject({ 'astra-6.3': null });
      expect(await totals()).toMatchObject({ cost: { low: '9' }, discountedCost: { low: '3' } });
      const overview = '/api/overview?period=all';
      expect((await app.inject({ url: overview + '&discounts=1', headers })).statusCode).toBe(400);
      expect((await get(overview)).totals.cost.low).toBe('9');
      expect((await get(overview + '&discounts=true')).totals.cost.low).toBe('3');
      expect((await get(overview + '&discounts=false')).totals.cost.low).toBe('9');
      expect((await get(overview + '&discounts=true')).totals.cost.low).toBe('3');
      expect((await app.inject({ url: '/api/settings/overview', method: 'POST', headers, payload: { showDiscountsOnOverview: true } })).statusCode).toBe(200);
      expect((await get(overview)).totals.cost.low).toBe('9');
      expect((await totals()).discountedCost.low).toBe('3');
      for (const invalid of [[], null, { 'astra-6.3': 'false' }, { unknown: true }]) {
        expect((await save(invalid)).statusCode).toBe(400);
      }
      expect((await save({ 'astra-6.3': false })).statusCode).toBe(200);
      expect((await get('/api/config')).settings.showDiscountsOnOverview).toBe(true);
      expect((await get(overview + '&discounts=true')).totals.cost.low).toBe('9');
      expect(sync).not.toHaveBeenCalled();
      expect((await totals()).discountedCost).toBeUndefined();
      expect((await get('/api/thread/task')).row.totals).toEqual(await totals());
      expect((await app.inject({ url: '/api/rebuild', method: 'POST', headers, payload: {} })).statusCode).toBe(200);
      expect(sync).toHaveBeenCalledOnce();
      await collectSources(engine.settings, directory);
      engine.reload();
      const restarted = new Engine(directory);
      try {
        expect(restarted.settings.discounts).toMatchObject({ 'astra-6.3': false });
        expect(restarted.history({}).items[0].totals.discountedCost).toBeUndefined();
      } finally { await restarted.close(); }
      for (const state of [true, null]) {
        expect((await save({ 'astra-6.3': state })).statusCode).toBe(200);
        expect((await totals()).discountedCost.low).toBe('3');
        expect((await get('/api/config')).settings.discounts['astra-6.3']).toBe(state);
      }
    } finally { await app.close(); }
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
