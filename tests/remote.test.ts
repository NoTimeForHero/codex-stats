import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/server/app.js';
import { Analytics } from '../src/server/analytics.js';
import { blankThread } from '../src/server/source.js';
import { Remote } from '../src/server/remote.js';
import { Transport } from '../src/server/remote-http.js';

const config={enabled:true,host:'127.0.0.1',name:'PC',port:8080,key:'a'.repeat(64),fingerprint:'b'.repeat(64)};
const dirs:string[]=[];
const temp=()=>{const p=fs.mkdtempSync(path.join(os.tmpdir(),'codex-remote-'));dirs.push(p);return p;};
const settings={sourcePath:'x',timezone:'UTC',aliases:{}};
const local=new Analytics([{...blankThread('a'),source:'vscode',title:'Local',origins:['Windows']}],[],[],settings);
afterEach(()=>{
  vi.restoreAllMocks();
  for(const d of dirs.splice(0))fs.rmSync(d,{recursive:true,force:true});
});

describe('device synchronization',()=>{
  it('keeps secrets off local read APIs, even with a disabled configuration',async()=>{
    const directory=temp();
    const {app}=await createApp({directory,autoStart:false,serveClient:false});
    const headers={host:'127.0.0.1:3210'};
    try{
      const write=(body:unknown)=>app.inject({method:'POST',url:'/api/remote/settings',headers,payload:body as object});
      expect((await write({...config,host:'bad/host'})).statusCode).toBe(400);
      expect((await write({...config,fingerprint:''})).statusCode).toBe(400);
      const response=await write({...config,enabled:false});
      expect(response.statusCode).toBe(200);
      expect(response.json().hasKey).toBe(true);
      expect(response.body).not.toContain(config.key);
      for(const url of ['/api/config','/api/status','/api/tray'])
        expect((await app.inject({url,headers})).body).not.toContain(config.key);
    }finally{await app.close();}
  });

  it('publishes only complete peer revisions and retains selection offline across restart',async()=>{
    const dir=temp();
    let client=new Remote(dir);
    await client.configure(config);
    const id=client.status().id;
    let sent='',peerRev='one',fail=false;
    const peer={...blankThread('b'),title:'Laptop',source:'vscode',origins:['Windows']};
    vi.spyOn(Transport.prototype,'call').mockImplementation(async(endpoint,payload:any)=>{
      if(endpoint==='register')return {version:1,database:'db',device:{id,rev:sent}};
      if(endpoint==='push'){sent=payload.rev;return {rev:sent};}
      if(endpoint==='devices')return [{id:'b',name:'Laptop',rev:peerRev,updated:1}];
      if(endpoint.includes('cursor=1'))throw new Error('incomplete page');
      return {rev:peerRev,full:true,more:fail,cursor:1,rows:[{kind:'thread',id:'b',data:peer}]};
    });
    try{
      await client.sync(local,true,true);
      expect(client.view(local).threads.get('b')?.origins).toEqual(['Windows','Laptop']);
      expect(client.view(local).threads.size).toBe(2);
      client.select('b');
      expect(client.view(local).threads.get('b')?.title).toBe('Laptop');
      peer.title='Partial';peerRev='two';fail=true;
      await client.sync(local,true,true);
      expect(client.status().error).toBeTruthy();
      await client.close();client=new Remote(dir);
      expect(client.status().selected).toBe('b');
      expect(client.view(local).threads.get('b')?.title).toBe('Laptop');
      client.select(id);expect(client.view(local)).toBe(local);
      await client.configure({...config,enabled:false});
      expect(client.view(local)).toBe(local);
    }finally{await client.close();}
  });

  it('withholds removals after source failure and coalesces overlapping exchanges',async()=>{
    const client=new Remote(temp());
    await client.configure(config);
    const batches:any[][]=[];
    let sent='',pulls=0;
    vi.spyOn(Transport.prototype,'call').mockImplementation(async(endpoint,payload:any)=>{
      if(endpoint==='register')return {version:1,database:'db',device:{id:client.status().id,rev:sent}};
      if(endpoint==='push'){batches.push(payload.rows);sent=payload.rev;return {rev:sent};}
      if(endpoint==='devices'){pulls++;return [];}
      throw Error('unexpected request');
    });
    try{
      const empty=new Analytics([],[],[],settings);
      await Promise.all([client.sync(local,false,true),client.sync(empty,true,false)]);
      expect(pulls).toBe(1);
      expect(batches).toHaveLength(1);
      await client.sync(empty,true,true);
      expect(batches[1]).toEqual([{kind:'thread',id:'a',data:null}]);
    }finally{await client.close();}
  });
});
