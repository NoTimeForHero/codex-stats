import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { ImportReport, Settings, SourceReport, Thread, Turn, UsageEvent, WslSource } from '../shared/types.js';
import { collect, type Progress } from './collector.js';
import { openIndex } from './db.js';
import { hash, type WeeklyLimitSnapshot } from './parser.js';
import { discoverWsl, readWslSource, wslPath } from './wsl.js';
import { mergeSources } from './merge.js';

export interface SourceSpec {
  id: string; kind: 'windows' | 'wsl'; label: string; path: string;
  wsl?: WslSource;
}
interface SourceState extends SourceSpec { available: boolean; error: string | null; defaultHome?: boolean; snapshot?: string }
interface SourceData { threads:Thread[];events:UsageEvent[];turns:Turn[];report:ImportReport|null;remoteThreads:{kind:string;id:string}[];weeklyLimit?:WeeklyLimitSnapshot|null }
interface Registry { revision: number; completedAt: number; durationMs: number; sources: SourceState[]; discoveryError: boolean }
const windowsSource=(settings:Settings):SourceSpec=>({id:hash(settings.sourcePath),kind:'windows',label:'Windows',path:settings.sourcePath});
export const wslSource=(source:WslSource):SourceSpec=>({
  id:hash(['wsl',source.distro.toLowerCase(),source.path?path.posix.normalize(source.path):'']),kind:'wsl',
  label:`WSL · ${source.distro}`,path:source.path||'~/.codex',wsl:{...source},
});
export const sourceIndex=(directory:string,source:SourceSpec)=>path.join(directory,'sources',source.id);
function registryPath(directory:string,settings:Settings){return path.join(directory,'registries',hash(settings.sourcePath)+'.json');}
function readRegistry(directory:string,settings:Settings):Registry {
  const file=registryPath(directory,settings);
  if(fs.existsSync(file))return JSON.parse(fs.readFileSync(file,'utf8')) as Registry;
  return {revision:0,completedAt:0,durationMs:0,sources:[],discoveryError:false};
}
function saveRegistry(directory:string,settings:Settings,registry:Registry){
  const file=registryPath(directory,settings);fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file+'.tmp',JSON.stringify(registry),{mode:0o600});fs.renameSync(file+'.tmp',file);
}
export function configuredSources(directory:string,settings:Settings):SourceState[]{
  const registry=readRegistry(directory,settings);
  const restore=(spec:SourceSpec):SourceState=>{
    const previous=registry.sources.find(s=>s.id===spec.id || (spec.wsl&&s.wsl&&s.wsl.distro.toLowerCase()===spec.wsl.distro.toLowerCase()&&
      (spec.wsl.path===s.wsl.path || (spec.wsl.path?wslPath(s.wsl.distro,spec.wsl.path)===s.path:s.defaultHome))));
    return {...previous,...spec,id:previous?.id||spec.id,path:previous?.path||spec.path,available:previous?.available??true,error:previous?.error??null};
  };
  const sources=[restore(windowsSource(settings))];
  if(settings.wsl?.enabled!==false){
    if(settings.wsl?.sources.length)sources.push(...settings.wsl.sources.map(s=>restore(wslSource(s))));
    else for(const old of registry.sources.filter(s=>s.kind==='wsl'&&s.defaultHome))sources.push(restore(wslSource({distro:old.wsl!.distro,path:''})));
  }
  return [...new Map(sources.map(s=>[s.id,s])).values()];
}

