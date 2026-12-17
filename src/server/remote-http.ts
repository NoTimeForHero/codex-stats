import { X509Certificate } from 'node:crypto';
import https from 'node:https';
import tls from 'node:tls';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { RemoteConfig } from '../shared/types.js';

export type Connection = Omit<RemoteConfig,'hasKey'> & { key:string };
export class RemoteError extends Error {}

export function connection(raw:unknown, previous:Connection):Connection {
  if(!raw||typeof raw!=='object')throw new RemoteError('Проверьте настройки сервера.');
  const input=raw as Record<string,unknown>;
  const str=(name:string)=>typeof input[name]==='string'?input[name].trim():'';
  const enabled=input.enabled,host=str('host'),port=input.port,name=str('name');
  const fingerprint=str('fingerprint').replace(/[:\s]/g,'').toLowerCase();
  const key=str('key')||(fingerprint===previous.fingerprint?previous.key:'');
  if(typeof enabled!=='boolean'||typeof port!=='number'||!Number.isInteger(port)||port<1||port>65535||
    !name||name.length>64||host.length>253||!/^[-a-zA-Z0-9.]*$/.test(host))
    throw new RemoteError('Проверьте адрес, порт и имя устройства.');
  if(enabled&&(!host||!/^[a-f0-9]{64}$/.test(fingerprint)||!/^[!-~]{32,256}$/.test(key)))
    throw new RemoteError('Укажите адрес, отпечаток SHA-256 и ключ из access.key.');
  return {enabled,host,port,name,fingerprint,key};
}

// Discover only the public certificate on the first unauthenticated handshake.
// Pin it out of band before allowing any request with the shared key.
async function pinnedCertificate(c:Connection,signal:AbortSignal){
  return new Promise<string>((resolve,reject)=>{
    signal.throwIfAborted();
    const socket=tls.connect({host:c.host,port:c.port,rejectUnauthorized:false},()=>{
      const cert=socket.getPeerCertificate();
      socket.end();
      if(cert.fingerprint256?.replaceAll(':','').toLowerCase()!==c.fingerprint)
        return reject(new RemoteError('Отпечаток сертификата сервера не совпадает.'));
      resolve(new X509Certificate(cert.raw).toString());
    });
    socket.setTimeout(8000,()=>socket.destroy(new Error('timeout')));
    socket.once('error',reject);
    const stop=()=>socket.destroy();
    signal.addEventListener('abort',stop,{once:true});
    socket.once('close',()=>{signal.removeEventListener('abort',stop);reject(new Error('closed'));});
  });
}

export class Transport {
  private cert?:string;
  constructor(private c:Connection,private signal:AbortSignal){}
  async call<T>(endpoint:string,payload?:unknown):Promise<T>{
    this.cert??=await pinnedCertificate(this.c,this.signal);
    const body=payload===undefined?undefined:gzipSync(JSON.stringify(payload),{level:1});
    return new Promise<T>((resolve,reject)=>{
      const req=https.request({
        hostname:this.c.host,port:this.c.port,servername:'codex-stats.local',
        ca:this.cert,agent:false,signal:this.signal,method:body?'POST':'GET',path:'/api/v1/'+endpoint,
        headers:{Authorization:'Bearer '+this.c.key,'Accept-Encoding':'gzip',
          ...(body?{'Content-Type':'application/json','Content-Encoding':'gzip','Content-Length':body.length}:{})},
      },res=>{
        res.once('error',reject);
        const chunks:Buffer[]=[];let size=0;
        res.on('data',(b:Buffer)=>{
          if((size+=b.length)>4*1024*1024){res.destroy(new Error('response too large'));return;}
          chunks.push(b);
        });
        res.on('end',()=>{
          try{
            if(res.statusCode===401)throw new RemoteError('Сервер отклонил ключ доступа.');
            if(res.statusCode===409)throw new RemoteError('Данные изменились во время обмена. Повторим синхронизацию.');
            if(res.statusCode!==200)throw new RemoteError('Сервер отклонил запрос (HTTP '+res.statusCode+').');
            const buffer=Buffer.concat(chunks);
            const bytes=res.headers['content-encoding']==='gzip'?gunzipSync(buffer,{maxOutputLength:8*1024*1024}):buffer;
            resolve(JSON.parse(bytes.toString('utf8')) as T);
          }catch(err){reject(err);}
        });
      });
      req.on('error',reject);
      // Publishing a large snapshot can take minutes on an SD-card-based Pi.
      req.setTimeout(endpoint==='push' ? 300000 : 20000,()=>req.destroy(new Error('timeout')));
      req.end(body);
    });
  }
}
