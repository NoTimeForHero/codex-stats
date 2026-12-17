import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { HistoryPage,HistoryRow,Overview,Period,PriceSnapshot,Settings,SyncStatus } from '../shared/types.js';
import { Analytics,type Filters } from './analytics.js';
import { dataDir,loadSettings,saveSettings } from './config.js';
import { hash } from './parser.js';
import { PriceCatalog } from './pricing.js';
import { clearSources, readSources } from './sources.js';
import { Remote } from './remote.js';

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
  readonly remote:Remote;
  private background=process.env.CODEX_STATS_TRAY==='1';
  private lastImport=0;
  private lastExchange=0;
  private forceExchange=false;
  private readonly priceCatalog:PriceCatalog;
  private indexVersion='';
  constructor(readonly directory=dataDir()){
    this.settings=loadSettings(directory);
    this.remote=new Remote(directory);
    this.priceCatalog=new PriceCatalog(directory);
    this.analytics=new Analytics([],[],[],this.settings,this.priceCatalog.snapshot);
    this.reload();
  }
  private readState(settings:Settings){
      const snapshot=readSources(this.directory,settings);
      const weeklyResetAt=snapshot.weeklyLimit?.resetsAt??null;
      // Keep the overview display preference out of the index revision.
      const {showDiscountsOnOverview,...analyticsSettings}=settings;
      const version=hash({threads:snapshot.threads,events:snapshot.events,turns:snapshot.turns,settings:analyticsSettings,weeklyResetAt});
      return {version,analytics:version===this.indexVersion?this.analytics:new Analytics(snapshot.threads,snapshot.events,snapshot.turns,settings,this.analytics.prices,weeklyResetAt),
        report:snapshot.report};
  }
  private publish(next:ReturnType<Engine['readState']>){
    const version=hash([next.version,next.analytics.prices.version]);
    if(version!==this.statusValue.dataVersion)this.overviewCache.clear();
    this.indexVersion=next.version;
    this.analytics=next.analytics;this.statusValue.dataVersion=version;this.statusValue.report=next.report;
  }
  private applyPrices=(prices:PriceSnapshot)=>{
    const {threads,events,turns,weeklyResetAt}=this.analytics;
    const analytics=new Analytics([...threads.values()],events,turns,this.settings,prices,weeklyResetAt);
    this.publish({version:this.indexVersion,analytics,report:this.statusValue.report});
  }
  reload(){this.publish(this.readState(this.settings));}
  get view(){return this.remote.view(this.analytics);}
  status(tray=false){
    if(!tray)this.seen=Date.now();
    return {...structuredClone(this.statusValue),dataVersion:this.statusValue.dataVersion+'-'+this.remote.version,remote:this.remote.status()};
  }
  tray(background:boolean){
    this.background=background;
    if(!background){this.seen=Date.now();this.sync(true);}
  }
  start(){
    this.priceCatalog.start(this.applyPrices);
    this.sync();
    this.timer=setInterval(()=>{
      if(this.background||Date.now()-this.seen>=60000){
        if((this.background||this.remote.enabled)&&Date.now()-this.lastImport>=59500)this.sync();
      }else this.sync();
    },15000);
    this.timer.unref();
  }
  sync(manual=false):boolean {
    this.forceExchange ||= manual;
    if(this.worker)return false;
    this.lastImport=Date.now();
    this.statusValue={...this.statusValue,running:true,phase:'Подготовка',completed:0,total:0,lastError:null};
    const worker=new Worker(new URL('./collector-worker.js',import.meta.url),{workerData:{settings:this.settings,directory:this.directory}});
    this.worker=worker;let done=false;
    worker.on('message',message=>{
      if(message.type==='progress'){
        this.statusValue.completed=message.completed;this.statusValue.total=message.total;this.statusValue.phase=message.phase;
      }else if(message.type==='done'){
        done=true;
        try{
          this.reload();
          this.statusValue.lastError=message.failed?'Некоторые источники недоступны. Сохранённые данные показаны; подробности в диагностике.':message.discoveryError?'Не удалось проверить WSL. Сохранённые источники остаются в статистике.':null;
          this.statusValue.phase='Данные обновлены';
          if(this.remote.enabled&&(this.forceExchange||this.lastImport-this.lastExchange>=59500)){
            this.lastExchange=this.lastImport;
            void this.remote.sync(this.analytics,this.forceExchange||!this.background,!message.failed&&!message.discoveryError);
          }
          this.forceExchange=false;
        }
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
    const showDiscountsOnOverview=settings.showDiscountsOnOverview??this.settings.showDiscountsOnOverview??false;
    settings={...settings,showDiscountsOnOverview};
    const current={...this.settings,showDiscountsOnOverview};
    if(isDeepStrictEqual(current,settings)){
      saveSettings(settings,this.directory);
      this.settings=settings;
      return;
    }
    const discountsOnly=isDeepStrictEqual({...current,discounts:settings.discounts},settings);
    if(this.worker&&!discountsOnly)throw new HttpError(409,'Дождитесь завершения импорта перед изменением настроек.');
    // Prepare the complete new snapshot before saving/publishing its label.
    // A damaged destination index must never relabel old data as another source.
    const next=this.readState(settings);
    saveSettings(settings,this.directory);this.settings=settings;this.pager.clear();this.publish(next);
    if(!discountsOnly)this.sync();
  }
  rebuild(){
    if(this.worker)throw new HttpError(409,'Дождитесь завершения текущего импорта.');
    clearSources(this.directory,this.settings);
    this.pager.clear();this.reload();return this.sync();
  }
  async refreshPrices(){
    try{return {changed:await this.priceCatalog.refresh(this.applyPrices)};}
    catch{throw new HttpError(503,'Не удалось обновить тарифы из LiteLLM. Повторите попытку.');}
  }
  overview(period:Period,filter:Filters,discounts=false){
    const key=hash({period,filter,discounts,remote:this.remote.version}),old=this.overviewCache.get(key),now=Date.now();
    if(old&&now-old.at<10000&&(!old.value.weeklyResetAt||now<old.value.weeklyResetAt))return old.value;
    const value=this.view.overview(period,filter,now,discounts);
    if(this.overviewCache.size>64)this.overviewCache.clear();
    this.overviewCache.set(key,{at:now,value});return value;
  }
  history(filter:Filters,cursor?:string){return this.pager.page(filter,()=>this.view.history(filter),this.statusValue.report?.revision||0,cursor);}
  async close(){
    this.priceCatalog.close();
    if(this.timer)clearInterval(this.timer);
    const worker=this.worker;this.worker=null;if(worker)await worker.terminate();
    await this.remote.close();
  }
}
