import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { collectSources, readSources, configuredSources, wslSource, sourceIndex, clearSources } from '../src/server/sources.js';
import { readCatalog } from '../src/server/source.js';
import { Analytics } from '../src/server/analytics.js';
import { loadSettings, saveSettings, validateSettings } from '../src/server/config.js';
import type { Settings } from '../src/shared/types.js';

const adapter=vi.hoisted(()=>({discoverWsl:vi.fn(),readWslSource:vi.fn()}));
vi.mock('../src/server/wsl.js',async importOriginal=>({...await importOriginal<typeof import('../src/server/wsl.js')>(),...adapter}));
const dirs:string[]=[];
const temp=()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-stats-multi-'));dirs.push(dir);return dir;};
beforeEach(()=>{vi.resetAllMocks();adapter.discoverWsl.mockResolvedValue([{distro:'Ubuntu',running:true},{distro:'Legacy',running:false}]);});
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});});
const at='2026-10-22T09:00:00Z';
const line=(type:string,payload:unknown)=>JSON.stringify({type,payload,timestamp:at})+'\n';
function journal(thread='task',response='r1',metadata:{originator:string;source:string;model?:string}={originator:'Codex Desktop',source:'vscode'}){
  return line('session_meta',{id:thread,originator:metadata.originator,source:metadata.source,model_provider:'openai'})+
    line('turn_context',{turn_id:'turn-'+thread,model:metadata.model??'gpt-6.1-sol'})+
    line('event_msg',{type:'task_started',turn_id:'turn-'+thread})+
    line('token_usage_record',{response_id:response,thread_id:thread,usage:{input_tokens:100,cached_input_tokens:50,cache_write_input_tokens:0,output_tokens:20,reasoning_output_tokens:10}})+
    line('event_msg',{type:'task_complete',turn_id:'turn-'+thread,completed_at:'2026-10-22T09:01:00Z',duration_ms:60000});
}
function source(content:string,compressed=false){
  const root=temp();fs.mkdirSync(path.join(root,'sessions'));
  const file=path.join(root,'sessions','rollout.jsonl'+(compressed?'.zst':''));
  fs.writeFileSync(file,compressed?zstdCompressSync(content):content);return {root,file};
}
function setup(windows:string,wsl:string){
  const directory=temp(),settings:Settings={sourcePath:windows,timezone:'Europe/Moscow',aliases:{},wsl:{enabled:true,sources:[]}};
  adapter.readWslSource.mockImplementation(async()=>({root:wsl,defaultRoot:wsl,catalog:readCatalog(wsl)}));
  return {directory,settings};
}
describe('Windows and WSL collection',()=>{
  it('includes terminal and exec journals by default and filters them using the same snapshot',async()=>{
    const windows=source(journal()),wsl=source(journal('exec','r3',{originator:'codex_exec',source:'exec',model:'gpt-6-sol'}));
    fs.writeFileSync(path.join(windows.root,'sessions','rollout-cli.jsonl'),journal('cli','r2',{originator:'codex-tui',source:'vscode'}));
    const {directory,settings}=setup(windows.root,wsl.root);
    await collectSources(settings,directory);
    const {threads,events,turns}=readSources(directory,settings);
    const enabled=new Analytics(threads,events,turns,settings);
    expect(enabled.overview('all').totals).toMatchObject({calls:3,total:360});
    expect(enabled.history().map(row=>row.thread.id).sort()).toEqual(['cli','exec','task']);
    expect(enabled.detail('exec')?.row.thread.origins).toEqual(['WSL · Ubuntu']);
    expect(enabled.options().models).toContain('gpt-6-sol');

    const disabled=new Analytics(threads,events,turns,{...settings,includeCli:false});
    expect(disabled.overview('all').totals).toMatchObject({calls:1,total:120});
    expect(disabled.history().map(row=>row.thread.id)).toEqual(['task']);
    expect(disabled.detail('cli')).toBeNull();
    expect(disabled.detail('exec')).toBeNull();
    expect(disabled.options().models).not.toContain('gpt-6-sol');
  });
  it('deduplicates copied/compressed journals and retains unique new WSL answers across repeated syncs',async()=>{
    const windows=source(journal()),wsl=source(journal(),true),s=setup(windows.root,wsl.root);
    await collectSources(s.settings,s.directory);
    let state=readSources(s.directory,s.settings);
    expect(state.events).toHaveLength(1);expect(state.turns).toHaveLength(1);
    expect(state.threads.find(t=>t.id==='task')?.origins).toEqual(['Windows','WSL · Ubuntu']);
    expect(state.report?.duplicates).toMatchObject({events:1,turns:1});
    fs.writeFileSync(wsl.file,zstdCompressSync(journal()+line('token_usage_record',{response_id:'r2',thread_id:'task',usage:{input_tokens:200,cached_input_tokens:0,cache_write_input_tokens:0,output_tokens:30,reasoning_output_tokens:0}})));
    await collectSources(s.settings,s.directory);await collectSources(s.settings,s.directory);
    state=readSources(s.directory,s.settings);
    const analytics=new Analytics(state.threads,state.events,state.turns,s.settings),history=analytics.history();
    expect(state.events).toHaveLength(2);expect(history).toHaveLength(1);expect(history[0].totals.total).toBe(350);
    expect(history[0].duration).toBe(60000);expect(history[0].children).toBe(0);
    expect(adapter.readWslSource.mock.calls.every(([arg])=>arg.distro==='Ubuntu')).toBe(true);
    for(const spec of configuredSources(s.directory,s.settings)){
      const db=new Database(path.join(sourceIndex(s.directory,spec),'index.sqlite'));
      try{expect(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'snapshot:%'").get()).toEqual({n:1});}finally{db.close();}
    }
  });
  it('keeps cached WSL facts when discovery or WSL fails, and excludes them when explicitly disabled',async()=>{
    const windows=source(journal()),wsl=source(journal('wsl-task','r2')),s=setup(windows.root,wsl.root);
    await collectSources(s.settings,s.directory);
    adapter.discoverWsl.mockRejectedValue(new Error('private stderr'));adapter.readWslSource.mockRejectedValue(new Error('WSL недоступен.'));
    await collectSources(s.settings,s.directory);
    const state=readSources(s.directory,s.settings);
    expect(state.events).toHaveLength(2);expect(state.threads.find(t=>t.id==='wsl-task')?.available).toBe(false);
    expect(state.report?.sources?.find(s=>s.kind==='wsl')).toMatchObject({available:false,error:'WSL недоступен.',events:1});
    expect(state.report?.issues.some(i=>i.code==='wsl_discovery_error')).toBe(true);
    const disabled={...s.settings,wsl:{enabled:false,sources:[]}};
    await collectSources(disabled,s.directory);
    expect(readSources(s.directory,disabled).events).toHaveLength(1);
    expect(readSources(s.directory,s.settings).events).toHaveLength(2);
  });
  it('imports a manual CODEX_HOME without automatic root substitution',async()=>{
    const windows=source(journal()),wsl=source(journal('wsl-task','r2')),s=setup(windows.root,wsl.root);
    s.settings.wsl!.sources=[{distro:'Ubuntu',path:'/home/user/custom-codex'}];
    await collectSources(s.settings,s.directory);
    expect(adapter.discoverWsl).not.toHaveBeenCalled();
    expect(adapter.readWslSource).toHaveBeenCalledWith({distro:'Ubuntu',path:'/home/user/custom-codex'});
    expect(readSources(s.directory,s.settings).events).toHaveLength(2);
  });
  it('removes GUI remote catalogue entries only when that exact thread was imported',async()=>{
    const windows=source(journal()),wsl=source(journal('wsl-task','r2')),s=setup(windows.root,wsl.root);
    fs.mkdirSync(path.join(windows.root,'sqlite'));
    const db=new Database(path.join(windows.root,'sqlite','codex-dev.db'));
    db.exec("CREATE TABLE local_thread_catalog_hosts (host_id TEXT,host_kind TEXT);CREATE TABLE local_thread_catalog (host_id TEXT,thread_id TEXT);INSERT INTO local_thread_catalog_hosts VALUES ('h','ssh'),('c','chatgpt');INSERT INTO local_thread_catalog VALUES ('h','wsl-task'),('h','other-ssh'),('c','cloud');");db.close();
    await collectSources(s.settings,s.directory);
    expect(readSources(s.directory,s.settings).report?.remote).toEqual({ssh:1,chatgpt:1});
  });
  it('does not expose a half-imported pass through a new read of the manifest',async()=>{
    const windows=source(journal()),wsl=source(journal('wsl-task','r2')),s=setup(windows.root,wsl.root);
    await collectSources(s.settings,s.directory);
    fs.appendFileSync(windows.file,line('token_usage_record',{response_id:'r3',thread_id:'task',usage:{input_tokens:50,output_tokens:10}}));
    let reached!:()=>void,finish!:()=>void;
    const ready=new Promise<void>(resolve=>{reached=resolve;});
    adapter.readWslSource.mockImplementation(()=>{reached();return new Promise((_resolve,reject)=>{finish=()=>reject(new Error('WSL недоступен.'));});});
    const pass=collectSources(s.settings,s.directory);
    await ready;
    // The Windows DB has committed the new response, but the published view is
    // still the previous complete pass, including after a process restart.
    expect(readSources(s.directory,s.settings).events).toHaveLength(2);
    finish();await pass;
    expect(readSources(s.directory,s.settings).events).toHaveLength(3);
  });
  it('reuses the default home cache across auto/manual modes while offline',async()=>{
    const windows=source(journal()),wsl=source(journal('wsl-task','r2')),s=setup(windows.root,wsl.root);
    await collectSources(s.settings,s.directory);
    const registry=JSON.parse(fs.readFileSync(path.join(s.directory,'registries',fs.readdirSync(path.join(s.directory,'registries'))[0]),'utf8'));
    // Real WSL paths are UNC; replace the fixture path in the registry to model
    // explicit Linux-path lookup without depending on the Windows WSL service.
    registry.sources.find((s:any)=>s.kind==='wsl').path='\\\\wsl.localhost\\Ubuntu\\home\\user\\.codex';
    fs.writeFileSync(path.join(s.directory,'registries',fs.readdirSync(path.join(s.directory,'registries'))[0]),JSON.stringify(registry));
    const manual={...s.settings,wsl:{enabled:true,sources:[{distro:'Ubuntu',path:'/home/user/.codex'}]}};
    expect(readSources(s.directory,manual).events).toHaveLength(2);
    expect(readSources(s.directory,{...manual,wsl:{enabled:true,sources:[{distro:'ubuntu',path:'/home/user/.codex'}]}}).events).toHaveLength(2);
    adapter.readWslSource.mockRejectedValue(new Error('WSL недоступен.'));
    await collectSources(manual,s.directory);
    expect(readSources(s.directory,manual).events).toHaveLength(2);
    expect(readSources(s.directory,s.settings).events).toHaveLength(2);
    expect(configuredSources(s.directory,s.settings).filter(s=>s.kind==='wsl')).toHaveLength(1);
    expect(wslSource({distro:'Ubuntu',path:'/'}).id).not.toBe(wslSource({distro:'Ubuntu',path:''}).id);
  });
  it('does not import remembered custom roots after returning to automatic mode',async()=>{
    const windows=source(journal()),home=source(journal('home','r2')),custom=source(journal('custom','r3')),s=setup(windows.root,home.root);
    adapter.readWslSource.mockImplementation(async spec=>{const root=spec.path?custom.root:home.root;return {root,defaultRoot:home.root,catalog:readCatalog(root)};});
    const manual={...s.settings,wsl:{enabled:true,sources:[{distro:'Ubuntu',path:'/custom/codex'}]}};
    await collectSources(manual,s.directory);
    expect(readSources(s.directory,manual).threads.some(t=>t.id==='custom')).toBe(true);
    await collectSources(s.settings,s.directory);
    const automatic=readSources(s.directory,s.settings);
    expect(automatic.threads.some(t=>t.id==='custom')).toBe(false);expect(automatic.threads.some(t=>t.id==='home')).toBe(true);
    expect(automatic.report?.sources).toHaveLength(2);
    expect(readSources(s.directory,manual).threads.some(t=>t.id==='custom')).toBe(true);
  });
  it('rebuilds selected published snapshots without changing the Codex sources',async()=>{
    const windows=source(journal()),wsl=source(journal('home','r2')),s=setup(windows.root,wsl.root),before=[fs.readFileSync(windows.file),fs.readFileSync(wsl.file)];
    await collectSources(s.settings,s.directory);
    clearSources(s.directory,s.settings);
    expect(readSources(s.directory,s.settings).events).toHaveLength(0);
    await collectSources(s.settings,s.directory);
    expect(readSources(s.directory,s.settings).events).toHaveLength(2);
    expect(fs.readFileSync(windows.file)).toEqual(before[0]);expect(fs.readFileSync(wsl.file)).toEqual(before[1]);
  });
});
describe('settings migration and validation',()=>{
  it('enables CLI for existing settings and persists an explicit opt-out',()=>{
    const directory=temp(),settings={sourcePath:temp(),timezone:'Europe/Moscow',aliases:{}};
    fs.writeFileSync(path.join(directory,'settings.json'),JSON.stringify(settings));
    expect(loadSettings(directory).includeCli).toBe(true);
    expect(validateSettings(settings).includeCli).toBe(true);
    expect(()=>validateSettings({...settings,includeCli:'false'})).toThrow();
    saveSettings(validateSettings({...settings,includeCli:false}),directory);
    expect(loadSettings(directory).includeCli).toBe(false);
  });
  it('enables automatic detection for an existing Windows-only installation',()=>{
    const directory=temp();fs.writeFileSync(path.join(directory,'settings.json'),JSON.stringify({sourcePath:temp(),timezone:'Europe/Moscow',aliases:{}}));
    expect(loadSettings(directory).wsl).toEqual({enabled:true,sources:[]});
  });
  it('rejects shell/path traversal input, duplicate roots and unsupported shapes',()=>{
    const settings={sourcePath:temp(),timezone:'Europe/Moscow',aliases:{}};
    for(const wsl of [{enabled:'yes',sources:[]},{enabled:true,sources:[{distro:'--help',path:''}]},{enabled:true,sources:[{distro:'Ubuntu',path:'/a/../b'}]},{enabled:true,sources:[{distro:'Ubuntu',path:'~/.codex'}]},{enabled:true,sources:[{distro:'Ubuntu',path:''},{distro:'ubuntu',path:''}]}])expect(()=>validateSettings({...settings,wsl})).toThrow();
    expect(validateSettings({...settings,wsl:{enabled:true,sources:[{distro:'Ubuntu',path:'/home/user/.codex'}]}}).wsl?.sources).toHaveLength(1);
  });
});