function liveData(db:ReturnType<typeof openIndex>):SourceData {
  const rows=<T>(table:string,order:string)=>(db.prepare(`SELECT data FROM ${table} ORDER BY ${order}`).all() as {data:string}[]).map(r=>JSON.parse(r.data) as T);
  const meta=(key:string)=>{const row=db.prepare('SELECT value FROM meta WHERE key=?').get(key) as {value:string}|undefined;return row?JSON.parse(row.value):null;};
  return {threads:rows<Thread>('threads','id'),events:rows<UsageEvent>('events','at,id'),turns:rows<Turn>('turns','id'),report:meta('report'),remoteThreads:meta('remote_catalog')||[],weeklyLimit:meta('weekly_limit')};
}
function capture(directory:string,source:SourceState):SourceState {
  const db=openIndex(sourceIndex(directory,source));
  try{return db.transaction(()=>{
    const value=JSON.stringify(liveData(db)),key='snapshot:'+hash(value);
    db.prepare('INSERT OR IGNORE INTO meta VALUES (?,?)').run(key,gzipSync(value,{level:1}).toString('base64'));
    return {...source,snapshot:key};
  })();}finally{db.close();}
}
function storedData(directory:string,source:SourceState):SourceData {
  const db=openIndex(sourceIndex(directory,source));
  try{return db.transaction(()=>{
    if(source.snapshot){
      const row=db.prepare('SELECT value FROM meta WHERE key=?').get(source.snapshot) as {value:string}|undefined;
      if(!row)throw new Error('Опубликованный снимок источника недоступен');
      return JSON.parse(gunzipSync(Buffer.from(row.value,'base64')).toString('utf8')) as SourceData;
    }
    return liveData(db);
  })();}finally{db.close();}
}
function pruneSnapshots(directory:string,sources:SourceState[]){
  const retained=new Map<string,Set<string>>(),folder=path.join(directory,'registries');
  if(!fs.existsSync(folder))return;
  // Other Windows source configurations can reference the same WSL cache.
  for(const name of fs.readdirSync(folder).filter(n=>n.endsWith('.json'))){
    const registry=JSON.parse(fs.readFileSync(path.join(folder,name),'utf8')) as Registry;
    for(const source of registry.sources)if(source.snapshot){const keys=retained.get(source.id)||new Set<string>();keys.add(source.snapshot);retained.set(source.id,keys);}
  }
  for(const source of sources){
    const db=openIndex(sourceIndex(directory,source));
    try{db.transaction(()=>{for(const row of db.prepare("SELECT key FROM meta WHERE key LIKE 'snapshot:%'").all() as {key:string}[])
      if(!retained.get(source.id)?.has(row.key))db.prepare('DELETE FROM meta WHERE key=?').run(row.key);})();}finally{db.close();}
  }
}

/** Each source commits separately; Engine publishes their merged snapshot once
 * the whole pass finishes. Failed sources keep their last committed facts. */
export async function collectSources(settings:Settings,directory:string,onProgress:(p:Progress)=>void=()=>{}){
  const began=Date.now(),registry=readRegistry(directory,settings);
  let sources=configuredSources(directory,settings),discoveryError=false;
  if(settings.wsl?.enabled!==false && !settings.wsl?.sources.length){
    onProgress({completed:0,total:0,phase:'Поиск работающих WSL-дистрибутивов'});
    try{
      for(const distro of await discoverWsl())if(distro.running){
        const spec=wslSource({distro:distro.distro,path:''});
        if(!sources.some(s=>s.kind==='wsl'&&s.defaultHome&&s.wsl?.distro.toLowerCase()===distro.distro.toLowerCase()))sources.push({...spec,defaultHome:true,available:true,error:null});
      }
    }catch{discoveryError=true;}
  }
  // Pin the previous complete view before mutating any source index. A process
  // interruption then leaves the published manifest pointing at intact facts.
  sources=sources.map(s=>s.snapshot?s:capture(directory,s));
  const rememberedBefore=registry.sources.filter(old=>!sources.some(s=>s.id===old.id)&&old.kind==='wsl');
  saveRegistry(directory,settings,{...registry,sources:[...sources,...rememberedBefore]});
  const states:SourceState[]=[];
  for(const source of sources){
    let current={...source};
    try{
      onProgress({completed:0,total:0,phase:`${source.label}: чтение каталога`});
      const prepared=source.wsl?await readWslSource(source.wsl):null;
      if(prepared){
        current.path=prepared.root;
        current.id=hash(['wsl-root',source.wsl!.distro.toLowerCase(),prepared.root]);
        current.defaultHome=prepared.defaultRoot?prepared.root===prepared.defaultRoot:source.wsl!.path==='';
      }
      await collect(current.path,sourceIndex(directory,current),p=>onProgress({...p,phase:`${source.label}: ${p.phase}`}),prepared?.catalog);
      current.available=true;current.error=null;
      current=capture(directory,current);
    }catch(error){
      current={...source};
      current.available=false;
      // WSL adapter errors contain only fixed, user-facing text, never stderr.
      current.error=source.kind==='wsl' && error instanceof Error?error.message:'Источник недоступен. Показаны последние сохранённые данные.';
    }
    states.push(current);
  }
  // Remember previously discovered distros even while WSL is disabled or a
  // manual list is selected, so returning to automatic mode works offline.
  const remembered=registry.sources.filter(old=>!states.some(s=>s.id===old.id)&&old.kind==='wsl');
  saveRegistry(directory,settings,{revision:registry.revision+1,completedAt:Date.now(),durationMs:Date.now()-began,sources:[...states,...remembered],discoveryError});
  try{pruneSnapshots(directory,states);}catch{/* Cleanup cannot invalidate a successfully published manifest. */}
  return {failed:states.filter(s=>!s.available).length,discoveryError};
}

