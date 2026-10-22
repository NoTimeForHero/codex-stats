import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import type { HistoryPage,HistoryRow,ImportReport,Overview,Period,Settings,SyncStatus,Thread,Turn,UsageEvent } from '../shared/types.js';
import { Analytics,type Filters } from './analytics.js';
import { dataDir,loadSettings,saveSettings } from './config.js';
import { openIndex } from './db.js';
import { hash } from './parser.js';

export class HttpError extends Error {
  constructor(public statusCode:number,message:string){super(message);}
}
export class SnapshotPager {
  private snapshots=new Map<string,{rows:HistoryRow[];filter:string;expires:number;revision:number}>();
  constructor(private ttl=30*60*1000,private capacity=12){}
  clear(){this.snapshots.clear();}
  page(filter:Filters,rows:()=>HistoryRow[],revision:number,cursor?:string,now=Date.now()):HistoryPage {
    for(const [id,s] of this.snapshots)if(s.expires<now)this.snapshots.delete(id);
    const key=hash(filter);let id:string,offset:number;
    if(cursor){
      const match=/^([a-f0-9-]{36})\.(\d+)$/.exec(cursor);
      if(!match)throw new HttpError(410,'Список устарел. Обновите историю.');
      id=match[1];offset=Number(match[2]);
      const snapshot=this.snapshots.get(id);
      if(!snapshot||snapshot.filter!==key||!Number.isSafeInteger(offset)||offset>snapshot.rows.length)throw new HttpError(410,'Список устарел. Обновите историю.');
    }else{
      id=randomUUID();offset=0;
      if(this.snapshots.size>=this.capacity)this.snapshots.delete(this.snapshots.keys().next().value!);
      // Rows are captured once so updates never move a chat between pages.
      this.snapshots.set(id,{rows:structuredClone(rows()),filter:key,expires:now+this.ttl,revision});
    }
    const snapshot=this.snapshots.get(id)!;
    const end=Math.min(offset+30,snapshot.rows.length);
    return {items:snapshot.rows.slice(offset,end),nextCursor:end<snapshot.rows.length?`${id}.${end}`:null,total:snapshot.rows.length,revision:snapshot.revision};
  }
}
export class Engine {
  settings:Settings;
  analytics:Analytics;
  readonly pager=new SnapshotPager();
  private worker:Worker|null=null;
  private statusValue:SyncStatus={running:false,completed:0,total:0,phase:'Ожидание',lastError:null,report:null,dataVersion:''};
  private overviewCache=new Map<string,{at:number;value:Overview}>();
  private timer:ReturnType<typeof setInterval>|null=null;
  private seen=Date.now();
  constructor(readonly directory=dataDir()){
    this.settings=loadSettings(directory);
    this.analytics=new Analytics([],[],[],this.settings);
    this.reload();
  }
  indexDir(settings=this.settings){return path.join(this.directory,'sources',hash(settings.sourcePath));}
  private readState(settings:Settings){
    const db=openIndex(this.indexDir(settings));
    try{
      const snapshot=db.transaction(()=>({
        threads:(db.prepare('SELECT data FROM threads ORDER BY id').all() as {data:string}[]).map(r=>JSON.parse(r.data) as Thread),
        events:(db.prepare('SELECT data FROM events ORDER BY at,id').all() as {data:string}[]).map(r=>JSON.parse(r.data) as UsageEvent),
        turns:(db.prepare('SELECT data FROM turns ORDER BY id').all() as {data:string}[]).map(r=>JSON.parse(r.data) as Turn),
        report:db.prepare("SELECT value FROM meta WHERE key='report'").get() as {value:string}|undefined,
      }))();
      const version=hash({threads:snapshot.threads,events:snapshot.events,turns:snapshot.turns,settings});
      return {version,analytics:version===this.statusValue.dataVersion?this.analytics:new Analytics(snapshot.threads,snapshot.events,snapshot.turns,settings),
        report:snapshot.report?JSON.parse(snapshot.report.value) as ImportReport:null};
    }finally{db.close();}
  }
  private publish(next:ReturnType<Engine['readState']>){
    if(next.version!==this.statusValue.dataVersion)this.overviewCache.clear();
    this.analytics=next.analytics;this.statusValue.dataVersion=next.version;this.statusValue.report=next.report;
  }
  reload(){this.publish(this.readState(this.settings));}
  status(){this.seen=Date.now();return structuredClone(this.statusValue);}
  start(){
    this.sync();
    this.timer=setInterval(()=>{if(Date.now()-this.seen<60000)this.sync();},15000);
    this.timer.unref();
  }
  sync():boolean {
    if(this.worker)return false;
    this.statusValue={...this.statusValue,running:true,phase:'Подготовка',completed:0,total:0,lastError:null};
    const worker=new Worker(new URL('./collector-worker.js',import.meta.url),{workerData:{sourcePath:this.settings.sourcePath,indexDir:this.indexDir()}});
    this.worker=worker;let done=false;
    worker.on('message',message=>{
      if(message.type==='progress'){
        this.statusValue.completed=message.completed;this.statusValue.total=message.total;this.statusValue.phase=message.phase;
      }else if(message.type==='done'){
        done=true;
        try{this.reload();this.statusValue.lastError=null;this.statusValue.phase='Данные обновлены';}
        catch{this.statusValue.lastError='Индекс не удалось прочитать. Повторите обновление.';}
      }else if(message.type==='error'){
        done=true;this.statusValue.lastError=message.error;this.statusValue.phase='Ошибка импорта';
      }
    });
    worker.on('error',()=>{this.statusValue.lastError='Сборщик завершился с ошибкой. Повторите обновление.';});
    worker.on('exit',()=>{
      if(this.worker!==worker)return;
      if(!done&&!this.statusValue.lastError)this.statusValue.lastError='Импорт прерван. Последние сохранённые данные доступны.';
      this.worker=null;this.statusValue.running=false;
    });
    return true;
  }
  updateSettings(settings:Settings){
    if(this.worker)throw new HttpError(409,'Дождитесь завершения импорта перед изменением настроек.');
    // Prepare the complete new snapshot before saving/publishing its label.
    // A damaged destination index must never relabel old data as another source.
    const next=this.readState(settings);
    saveSettings(settings,this.directory);this.settings=settings;this.pager.clear();this.publish(next);this.sync();
  }
  rebuild(){
    if(this.worker)throw new HttpError(409,'Дождитесь завершения текущего импорта.');
    const db=openIndex(this.indexDir());
    try{db.transaction(()=>{for(const table of ['events','threads','turns','files','occurrences','issues','meta'])db.exec(`DELETE FROM ${table}`);})();}
    finally{db.close();}
    this.pager.clear();this.reload();return this.sync();
  }
  overview(period:Period,filter:Filters){
    const key=hash({period,filter}),old=this.overviewCache.get(key);
    if(old&&Date.now()-old.at<10000)return old.value;
    const value=this.analytics.overview(period,filter);
    if(this.overviewCache.size>64)this.overviewCache.clear();
    this.overviewCache.set(key,{at:Date.now(),value});return value;
  }
  history(filter:Filters,cursor?:string){return this.pager.page(filter,()=>this.analytics.history(filter),this.statusValue.report?.revision||0,cursor);}
  async close(){
    if(this.timer)clearInterval(this.timer);
    const worker=this.worker;this.worker=null;if(worker)await worker.terminate();
  }
}
