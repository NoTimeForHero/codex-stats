import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { blankThread } from '../dist/server/source.js';
import { Analytics } from '../dist/server/analytics.js';
import { SnapshotPager } from '../dist/server/engine.js';
import { Remote } from '../dist/server/remote.js';

const bin=path.resolve(process.argv[2]||'dist/collector-server.exe');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'codex-stats-sync-'));
const hub=path.join(temp,'hub');
const profile=path.join(temp,'Laptop');
const options={windowsHide:true};
const listener=net.createServer().listen(0,'127.0.0.1');
await once(listener,'listening');
const port=listener.address().port;
listener.close();
await once(listener,'close');
let child;
const desktop=new Remote(path.join(temp,'Desktop'));
let laptop=new Remote(profile);
function data(name,count){
  const thread={...blankThread(name),title:'Проект '+name,source:'vscode',origins:['Windows'],available:true};
  const events=Array.from({length:count},(_,i)=>({id:'local:response:'+name+i,threadId:name,at:1700000000000+i,
    turnId:'turn-'+name,provider:'openai',model:'gpt-6.3-astra',quality:'record',input:10,output:5,total:15,reasoning:1,write:0,cached:0}));
  return new Analytics([thread],events,[{id:'turn-'+name,threadId:name,status:'completed',start:1,end:2,duration:1}],
    {sourcePath:temp,timezone:'UTC',aliases:{}});
}
async function stop(){
  if(!child||child.exitCode!==null)return;
  const exit=once(child,'exit');child.kill();await exit;child=undefined;
}
async function start(config){
  child=spawn(bin,['-data',hub,'-listen','127.0.0.1:'+port],{...options,stdio:['ignore','ignore','inherit']});
  for(let i=0;i<60;i++){
    try{await desktop.check(config);return;}catch(err){if(i===59)throw err;}
    await wait(100);
  }
}
async function sync(client,snapshot){
  await client.sync(snapshot,true,true);
  assert.equal(client.status().error,null);
  assert.equal(client.status().pending,0);
}
try{
  execFileSync(bin,['-init','-data',hub],options);
  const config={enabled:true,host:'127.0.0.1',name:'Desktop',port,
    fingerprint:new X509Certificate(fs.readFileSync(path.join(hub,'server.crt'))).fingerprint256,
    key:fs.readFileSync(path.join(hub,'access.key'),'utf8').trim()};
  await start(config);
  await assert.rejects(desktop.check({...config,key:'0'.repeat(64)}),/ключ/);
  await assert.rejects(desktop.check({...config,fingerprint:'0'.repeat(64)}),/Отпечаток/);
  await desktop.configure(config);
  await laptop.configure({...config,name:'Laptop'});
  assert(!JSON.stringify(desktop.settings()).includes(config.key));
  const a=data('a',12),b=data('b',1040);
  await sync(desktop,a);await sync(laptop,b);await sync(desktop,a);
  const id=laptop.status().id;
  assert.equal(desktop.view(a).overview('all',{}).totals.total,1052*15);
  assert.equal(desktop.view(a).history().length,2);
  desktop.select(id);
  assert.deepEqual(desktop.view(a).detail('b'),b.detail('b'));
  await sync(desktop,a);
  const backup=path.join(temp,'snapshot.db');
  execFileSync(bin,['-data',hub,'-backup',backup],options);
  await stop();
  const next=data('b',1042);
  await laptop.sync(next,true,true);
  assert.equal(laptop.status().pending,2);
  assert(laptop.status().error);
  await laptop.close();laptop=new Remote(profile);
  assert.equal(laptop.status().pending,2);
  await start(config);
  await laptop.configure({...laptop.settings(),name:'Notebook'});
  await sync(laptop,next);await sync(desktop,a);
  assert.equal(desktop.view(a).events.length,1042);
  assert.equal(desktop.status().devices.find(d=>d.id===id).name,'Notebook');
  await sync(laptop,a);await sync(desktop,a);
  desktop.select('all');
  assert.equal(desktop.view(a).events.length,12);
  await stop();
  for(const name of ['statistics.db','statistics.db-wal','statistics.db-shm'])fs.rmSync(path.join(hub,name),{force:true});
  fs.copyFileSync(backup,path.join(hub,'statistics.db'));
  await start(config);
  await sync(laptop,next);await sync(desktop,a);
  assert.equal(desktop.view(a).events.length,1054);
  const chats=Array.from({length:65},(_,i)=>data('project-'+i,1));
  const many=new Analytics(chats.flatMap(c=>[...c.threads.values()]),chats.flatMap(c=>c.events),
    chats.flatMap(c=>c.turns),b.settings);
  await sync(laptop,many);await sync(desktop,a);
  desktop.select(id);
  const remote=desktop.view(a),pager=new SnapshotPager(),rows=[];
  assert.deepEqual(remote.options(),many.options());
  assert.deepEqual(remote.overview('all',{},1770000000000),many.overview('all',{},1770000000000));
  assert.deepEqual(remote.history({search:'project-1'}),many.history({search:'project-1'}));
  let cursor;
  do{
    const page=pager.page({},()=>remote.history(),1,cursor);
    rows.push(...page.items);cursor=page.nextCursor;
  }while(cursor);
  // SnapshotPager uses structuredClone, including for null-prototype maps.
  assert.deepEqual(rows,structuredClone(many.history()));
  assert.equal(rows.length,65);
  console.log('OK: TLS, two profiles, paginated sync, detail, offline queue, restart, rename, deduplication and backup recovery.');
}finally{
  await stop();await laptop.close();await desktop.close();
  fs.rmSync(temp,{recursive:true,force:true});
}
