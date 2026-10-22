import type { FastifyInstance } from 'fastify';
import { createApp } from './app.js';
import { dataDir } from './config.js';
import { acquireDataLock,serverOptions,startupFailure } from './desktop.js';

const desktop=process.env.CODEX_STATS_DESKTOP==='1';
let app:FastifyInstance|undefined;
let lock:Awaited<ReturnType<typeof acquireDataLock>>|undefined;
let starting=true,stopRequested=false;
let closing:Promise<void>|undefined;

async function close(){
  stopRequested=true;
  if(starting)return;
  if(!closing)closing=(async()=>{
    try{await app?.close();}
    finally{await lock?.release();if(desktop)process.stdin.destroy();}
  })();
  return closing;
}
const requestClose=()=>{void close().catch(()=>{process.exitCode=1;});};
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,requestClose);
if(desktop){
  let input='';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data',(chunk:string)=>{
    input+=chunk;
    if(input.length>8192){requestClose();return;}
    let newline:number;
    while((newline=input.indexOf('\n'))!==-1){
      const line=input.slice(0,newline);input=input.slice(newline+1);
      try{if(JSON.parse(line).type==='shutdown')requestClose();}catch{}
    }
  });
  process.stdin.once('end',requestClose);
  process.stdin.once('error',requestClose);
  process.stdin.resume();
}

try{
  const options=serverOptions(process.env);
  lock=await acquireDataLock(dataDir());
  if(!stopRequested){
    ({app}=await createApp({directory:dataDir(),port:options.port,instance:options.instance,dev:process.argv.includes('--dev')}));
    if(!stopRequested){
      await app.listen({port:options.port,host:'127.0.0.1'});
      if(!stopRequested){
        const address=app.server.address();
        if(!address||typeof address==='string')throw new Error('Missing listener');
        if(desktop)process.stdout.write(JSON.stringify({type:'ready',instance:options.instance,port:address.port,pid:process.pid})+'\n');
        else{
          console.log(`Codex Stats: http://127.0.0.1:${address.port}`);
          console.log('Windows + WSL · Ctrl+C для остановки');
        }
      }
    }
  }
}catch(error){
  const failure=startupFailure(error);
  if(desktop)process.stdout.write(JSON.stringify(failure)+'\n');
  else console.error(failure.message);
  process.exitCode=1;stopRequested=true;
}finally{
  starting=false;
  if(stopRequested)await close();
}