export function readSources(directory:string,settings:Settings){
  const registry=readRegistry(directory,settings),specs=configuredSources(directory,settings);
  const snapshots=specs.map(source=>{const data=storedData(directory,source);return {...data,label:source.label,source,threads:data.threads.map(t=>({...t,available:source.available&&t.available}))};});
  let weeklyLimit:WeeklyLimitSnapshot|null=null;
  for(const snapshot of snapshots){
    if(snapshot.weeklyLimit && (!weeklyLimit || snapshot.weeklyLimit.observedAt > weeklyLimit.observedAt)) weeklyLimit=snapshot.weeklyLimit;
  }
  const merged=mergeSources(snapshots);
  const reports=snapshots.flatMap(s=>s.report?[s.report]:[]);
  let report:ImportReport|null=null;
  if(reports.length || registry.completedAt){
    const sourceReports:SourceReport[]=snapshots.map(s=>({
      id:s.source.id,kind:s.source.kind,label:s.label,path:s.source.path,available:s.source.available,error:s.source.error,
      files:s.report?.files||0,events:s.report?.events||0,threads:s.report?.threads||0,missing:s.report?.missing||0,completedAt:s.report?.completedAt||null,
    }));
    const remote:Record<string,number>={},ids=new Set(merged.threads.map(t=>t.id));
    for(const snapshot of snapshots){
      if(snapshot.remoteThreads.length){
        for(const t of snapshot.remoteThreads)if(!ids.has(t.id))remote[t.kind]=(remote[t.kind]||0)+1;
      }else for(const [kind,n]of Object.entries(snapshot.report?.remote||{}))remote[kind]=(remote[kind]||0)+n;
    }
    const issues=[...reports.flatMap(r=>r.issues),...merged.issues];
    for(const s of specs)if(!s.available)issues.push({code:'source_unavailable',threadId:null,count:1});
    if(registry.discoveryError&&settings.wsl?.enabled!==false)issues.push({code:'wsl_discovery_error',threadId:null,count:1});
    const grouped=new Map<string,typeof issues[number]>();
    for(const i of issues){const key=`${i.code}:${i.threadId}`;const prior=grouped.get(key);grouped.set(key,{...i,count:Math.max(prior?.count||0,i.count)});}
    const sum=(k:'files'|'scanned'|'skipped'|'compressed'|'missing')=>reports.reduce((n,r)=>n+r[k],0);
    report={revision:registry.revision||Math.max(0,...reports.map(r=>r.revision)),completedAt:registry.completedAt||Math.max(...reports.map(r=>r.completedAt)),durationMs:registry.durationMs||reports.reduce((n,r)=>n+r.durationMs,0),sourcePath:settings.sourcePath,
      files:sum('files'),scanned:sum('scanned'),skipped:sum('skipped'),compressed:sum('compressed'),missing:sum('missing'),
      events:merged.events.length,threads:merged.threads.length,remote,issues:[...grouped.values()],
      firstEvent:merged.events.length?merged.events.reduce((n,e)=>Math.min(n,e.at),Infinity):null,lastEvent:merged.events.length?merged.events.reduce((n,e)=>Math.max(n,e.at),-Infinity):null,
      sources:sourceReports,duplicates:merged.duplicates};
  }
  return {...merged,report,weeklyLimit};
}

export function clearSources(directory:string,settings:Settings){
  const selected=configuredSources(directory,settings);
  for(const source of selected){
    const db=openIndex(sourceIndex(directory,source));
    try{db.transaction(()=>{for(const table of ['events','threads','turns','files','occurrences','issues'])db.exec(`DELETE FROM ${table}`);db.exec("DELETE FROM meta WHERE key NOT LIKE 'snapshot:%'");})();}
    finally{db.close();}
  }
  const registry=readRegistry(directory,settings);
  registry.sources=registry.sources.map(s=>selected.some(x=>x.id===s.id)?capture(directory,s):s);
  saveRegistry(directory,settings,registry);
}
