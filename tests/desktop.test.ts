import { afterAll,afterEach,beforeAll,describe,expect,it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile,spawn,type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { acquireDataLock,processAlive,serverOptions,startupFailure } from '../src/server/desktop.js';

const repository=fileURLToPath(new URL('../',import.meta.url));
const compiled=path.join(repository,'.local','desktop-tests-'+randomUUID());
const folders:string[]=[];
const children=new Set<ChildProcessWithoutNullStreams>();
const temp=()=>{const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codex-stats-desktop-'));folders.push(directory);return directory;};
function dataDirectory(){
  const directory=temp(),source=path.join(directory,'empty-source');fs.mkdirSync(source);
  fs.writeFileSync(path.join(directory,'settings.json'),JSON.stringify({sourcePath:source,timezone:'UTC',aliases:{},wsl:{enabled:false,sources:[]}}));
  return directory;
}
function start(directory:string,extra:NodeJS.ProcessEnv={}){
  const instance=randomUUID();
  const child=spawn(process.execPath,[path.join(compiled,'server','main.js')],{cwd:repository,windowsHide:true,stdio:'pipe',env:{...process.env,CODEX_STATS_DATA_DIR:directory,CODEX_STATS_DESKTOP:'1',CODEX_STATS_INSTANCE:instance,CODEX_STATS_PORT:'0',...extra}});
  children.add(child);
  const lines:Record<string,unknown>[]=[];
  let stderr='';child.stderr.setEncoding('utf8');child.stderr.on('data',value=>{stderr+=value;});
  const exited=new Promise<{code:number|null;signal:NodeJS.Signals|null}>(resolve=>child.once('exit',(code,signal)=>{children.delete(child);resolve({code,signal});}));
  const output=createInterface({input:child.stdout});
  const first=new Promise<Record<string,unknown>>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Server did not report readiness: '+stderr)),15000);
    output.on('line',line=>{
      try{const message=JSON.parse(line);lines.push(message);if(lines.length===1){clearTimeout(timer);resolve(message);}}
      catch{clearTimeout(timer);reject(new Error('Unexpected server output'));}
    });
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('exit',()=>{clearTimeout(timer);if(lines.length===0)reject(new Error('Server exited before readiness: '+stderr));});
  });
  return {child,instance,first,exited,lines,stderr:()=>stderr};
}
function get(port:number,headers:Record<string,string>={}){
  return new Promise<{status:number;body:any}>((resolve,reject)=>{
    http.get({hostname:'127.0.0.1',port,path:'/api/health',headers},response=>{
      let body='';response.setEncoding('utf8');response.on('data',chunk=>{body+=chunk;});
      response.on('end',()=>resolve({status:response.statusCode!,body:JSON.parse(body)}));
    }).on('error',reject);
  });
}
beforeAll(async()=>{
  await promisify(execFile)(process.execPath,[path.join(repository,'node_modules/typescript/bin/tsc'),'-p',path.join(repository,'tsconfig.server.json'),'--outDir',compiled],{cwd:repository,windowsHide:true});
},30000);
afterEach(async()=>{
  const remaining=[...children];
  await Promise.all(remaining.map(async child=>{
    const exit=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
    child.kill();await exit;
  }));
  for(const directory of folders.splice(0))fs.rmSync(directory,{recursive:true,force:true});
});
afterAll(()=>fs.rmSync(compiled,{recursive:true,force:true}));

describe('desktop server startup contract',()=>{
  it('keeps CLI defaults and requires a UUID plus a valid desktop port',()=>{
    expect(serverOptions({})).toMatchObject({desktop:false,port:3210});
    expect(serverOptions({CODEX_STATS_DESKTOP:'1',CODEX_STATS_INSTANCE:randomUUID()})).toMatchObject({desktop:true,port:0});
    for(const CODEX_STATS_PORT of ['0','1023','65536','NaN'])expect(()=>serverOptions({CODEX_STATS_PORT})).toThrow();
    expect(()=>serverOptions({CODEX_STATS_DESKTOP:'1',CODEX_STATS_INSTANCE:'bad'})).toThrow();
    expect(startupFailure(new Error('private source path /secret')).message).not.toContain('secret');
  });
  it('binds an ephemeral loopback port, verifies its identity, and protects the actual Host and Origin',async()=>{
    const directory=dataDirectory(),server=start(directory),ready=await server.first;
    expect(ready).toMatchObject({type:'ready',instance:server.instance,pid:server.child.pid,port:expect.any(Number)});
    const port=ready.port as number;expect(port).toBeGreaterThan(0);
    expect(await get(port)).toEqual({status:200,body:{application:'codex-stats',instance:server.instance,pid:server.child.pid}});
    expect((await get(port,{host:`evil.example:${port}`})).status).toBe(403);
    expect((await get(port,{host:'127.0.0.1:0'})).status).toBe(403);
    expect((await get(port,{origin:'http://127.0.0.1:3210'})).status).toBe(403);
    expect((await get(port,{origin:`http://127.0.0.1:${port}`})).status).toBe(200);
    server.child.stdin.write(JSON.stringify({type:'shutdown'})+'\n');
    expect(await server.exited).toEqual({code:0,signal:null});
    expect(fs.existsSync(path.join(directory,'server.lock'))).toBe(false);
    expect(server.lines).toHaveLength(1);
    await expect(get(port)).rejects.toThrow();
  },20000);
  it('exits and releases its lock when its launcher stdin disappears',async()=>{
    const directory=dataDirectory(),server=start(directory);await server.first;
    server.child.stdin.end();
    expect(await server.exited).toEqual({code:0,signal:null});
    expect(fs.existsSync(path.join(directory,'server.lock'))).toBe(false);
    const replacement=start(directory);expect(await replacement.first).toMatchObject({type:'ready'});
    replacement.child.stdin.end();expect((await replacement.exited).code).toBe(0);
  },20000);
  it('prevents desktop and CLI servers from owning the same data, then recovers after a crash',async()=>{
    const directory=dataDirectory(),owner=start(directory);await owner.first;
    const second=start(directory);expect(await second.first).toMatchObject({type:'error',code:'DATA_DIR_IN_USE'});
    expect((await second.exited).code).toBe(1);
    const cli=start(directory,{CODEX_STATS_DESKTOP:'0',CODEX_STATS_PORT:'3210'});
    await expect(cli.first).rejects.toThrow('Server exited before readiness');expect((await cli.exited).code).toBe(1);
    owner.child.kill();await owner.exited;
    expect(fs.existsSync(path.join(directory,'server.lock'))).toBe(true);
    const recovered=start(directory);expect(await recovered.first).toMatchObject({type:'ready'});
    recovered.child.stdin.end();expect((await recovered.exited).code).toBe(0);
  },20000);
  it('recovers an abandoned PID file and does not remove a lock it no longer owns',async()=>{
    const directory=temp();expect(processAlive(2147483647)).toBe(false);
    fs.writeFileSync(path.join(directory,'server.lock'),JSON.stringify({pid:2147483647,owner:randomUUID()}));
    const lock=await acquireDataLock(directory);
    const replacement={pid:process.pid,owner:randomUUID()};
    fs.writeFileSync(lock.filename,JSON.stringify(replacement));
    await lock.release();expect(JSON.parse(fs.readFileSync(lock.filename,'utf8'))).toEqual(replacement);
  });
});
