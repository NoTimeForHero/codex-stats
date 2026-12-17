import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { RemoteDevice, Thread, Turn, UsageEvent } from '../shared/types.js';
import type { Analytics } from './analytics.js';
import type { Transport } from './remote-http.js';
import { RemoteError } from './remote-http.js';

type Row = {kind:'thread'|'turn'|'event'|'meta';id:string;data:unknown};
type Page = {full:boolean;rows:Row[];cursor:number;more:boolean;rev:string};
type Entry = {kind:Row['kind'];id:string;data:string};
export type Snapshot = {threads:Thread[];turns:Turn[];events:UsageEvent[];weeklyResetAt:number|null};

// A single file makes the cache, transfer cursors and publication atomic.
// Dirty rows are a coalescing outbox, including deletions (JSON null).
export class RemoteStore {
  private db:Database.Database;
  private staged?:Analytics;
  constructor(file:string){
    this.db=new Database(file);
    this.db.pragma('journal_mode=WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox(kind TEXT,id TEXT,data TEXT,dirty INTEGER,PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS pending ON outbox(dirty);
      CREATE TABLE IF NOT EXISTS cache(device TEXT,kind TEXT,id TEXT,data TEXT,PRIMARY KEY(device,kind,id));
      CREATE TEMP TABLE incoming(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));
    `);
  }
  close(){this.db.close();}
  get(key:string){return (this.db.prepare('SELECT value FROM state WHERE key=?').pluck().get(key) as string|undefined)??'';}
  set(key:string,value:string){this.db.prepare('INSERT OR REPLACE INTO state VALUES(?,?)').run(key,value);}
  pending(){return this.db.prepare('SELECT count(*) FROM outbox WHERE dirty=1').pluck().get() as number;}
  stage(local:Analytics,complete:boolean){
    if(this.staged===local)return;
    const db=this.db;
    const upsert=db.prepare(`INSERT INTO outbox VALUES(?,?,?,1)
      ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,dirty=1 WHERE outbox.data<>excluded.data`);
    const previous=new Map<string,[string,string]>();
    if(complete)for(const {kind,id} of db.prepare("SELECT kind,id FROM outbox WHERE data<>'null'").iterate() as Iterable<Entry>)
      previous.set(kind+id,[kind,id]);
    const put=(kind:Row['kind'],id:string,value:unknown)=>{
      previous.delete(kind+id);
      upsert.run(kind,id,JSON.stringify(value));
    };
    db.transaction(()=>{
      for(const thread of local.threads.values())put('thread',thread.id,thread);
      for(const turn of local.turns)put('turn',JSON.stringify([turn.threadId,turn.id]),turn);
      for(const event of local.events)put('event',event.id,event);
      put('meta','week',{weeklyResetAt:local.weeklyResetAt});
      const remove=db.prepare("UPDATE outbox SET data='null',dirty=1 WHERE kind=? AND id=?");
      for(const [kind,id] of previous.values())remove.run(kind,id);
    })();
    this.staged=complete?local:undefined;
  }

  async send(api:Transport,id:string,name:string){
    const info=await api.call<{database:string;device:RemoteDevice;version:number}>('register',{id,name});
    if(info.version!==1||!info.database||info.device.id!==id)throw new RemoteError('Несовместимая версия сервера.');
    const {database,device:{rev:base}}=info;
    const full=database!==this.get('database')||base!==this.get('sent');
    if(!full&&!this.pending())return;
    const rev=randomUUID();
    let part=0,rows:Row[]=[],size=0;
    const flush=async(final:boolean)=>{
      const ack=await api.call<{rev:string}>('push',{device:id,database,base,rev,part,full,final,rows});
      if(final&&ack.rev!==rev)throw new RemoteError('Сервер не подтвердил запись.');
      part++;size=0;rows=[];
    };
    const sql=full?"SELECT * FROM outbox WHERE data<>'null'":'SELECT * FROM outbox WHERE dirty=1';
    for(const entry of this.db.prepare(sql).iterate() as Iterable<Entry>){
      const bytes=Buffer.byteLength(entry.data);
      if(bytes>256*1024)throw new RemoteError('Размер записи превышает 256 КиБ.');
      if(size+bytes>1024*1024||rows.length===256)await flush(false);
      size+=bytes+Buffer.byteLength(JSON.stringify(entry.id))+64;
      rows.push({kind:entry.kind,id:entry.id,data:JSON.parse(entry.data)});
    }
    await flush(true);
    this.db.transaction(()=>{
      this.db.exec("DELETE FROM outbox WHERE data='null';UPDATE outbox SET dirty=0 WHERE dirty=1");
      this.set('database',database);this.set('sent',rev);
    })();
  }

  async receive(api:Transport,peer:RemoteDevice){
    const db=this.db,device=peer.id,key='received:'+device,base=this.get(key);
    if(!peer.rev||base===peer.rev)return;
    db.exec('DELETE FROM incoming');
    const insert=db.prepare('INSERT INTO incoming VALUES(?,?,?)');
    let cursor=0;
    for(;;){
      const query=new URLSearchParams({device,base,rev:peer.rev,cursor:String(cursor)});
      const page:Page=await api.call('pull?'+query);
      if(page.rev!==peer.rev||(page.more&&page.cursor<=cursor))throw new RemoteError('Снимок устройства изменился.');
      db.transaction(()=>{
        for(const row of page.rows){
          if(!valid(row))throw new RemoteError('Сервер вернул некорректную статистику.');
          insert.run(row.kind,row.id,JSON.stringify(row.data));
        }
      })();
      cursor=page.cursor;
      if(page.more)continue;
      db.transaction(()=>{
        if(page.full)db.prepare('DELETE FROM cache WHERE device=?').run(device);
        db.prepare('INSERT OR REPLACE INTO cache SELECT ?,kind,id,data FROM incoming').run(device);
        db.prepare("DELETE FROM cache WHERE device=? AND data='null'").run(device);
        this.set(key,peer.rev);
        db.exec('DELETE FROM incoming');
      })();
      return;
    }
  }

  snapshot(device:string):Snapshot {
    const result:Snapshot={threads:[],turns:[],events:[],weeklyResetAt:null};
    for(const row of this.db.prepare('SELECT kind,data FROM cache WHERE device=?').iterate(device) as Iterable<Entry>){
      const data=JSON.parse(row.data);
      switch(row.kind){
        case 'thread':result.threads.push(data);break;
        case 'turn':result.turns.push(data);break;
        case 'event':result.events.push(data);break;
        case 'meta':result.weeklyResetAt=data.weeklyResetAt;break;
      }
    }
    result.events.sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));
    return result;
  }
}

function valid(row:Row){
  if(row.data===null)return true;
  if(!row.data||typeof row.data!=='object')return false;
  const item=row.data as Record<string,unknown>;
  if(row.kind==='meta')return item.weeklyResetAt===null||Number.isSafeInteger(item.weeklyResetAt);
  if(typeof item.id!=='string')return false;
  if(row.kind==='thread')return ['title','project','projectId','source','account','provider','cwd'].every(k=>typeof item[k]==='string')
    &&(!item.origins||Array.isArray(item.origins)&&item.origins.every(s=>typeof s==='string'));
  if(typeof item.threadId!=='string')return false;
  if(row.kind==='turn')return typeof item.status==='string';
  return row.kind==='event'&&Number.isSafeInteger(item.at)&&typeof item.provider==='string'
    &&(item.model===null||typeof item.model==='string')
    &&['input','cached','write','output','reasoning','total'].every(k=>item[k]===null||Number.isFinite(item[k]));
}
