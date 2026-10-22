import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {catalogFromMetadata,readCatalog,type CatalogMetadata} from '../src/server/source.js';

const runner=vi.hoisted(()=>vi.fn());
vi.mock('node:child_process',()=>({execFile:runner}));
import {discoverWsl,readWslSource,wslPath} from '../src/server/wsl.js';

const metadata=():CatalogMetadata=>({
  threads:[{id:'root',title:'Task',created_at:1792670400,source:'vscode',originator:'Codex Desktop',model_provider:'openai',cwd:'/work/Project',rollout_path:'/home/user/.codex/sessions/task.jsonl',project_id:'p',creator_account_id:'account'},
    {id:'agent',title:'Helper',source:JSON.stringify({subagent:{thread_spawn:{parent_thread_id:'root'}}}),cwd:'/work/Project',rollout_path:'/mnt/d/Work/agent.jsonl'}],
  projects:[{id:'p',name:'Project name'}],parents:[],
  turns:[{thread_id:'root',turn_id:'turn',started_at:1792670400,completed_at:1792670402,duration_ms:2000,status:'completed'}],
  dates:[{thread_id:'root',at:1792670402000}],issues:[],remoteThreads:[],
});
function mockWsl(data=metadata(),running='Ubuntu',all='Ubuntu\r\nDebian\r\ndocker-desktop\r\ndocker-desktop-data'){
  runner.mockImplementation((_executable:string,args:string[],_options:unknown,done:Function)=>{
    const output=args[0]==='--list'?Buffer.from('\uFEFF'+(args.includes('--running')?running:all)+'\r\n','utf16le'):
      Buffer.from(JSON.stringify({root:'/home/user/.codex',defaultRoot:'/home/user/.codex',metadata:data}));
    done(null,output,Buffer.alloc(0));return {kill:()=>true};
  });
}
beforeEach(()=>{runner.mockReset();mockWsl();});
afterEach(()=>{vi.restoreAllMocks();});

