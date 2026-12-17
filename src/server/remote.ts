import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { RemoteConfig, RemoteDevice, RemoteStatus } from '../shared/types.js';
import { Analytics } from './analytics.js';
import { mergeSources } from './merge.js';
import { connection, RemoteError, Transport, type Connection } from './remote-http.js';
import { RemoteStore } from './remote-store.js';

function message(err:unknown){
  return err instanceof RemoteError?err.message:'Обмен не завершён. Проверьте доступность сервера и повторите попытку.';
}
export class Remote {
  private config:Connection={enabled:false,host:'',port:8080,name:os.hostname(),fingerprint:'',key:''};
  private id:string=randomUUID();
  private selected='all';
  private store?:RemoteStore;
  private devices:RemoteDevice[]=[];
  private error:string|null=null;
  private lastSync:number|null=null;
  private job?:Promise<void>;
  private queued?:{local:Analytics;pull:boolean;complete:boolean};
  private abort=new AbortController();
  private cached?:{local:Analytics;view:Analytics;version:number};
  private file:string;
  private incomplete=true;
  private changing=false;
  version=0;

  constructor(directory:string){
    this.file=path.join(directory,'sync','device.json');
    if(fs.existsSync(this.file)){
      const saved=JSON.parse(fs.readFileSync(this.file,'utf8'));
      this.config=connection(saved.config,this.config);
      this.id=saved.id;
      this.selected=saved.selected;
      this.open();
    }
  }
  private open(){
    if(!this.enabled)return;
    this.store=new RemoteStore(path.join(path.dirname(this.file),this.config.fingerprint+'.sqlite'));
    this.devices=JSON.parse(this.store.get('devices')||'[]');
    this.lastSync=Number(this.store.get('lastSync'))||null;
    this.incomplete=!this.store.get('lastPull');
    if(this.selected!=='all'&&!this.list().some(d=>d.id===this.selected))this.selected='all';
  }
  private save(config:Connection,selected:string){
    fs.mkdirSync(path.dirname(this.file),{recursive:true});
    fs.writeFileSync(this.file+'.tmp',JSON.stringify({id:this.id,selected,config}),{mode:0o600});
    fs.renameSync(this.file+'.tmp',this.file);
  }
  get enabled(){return this.config.enabled;}
  settings():RemoteConfig {
    const {key,...published}=this.config;
    return {...published,hasKey:!!key};
  }
  private list(){
    return [{id:this.id,name:this.config.name,updated:0,rev:''},...this.devices.filter(d=>d.id!==this.id)];
  }
  status():RemoteStatus {
    return {enabled:this.enabled,id:this.id,selected:this.selected,devices:this.list(),busy:!!this.job,
      error:this.error,lastSync:this.lastSync,pending:this.store?.pending()??0,incomplete:this.incomplete};
  }
  async check(raw:unknown){
    if(!raw||typeof raw!=='object')throw new RemoteError('Проверьте настройки сервера.');
    const config=connection({...raw,enabled:true},this.config);
    try{
      const data=await new Transport(config,AbortSignal.timeout(12000)).call<{version:number}>('health');
      if(data.version!==1)throw new RemoteError('Несовместимая версия сервера.');
    }catch(err){throw new RemoteError(message(err));}
  }
  async configure(raw:unknown){
    const config=connection(raw,this.config);
    if(this.changing)throw new RemoteError('Настройки уже сохраняются.');
    this.changing=true;
    try{
      const selected=config.fingerprint===this.config.fingerprint?this.selected:'all';
      this.save(config,selected);
      await this.close();
      this.config=config;this.selected=selected;
      this.devices=[];this.lastSync=null;this.error=null;this.incomplete=true;
      this.cached=undefined;this.abort=new AbortController();this.version++;
      this.open();
    }finally{this.changing=false;}
  }
  select(id:unknown){
    if(!this.enabled||this.changing||typeof id!=='string'||(id!=='all'&&!this.list().some(d=>d.id===id)))
      throw new RemoteError('Устройство недоступно.');
    this.save(this.config,id);
    this.selected=id;this.cached=undefined;this.version++;
  }
  sync(local:Analytics,pull:boolean,complete:boolean){
    if(!this.store||this.changing||this.abort.signal.aborted)return;
    this.queued={local,pull:pull||!!this.queued?.pull,complete};
    if(this.job)return this.job;
    this.job=this.drain(this.store).finally(()=>{this.job=undefined;});
    return this.job;
  }
  private async drain(store:RemoteStore){
    while(this.queued&&!this.abort.signal.aborted){
      const {local,pull,complete}=this.queued;
      this.queued=undefined;
      try{await this.exchange(store,local,pull,complete);}
      catch(err){this.error=message(err);}
    }
  }
  private async exchange(store:RemoteStore,local:Analytics,pull:boolean,complete:boolean){
    const api=new Transport(this.config,this.abort.signal);
    store.stage(local,complete);
    await store.send(api,this.id,this.config.name);
    if(pull){
      const devices=await api.call<RemoteDevice[]>('devices');
      const peers=devices.filter(d=>d.id!==this.id);
      for(const peer of peers)await store.receive(api,peer);
      const encoded=JSON.stringify(peers);
      if(encoded!==store.get('devices')){
        store.set('devices',encoded);this.devices=peers;this.version++;
        if(this.selected!=='all'&&!this.list().some(d=>d.id===this.selected))this.select('all');
      }
      this.incomplete=peers.some(d=>!d.rev);
      store.set('lastPull',this.incomplete?'':String(Date.now()));
    }
    this.lastSync=Date.now();store.set('lastSync',String(this.lastSync));this.error=null;
  }
  view(local:Analytics):Analytics {
    if(!this.store||this.selected===this.id)return local;
    if(this.cached?.version===this.version&&this.cached.local===local)return this.cached.view;
    const sources=this.list().filter(d=>this.selected==='all'||d.id===this.selected).map(d=>({
      label:d.name,...(d.id===this.id?{threads:[...local.threads.values()],turns:local.turns,events:local.events,
        weeklyResetAt:local.weeklyResetAt}:this.store!.snapshot(d.id)),
    }));
    const first=sources[0];
    const data=this.selected==='all'?mergeSources(sources):first;
    const reset=sources.every(s=>s.weeklyResetAt===first.weeklyResetAt)?first.weeklyResetAt:null;
    const view=new Analytics(data.threads,data.events,data.turns,local.settings,local.prices,reset);
    this.cached={local,version:this.version,view};
    return view;
  }
  async close(){
    this.queued=undefined;
    this.abort.abort();
    await this.job;
    this.store?.close();this.store=undefined;
  }
}
