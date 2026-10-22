import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash,randomUUID } from 'node:crypto';

export class ServerStartupError extends Error {
  constructor(readonly code:string,message:string){super(message);}
}

export function serverOptions(env:NodeJS.ProcessEnv){
  const desktop=env.CODEX_STATS_DESKTOP==='1';
  const instance=env.CODEX_STATS_INSTANCE;
  if(desktop&&(!instance||!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(instance)))
    throw new ServerStartupError('INVALID_INSTANCE','Не указан идентификатор запуска настольного приложения.');
  const port=Number(env.CODEX_STATS_PORT??(desktop?0:3210));
  if(!Number.isInteger(port)||(!(desktop&&port===0)&&(port<1024||port>65535)))
    throw new ServerStartupError('INVALID_PORT','CODEX_STATS_PORT должен быть числом от 1024 до 65535; настольное приложение также допускает 0.');
  return {desktop,instance:desktop?instance:undefined,port};
}

export function processAlive(pid:unknown):boolean {
  if(!Number.isSafeInteger(pid)||(pid as number)<1)return false;
  try{process.kill(pid as number,0);return true;}
  catch(error){return (error as NodeJS.ErrnoException).code!=='ESRCH';}
}

/**
 * The file records ownership across crashes. A Windows named pipe also
 * serializes stale-file recovery: libuv uses FIRST_PIPE_INSTANCE, and the OS
 * releases that claim automatically even after forced termination.
 */
export async function acquireDataLock(directory:string){
  fs.mkdirSync(directory,{recursive:true});
  const canonical=fs.realpathSync.native(directory);
  const filename=path.join(canonical,'server.lock');
  let guard:net.Server|undefined;
  const inUse=()=>new ServerStartupError('DATA_DIR_IN_USE','Эта папка данных уже используется другим экземпляром Codex Stats.');
  if(process.platform==='win32'){
    const key=createHash('sha256').update(canonical.toLowerCase()).digest('hex').slice(0,40);
    guard=net.createServer(socket=>socket.destroy());
    try{
      await new Promise<void>((resolve,reject)=>{
        guard!.once('error',reject);
        guard!.listen(`\\\\.\\pipe\\codex-stats-data-${key}`,()=>{guard!.removeListener('error',reject);resolve();});
      });
      guard.unref();
    }catch(error){
      guard.close(()=>{});
      if(['EADDRINUSE','EACCES'].includes((error as NodeJS.ErrnoException).code||''))throw inUse();
      throw error;
    }
  }
  const owner=randomUUID();
  let ownsFile=false;
  const closeGuard=()=>new Promise<void>(resolve=>{if(guard?.listening)guard.close(()=>resolve());else resolve();});
  try{
    let previous:{pid?:unknown;owner?:unknown}|undefined;
    let existed=false;
    try{const contents=fs.readFileSync(filename,'utf8');existed=true;previous=JSON.parse(contents);}
    catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT'){
        // An incomplete file is safe to reclaim only while holding the kernel
        // claim; otherwise a concurrent writer might still be filling it.
        if(!guard)throw inUse();
      }
    }
    if(previous&&processAlive(previous.pid))throw inUse();
    if(existed)fs.unlinkSync(filename);
    const handle=fs.openSync(filename,'wx',0o600);
    try{fs.writeFileSync(handle,JSON.stringify({pid:process.pid,owner,startedAt:Date.now()}));fs.fsyncSync(handle);}
    finally{fs.closeSync(handle);}
    ownsFile=true;
  }catch(error){await closeGuard();if((error as NodeJS.ErrnoException).code==='EEXIST')throw inUse();throw error;}
  let released=false;
  return {
    filename,owner,
    async release(){
      if(released)return;released=true;
      try{
        if(ownsFile){
          let current:{owner?:string}|undefined;
          try{current=JSON.parse(fs.readFileSync(filename,'utf8'));}catch{}
          if(current?.owner===owner)fs.unlinkSync(filename);
        }
      }finally{await closeGuard();}
    }
  };
}

export function startupFailure(error:unknown){
  if(error instanceof ServerStartupError)return {type:'error',code:error.code,message:error.message};
  if((error as NodeJS.ErrnoException)?.code==='EADDRINUSE')return {type:'error',code:'PORT_IN_USE',message:'Локальный порт занят другим приложением.'};
  return {type:'error',code:'STARTUP_FAILED',message:'Не удалось запустить локальный сервер Codex Stats. Проверьте доступ к папке приложения и данным.'};
}