describe('WSL source adapter',()=>{
  it('discovers running and stopped user distros from UTF-16 output without starting either',async()=>{
    expect(await discoverWsl()).toEqual([{distro:'Ubuntu',running:true},{distro:'Debian',running:false}]);
    expect(runner.mock.calls.every(call=>call[1][0]==='--list')).toBe(true);
  });
  it('uses a fixed Python helper with isolated argv and returns selected metadata paths',async()=>{
    const result=await readWslSource({distro:'Ubuntu',path:''});
    expect(result.root).toBe('\\\\wsl.localhost\\Ubuntu\\home\\user\\.codex');
    expect(result.defaultRoot).toBe(result.root);
    expect(result.catalog.paths.get('root')).toBe(result.root+'\\sessions\\task.jsonl');
    expect(result.catalog.paths.get('agent')).toBe('D:\\Work\\agent.jsonl');
    expect(result.catalog.threads[0]).toMatchObject({project:'Project name',projectId:'project:p',lastMessageAt:1792670402000,cwd:'/work/Project'});
    expect(result.catalog.threads[0].account).not.toBe('account');
    expect(result.catalog.threads[1]).toMatchObject({kind:'subagent',parentId:'root'});
    expect(result.catalog.turns[0]).toMatchObject({start:1792670400000,end:1792670402000,duration:2000});
    const call=runner.mock.calls.find(c=>c[1][0]==='--distribution')!,args=call[1] as string[];
    expect(call[0]).toBe('wsl.exe');expect(call[2]).toMatchObject({shell:false,windowsHide:true,timeout:30000,maxBuffer:32*1024*1024});
    expect(args.slice(0,5)).toEqual(['--distribution','Ubuntu','--exec','/usr/bin/python3','-c']);
    expect(JSON.parse(args[6])).toEqual({root:null});
    expect(args[5]).toContain("'?mode=ro'");expect(args[5]).toContain('PRAGMA query_only=ON');expect(args[5]).toContain("db.execute('BEGIN')");
    expect(args[5]).not.toMatch(/SELECT \*|auth\.json|shutil|subprocess/);
  });
  it('passes a path containing shell punctuation as JSON data, never as a shell command',async()=>{
    const requested="/home/user/project ' quoted; $(echo marker)/.codex";
    await readWslSource({distro:'Ubuntu',path:requested});
    const args=runner.mock.calls.find(c=>c[1][0]==='--distribution')![1] as string[];
    expect(JSON.parse(args[6])).toEqual({root:requested});expect(args[5]).not.toContain(requested);
  });
  it('returns the default home root separately when an explicit source lives on a mounted drive',async()=>{
    const defaultRunner=runner.getMockImplementation()!;
    runner.mockImplementation((file:string,args:string[],options:unknown,done:Function)=>{
      if(args[0]==='--list')return defaultRunner(file,args,options,done);
      done(null,Buffer.from(JSON.stringify({root:'/mnt/d/Codex archive',defaultRoot:'/home/user/.codex',metadata:metadata()})),Buffer.alloc(0));
      return {kill:()=>true};
    });
    const result=await readWslSource({distro:'Ubuntu',path:'/mnt/d/Codex archive'});
    expect(result.root).toBe('D:\\Codex archive');expect(result.defaultRoot).toBe('\\\\wsl.localhost\\Ubuntu\\home\\user\\.codex');
  });
  it('refuses stopped distros without invoking a guest command',async()=>{
    await expect(readWslSource({distro:'Debian',path:''})).rejects.toThrow('остановлен');
    expect(runner.mock.calls.every(call=>call[1][0]==='--list')).toBe(true);
  });
  it('rejects distro/path traversal before running WSL',async()=>{
    for(const source of [{distro:'../Ubuntu',path:''},{distro:'Ubuntu\\Other',path:''},{distro:'Ubuntu.',path:''},{distro:'Ubuntu ',path:''},{distro:'Ubuntu',path:'/home/user/../other'},
      {distro:'Ubuntu',path:'C:\\codex'},{distro:'docker-desktop',path:''}])await expect(readWslSource(source)).rejects.toThrow();
    expect(runner).not.toHaveBeenCalled();
  });
  it('sanitizes child-process failures instead of exposing private stderr',async()=>{
    runner.mockImplementation((_f:unknown,_a:unknown,_o:unknown,done:Function)=>done(Object.assign(new Error('PRIVATE_STDERR'),{code:'EACCES'}),Buffer.alloc(0),Buffer.from('PRIVATE_STDERR')));
    await expect(discoverWsl()).rejects.toThrow('Не удалось получить список WSL');
    await expect(discoverWsl()).rejects.not.toThrow('PRIVATE_STDERR');
  });
  it('treats an unavailable WSL installation as no discovered sources',async()=>{
    runner.mockImplementation((_f:unknown,_a:unknown,_o:unknown,done:Function)=>done(Object.assign(new Error('missing'),{code:'ENOENT'})));
    expect(await discoverWsl()).toEqual([]);
  });
  it('surfaces non-specific exit code 1 instead of silently reporting no distros',async()=>{
    runner.mockImplementation((_f:unknown,_a:unknown,_o:unknown,done:Function)=>done(Object.assign(new Error('PRIVATE_ACCESS_DENIED'),{code:1})));
    await expect(discoverWsl()).rejects.toThrow('Не удалось получить список WSL');
  });
  it('maps drive roots and Linux UNC paths without traversal',()=>{
    expect(wslPath('Ubuntu','/mnt/c')).toBe('C:\\');expect(wslPath('Ubuntu','/mnt/c/')).toBe('C:\\');
    expect(wslPath('Ubuntu','/home/user/Папка')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\user\\Папка');
    expect(()=>wslPath('Ubuntu','/home/user/../secret')).toThrow();
  });
  it('keeps Linux project paths case-sensitive and reports unsupported journal paths',async()=>{
    const data=metadata();data.threads=[{id:'a',cwd:'/work/Project',rollout_path:'/safe/../secret'},{id:'b',cwd:'/work/project'}];mockWsl(data);
    const result=await readWslSource({distro:'Ubuntu',path:'/home/user/.codex'});
    expect(result.catalog.threads[0].projectId).not.toBe(result.catalog.threads[1].projectId);
    expect(result.catalog.paths.has('a')).toBe(false);expect(result.catalog.issues).toContain('wsl_path_unsupported');
  });
});

describe('shared catalog metadata conversion',()=>{
  it('retains Windows GUI remote counts and IDs while excluding local catalog entries',()=>{
    const data=metadata();data.remoteThreads=[{kind:'local',id:'root'},{kind:'ssh',id:'remote'},{kind:'chatgpt',id:'cloud'}];
    const result=catalogFromMetadata(data);
    expect(result.remote).toEqual({ssh:1,chatgpt:1});expect(result.remoteThreads).toEqual([{kind:'ssh',id:'remote'},{kind:'chatgpt',id:'cloud'}]);
  });
  it('reads supported local schemas in readonly transactions without indexing transcript columns',()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'codex-stats-catalog-'));fs.mkdirSync(path.join(root,'sqlite'));
    try{
      const db=new Database(path.join(root,'state_5.sqlite'));
      db.exec("CREATE TABLE threads(id TEXT,title TEXT,created_at_ms INTEGER,source TEXT,originator TEXT,rollout_path TEXT,private_transcript TEXT);INSERT INTO threads VALUES('root','Task',1792670400000,'vscode','Codex Desktop','D:\\task.jsonl','PRIVATE_TRANSCRIPT')");db.close();
      const app=new Database(path.join(root,'sqlite','codex-dev.db'));
      app.exec("CREATE TABLE local_thread_catalog(host_id TEXT,thread_id TEXT);CREATE TABLE local_thread_catalog_hosts(host_id TEXT,host_kind TEXT);INSERT INTO local_thread_catalog VALUES('h','remote');INSERT INTO local_thread_catalog_hosts VALUES('h','ssh')");app.close();
      const before=fs.readFileSync(path.join(root,'state_5.sqlite')),result=readCatalog(root);
      expect(result.threads[0]).toMatchObject({id:'root',title:'Task',createdAt:1792670400000});
      expect(result.remoteThreads).toEqual([{kind:'ssh',id:'remote'}]);expect(result.remote).toEqual({ssh:1});
      expect(JSON.stringify(result)).not.toContain('PRIVATE_TRANSCRIPT');expect(fs.readFileSync(path.join(root,'state_5.sqlite'))).toEqual(before);
    }finally{fs.rmSync(root,{recursive:true,force:true});}
  });
});
