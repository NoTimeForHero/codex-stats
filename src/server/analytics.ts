import { Decimal } from 'decimal.js';
import { DateTime } from 'luxon';
import type { Breakdown,Cost,HistoryRow,ModelModes,Overview,Period,Price,PriceSnapshot,SeriesPoint,Settings,Thread,ThreadDetail,Totals,Turn,UsageEvent } from '../shared/types.js';
import { tokenFields } from '../shared/types.js';
import { activeDiscounts } from '../shared/discounts.js';
import { WEEKLY_LIMIT_MINUTES } from './parser.js';
import { bundledPrices } from './pricing.js';
import { sessionClient } from './source.js';

// Keep the smallest published per-token rate even when summing near the safe
// integer token limit. Do not change decimal.js global configuration.
const Money=Decimal.clone({precision:40});
export const emptyCost = ():Cost=>({low:'0',high:'0',priced:0,unpriced:0,ranged:0,unpricedCalls:0});
export const emptyTotals = ():Totals=>({input:0,output:0,cached:0,write:0,reasoning:0,total:0,uncached:0,cost:emptyCost(),calls:0,chats:0,incomplete:0,models:[]});
const resolvedModel=(e:UsageEvent,aliases:Record<string,string>)=>e.model && (Object.hasOwn(aliases,e.model)?aliases[e.model]:e.model);
const knownToken=(n:number|null):n is number=>n!==null&&Number.isSafeInteger(n)&&n>=0;
const indexPrices=(snapshot:PriceSnapshot)=>new Map(snapshot.models.map(rate=>[rate.id,rate]));
const bundledRates=indexPrices(bundledPrices);
function eventRate(e:UsageEvent,aliases:Record<string,string>,rates:ReadonlyMap<string,Price>) {
  const model=resolvedModel(e,aliases);
  return e.provider==='openai'&&model ? rates.get(model) : undefined;
}

export function priceEvent(e:UsageEvent,aliases:Record<string,string>={},forceLong=false):Cost {
  return calculateCost(e,eventRate(e,aliases,bundledRates),forceLong);
}
function calculateCost(e:UsageEvent,rate:Price|undefined,forceLong:boolean):Cost {
  const result=emptyCost();
  const speed=e.speed??'standard';
  const tier=speed==='standard'?rate:speed==='other'?undefined:rate?.accelerated?.[speed];
  const longSession=speed==='standard'&&forceLong&&rate?.longContextScope==='session';
  const long=!!tier && tier.threshold!==null && (longSession || (e.input??0)>tier.threshold);
  const rates=long?(tier?.longRates??(speed==='standard'?tier:undefined)):tier;
  const write=e.write ?? (rates?.write30===null ? 0 : null);
  if (!rates || !knownToken(e.input) || !knownToken(e.output) || !knownToken(e.cached) || !knownToken(write) ||
      e.cached+write>e.input || (e.cached>0 && rates.cached===null) || (write>0 && rates.write30===null)) {
    result.unpriced=e.total??0;result.unpricedCalls=1;return result;
  }
  const useBundledMultipliers=long && speed==='standard' && !tier?.longRates;
  const inputMultiplier=useBundledMultipliers?2:1,outputMultiplier=useBundledMultipliers?1.5:1;
  const base=new Money(e.input-e.cached-write).mul(rates.input).add(new Money(e.cached).mul(rates.cached??0)).mul(inputMultiplier).add(new Money(e.output).mul(rates.output).mul(outputMultiplier));
  result.low=base.add(new Money(write).mul(rates.write30??0).mul(inputMultiplier)).div(1e6).toString();
  result.high=base.add(new Money(write).mul(rates.write12??0).mul(inputMultiplier)).div(1e6).toString();
  result.priced=e.total??e.input+e.output;result.ranged=write>0 && rates.write30!==rates.write12 ? result.priced : 0;
  return result;
}
function mergeCosts(a:Cost,b:Cost):Cost {
  return {
    low:new Money(a.low).add(b.low).toString(),high:new Money(a.high).add(b.high).toString(),
    priced:a.priced+b.priced,unpriced:a.unpriced+b.unpriced,ranged:a.ranged+b.ranged,unpricedCalls:a.unpricedCalls+b.unpricedCalls,
  };
}
export function mergeTotals(a:Totals,b:Totals):Totals {
  const t={...a};
  for (const k of tokenFields) t[k]=a[k]===null||b[k]===null?null:a[k]!+b[k]!;
  t.uncached=a.uncached===null||b.uncached===null?null:a.uncached+b.uncached;
  t.cost=mergeCosts(a.cost,b.cost);
  if(a.discountedCost||b.discountedCost)t.discountedCost=mergeCosts(a.discountedCost??a.cost,b.discountedCost??b.cost);
  t.calls+=b.calls;t.chats+=b.chats;t.incomplete+=b.incomplete;t.models=[...new Set([...a.models,...b.models])];return t;
}
export function periodBounds(period:Period,timezone:string,now=Date.now(),first=now,weeklyStart=now) {
  const end=DateTime.fromMillis(now,{zone:timezone}),today=end.startOf('day');
  const start=period==='week'?DateTime.fromMillis(weeklyStart,{zone:timezone}):
    period==='all'?DateTime.fromMillis(Math.min(first,now),{zone:timezone}):period==='today'?today:today.minus({days:Number(period)-1});
  return {start:start.toMillis(),end:now,days:Math.max(1,Math.round(today.diff(start.startOf('day'),'days').days)+1)};
}
export function turnDuration(turns:Turn[],now=Date.now()) {
  const intervals:[number,number][]=[],precise:number[]=[];let unknown=0,active=false;
  // Source schemas can provide the same turn more than once. Prefer a completed,
  // measured record, and never add duplicate duration-only records twice.
  const unique=new Map<string,Turn>();
  const quality=(t:Turn)=>(t.status==='inProgress'?0:4)+(t.duration!==null?2:0)+(t.start!==null&&t.end!==null?1:0);
  for(const t of turns){const key=JSON.stringify([t.threadId,t.id]),previous=unique.get(key);if(!previous||quality(t)>quality(previous))unique.set(key,t);}
  for(const t of unique.values()){
    if(t.status==='inProgress'){active=true;if(t.start!==null)intervals.push([t.start,Math.max(t.start,now)]);else unknown++;}
    else if(t.start!==null&&(t.duration!==null||t.end!==null)) intervals.push([t.start,t.start+Math.max(0,t.duration??t.end!-t.start)]);
    else if(t.duration!==null) precise.push(Math.max(0,t.duration));
    else unknown++;
  }
  intervals.sort((a,b)=>a[0]-b[0]);let sum=precise.reduce((a,b)=>a+b,0),start:number|null=null,end=0;
  for(const [a,b] of intervals){if(start===null){start=a;end=b;}else if(a<=end)end=Math.max(end,b);else{sum+=end-start;start=a;end=b;}}
  if(start!==null)sum+=end-start;
  return {duration:intervals.length||precise.length?sum:null,unknownDuration:unknown,active};
}

export interface Filters { project?:string; model?:string; scope?:'user'|'service'|'all'; archived?:'all'|'yes'|'no'; search?:string; from?:number; to?:number; activityDay?:string }
interface PreparedEvent { totals:Totals; low:Decimal; high:Decimal; root:string; divisor?:number }
class Aggregate {
  private totals=emptyTotals();private low=new Money(0);private high=new Money(0);
  private models=new Set<string>();private chats=new Set<string>();
  add(e:PreparedEvent){
    const a=this.totals,b=e.totals;
    for(const k of tokenFields)a[k]=a[k]===null||b[k]===null?null:a[k]!+b[k]!;
    a.uncached=a.uncached===null||b.uncached===null?null:a.uncached+b.uncached;
    a.calls+=b.calls;a.incomplete+=b.incomplete;
    a.cost.priced+=b.cost.priced;a.cost.unpriced+=b.cost.unpriced;a.cost.ranged+=b.cost.ranged;a.cost.unpricedCalls+=b.cost.unpricedCalls;
    this.low=this.low.add(e.low);this.high=this.high.add(e.high);
    this.chats.add(e.root);for(const model of b.models)this.models.add(model);
  }
  finish():Totals{return {...this.totals,cost:{...this.totals.cost,low:this.low.toString(),high:this.high.toString()},models:[...this.models],chats:this.chats.size};}
}
class DiscountAggregate extends Aggregate {
  constructor(private readonly mode: 'both' | 'discounted') { super(); }

  // Pool requests with the same divisor before dividing to avoid summing rounded thirds.
  private eligible?: Map<number, { low: Decimal; high: Decimal }>;

  add(event: PreparedEvent) {
    super.add(event);
    const { divisor } = event;
    if (!divisor || event.high.isZero()) return;
    this.eligible ??= new Map();
    const previous = this.eligible.get(divisor);
    this.eligible.set(divisor, {
      low: event.low.add(previous?.low ?? 0),
      high: event.high.add(previous?.high ?? 0),
    });
  }

  finish(): Totals {
    const totals = super.finish();
    if (!this.eligible) return totals;
    let low = new Money(totals.cost.low), high = new Money(totals.cost.high);
    for (const [divisor, amount] of this.eligible) {
      low = low.minus(amount.low).plus(amount.low.div(divisor));
      high = high.minus(amount.high).plus(amount.high.div(divisor));
    }
    const discounted = { ...totals.cost, low: low.toString(), high: high.toString() };
    if (this.mode === 'both') totals.discountedCost = discounted;
    else totals.cost = discounted;
    return totals;
  }
}
const modelName=(e:UsageEvent)=>e.model||'Неизвестная модель';
const lastMessage=(t:Thread)=>t.lastMessageAt??t.catalogAt;
function requestModes(events:UsageEvent[]):ModelModes {
  const modes:ModelModes=Object.create(null);
  for(const event of events){
    if(event.quality!=='record'||!event.model)continue;
    const counts=modes[event.model]??={standard:0,fast:0,ultrafast:0,other:0};
    counts[event.speed??'standard']++;
  }
  return modes;
}

/** One immutable revision of the index, settings and prices. */
export class Analytics {
  threads:Map<string,Thread>;events:UsageEvent[];turns:Turn[];
  private eventMap=new Map<string,UsageEvent[]>();private turnMap=new Map<string,Turn[]>();
  private familyMap=new Map<string,UsageEvent[]>();private members=new Map<string,Thread[]>();
  private rootMap=new Map<string,string>();private clientMap=new Map<string,ReturnType<typeof sessionClient>>();
  private summaries=new Map<string,{totals:Totals;modelModes:ModelModes}>();
  private prepared=new WeakMap<UsageEvent,PreparedEvent>();private longSessions=new Set<string>();
  private readonly rates:ReadonlyMap<string,Price>;
  private readonly discounts:ReadonlyMap<string,number>;
  constructor(threads:Thread[],events:UsageEvent[],turns:Turn[],public settings:Settings,readonly prices:PriceSnapshot=bundledPrices,readonly weeklyResetAt:number|null=null){
    this.rates=prices===bundledPrices ? bundledRates : indexPrices(prices);
    this.discounts=activeDiscounts(settings.discounts);
    this.threads=new Map(threads.map(t=>[t.id,t]));this.events=[...events].sort((a,b)=>a.at-b.at);this.turns=turns;
    for(const t of threads){
      const root=this.root(t.id),list=this.members.get(root)||[];
      if(this.allowed(t.id,'all')){list.push(t);this.members.set(root,list);}
    }
    for(const e of this.events){
      const list=this.eventMap.get(e.threadId)||[];list.push(e);this.eventMap.set(e.threadId,list);
      const rate=eventRate(e,settings.aliases,this.rates);
      if(rate?.longContextScope==='session'&&rate.threshold!==null&&(e.input??0)>rate.threshold)this.longSessions.add(e.threadId);
      if(this.allowed(e.threadId,'all')){const root=this.root(e.threadId),family=this.familyMap.get(root)||[];family.push(e);this.familyMap.set(root,family);}
    }
    for(const t of turns){const list=this.turnMap.get(t.threadId)||[];list.push(t);this.turnMap.set(t.threadId,list);}
    // Decimal parsing/pricing is once per index revision rather than every chart,
    // breakdown, history row and polling request.
    for(const e of events)this.prepare(e);
  }
  root(id:string):string {
    if(this.rootMap.has(id))return this.rootMap.get(id)!;
    const visited=new Set<string>();let current=id;
    while(true){
      if(this.rootMap.has(current)){current=this.rootMap.get(current)!;break;}
      if(visited.has(current)){current=[...visited].sort()[0];break;}
      visited.add(current);const t=this.threads.get(current);if(!t?.parentId||t.kind==='service'||!this.threads.has(t.parentId))break;current=t.parentId;
    }
    for(const member of visited)this.rootMap.set(member,current);return current;
  }
  allowed(id:string,scope:Filters['scope']='user') {
    const t=this.threads.get(id);if(!t)return false;
    let client=this.clientMap.get(id);
    if(client===undefined){client=sessionClient(t,this.threads);this.clientMap.set(id,client);}
    if(client==='unknown'||(client==='cli'&&this.settings.includeCli===false))return false;
    const root=this.threads.get(this.root(id))!;
    return scope==='all'||(scope==='service'?root.kind==='service':root.kind!=='service');
  }
  private prepare(e:UsageEvent):PreparedEvent {
    const previous=this.prepared.get(e);if(previous)return previous;
    const rate=eventRate(e,this.settings.aliases,this.rates);
    const cost=calculateCost(e,rate,this.longSessions.has(e.threadId));
    const sourceIncomplete=!!this.threads.get(e.threadId)?.usageIncomplete;
    if(sourceIncomplete)cost.unpricedCalls=Math.max(1,cost.unpricedCalls);
    const uncached=e.input===null||e.cached===null||e.write===null||e.cached+e.write>e.input?null:e.input-e.cached-e.write;
    const totals:Totals={...e,cost,calls:1,chats:0,incomplete:sourceIncomplete||tokenFields.some(k=>e[k]===null)||uncached===null?1:0,uncached,models:[modelName(e)]};
    const divisor=e.model ? this.discounts.get(e.model) : undefined;
    const prepared={totals,low:new Money(cost.low),high:new Money(cost.high),root:this.root(e.threadId),divisor};
    this.prepared.set(e,prepared);return prepared;
  }
  summarize(events:UsageEvent[]):Totals {
    const total=new DiscountAggregate('both');for(const e of events)total.add(this.prepare(e));return total.finish();
  }
  grouped(events:UsageEvent[],group:(e:UsageEvent)=>[string,string]):Breakdown[] {
    const map=new Map<string,{name:string;total:DiscountAggregate}>();
    for(const e of events){const[id,name]=group(e);const entry=map.get(id)||{name,total:new DiscountAggregate('both')};entry.total.add(this.prepare(e));map.set(id,entry);}
    return [...map].map(([id,v])=>({id,name:v.name,totals:v.total.finish()})).sort((a,b)=>new Decimal(b.totals.cost.low).cmp(a.totals.cost.low)||(b.totals.total??0)-(a.totals.total??0));
  }
  private matchEvent(e:UsageEvent,f:Filters) {
    const root=this.threads.get(this.root(e.threadId));
    return this.allowed(e.threadId,f.scope)&&(!f.model||e.model===f.model)&&(!f.project||root?.projectId===f.project)&&
      (f.archived!=='yes'||!!root?.archived)&&(f.archived!=='no'||!root?.archived);
  }
  overview(period:Period,f:Filters={},now=Date.now(),discounts=false):Overview {
    const newTotal = () => discounts && this.discounts.size ? new DiscountAggregate('discounted') : new Aggregate();
    const resetsAt=this.weeklyResetAt;
    const weeklyStart=resetsAt===null?now:resetsAt-WEEKLY_LIMIT_MINUTES*60_000;
    const weeklyResetAt=resetsAt!==null&&weeklyStart<=now&&now<resetsAt?resetsAt:null;
    const unavailable=period==='week'&&weeklyResetAt===null;
    const eligible=unavailable?[]:this.events.filter(e=>this.matchEvent(e,f));
    const bounds=periodBounds(period,this.settings.timezone,now,eligible[0]?.at??now,weeklyResetAt===null?now:weeklyStart);
    const events=eligible.filter(e=>e.at>=bounds.start&&e.at<=bounds.end);
    const bucket=period==='today'?'hour':bounds.days>730?'month':bounds.days>120?'week':'day';
    const unit=bucket==='hour'?'hours':bucket==='day'?'days':bucket==='week'?'weeks':'months';
    const date=(ms:number)=>DateTime.fromMillis(ms,{zone:this.settings.timezone});
    // Iterate calendar boundaries once, then walk sorted usage. No per-event
    // timezone conversion is needed, including 23/25-hour DST days.
    const buckets:{start:number;next:number;key:string;label:string;models:Map<string,Aggregate>}[]=[];
    if(!unavailable){
      for(let d=date(bounds.start).startOf(bucket);d.toMillis()<=bounds.end;d=d.plus({[unit]:1})){
        buckets.push({start:d.toMillis(),next:d.plus({[unit]:1}).toMillis(),key:d.toISO()!,label:d.toFormat(bucket==='hour'?'HH:mm':bucket==='month'?'LLL yyyy':'dd LLL',{locale:'ru'}),models:new Map()});
      }
    }
    const total=newTotal(),models=new Map<string,Aggregate>(),projects=new Map<string,{name:string;total:Aggregate}>(),days=new Map<string,Aggregate>();
    let bucketIndex=0,dayEnd=-Infinity,dayKey='';
    for(const e of events){
      const prepared=this.prepare(e),model=modelName(e),root=this.threads.get(prepared.root)!;
      total.add(prepared);
      const modelTotal=models.get(model)||newTotal();modelTotal.add(prepared);models.set(model,modelTotal);
      const project=projects.get(root.projectId)||{name:root.project,total:newTotal()};project.total.add(prepared);projects.set(root.projectId,project);
      while(bucketIndex<buckets.length-1&&e.at>=buckets[bucketIndex].next)bucketIndex++;
      const point=buckets[bucketIndex],pointTotal=point.models.get(model)||newTotal();pointTotal.add(prepared);point.models.set(model,pointTotal);
      if(e.at>=dayEnd){const day=date(e.at).startOf('day');dayEnd=day.plus({days:1}).toMillis();dayKey=day.toISODate()!;}
      const dayTotal=days.get(dayKey)||newTotal();dayTotal.add(prepared);days.set(dayKey,dayTotal);
    }
    const ranked=(rows:Breakdown[])=>rows.sort((a,b)=>new Decimal(b.totals.cost.low).cmp(a.totals.cost.low)||(b.totals.total??0)-(a.totals.total??0));
    const byModel=ranked([...models].map(([id,total])=>({id,name:id,totals:total.finish()})));
    const byProject=ranked([...projects].map(([id,p])=>({id,name:p.name,totals:p.total.finish()})));
    const mostExpensive=ranked([...days].map(([id,total])=>({id,name:id,totals:total.finish()})))[0];
    const series:SeriesPoint[]=buckets.map(b=>({key:b.key,label:b.label,models:Object.fromEntries([...b.models].map(([model,total])=>[model,total.finish()]))}));
    const roots=[...this.threads.values()].filter(t=>this.root(t.id)===t.id&&this.allowed(t.id,f.scope)&&(!f.project||f.project===t.projectId)&&
      (f.archived!=='yes'||t.archived)&&(f.archived!=='no'||!t.archived));
    const missing=roots.flatMap(t=>(this.members.get(t.id)||[]).filter(member=>!this.eventMap.get(member.id)?.length));
    return {...bounds,bucket,totals:total.finish(),series,byModel,byProject,...(period==='week'?{weeklyResetAt}:{}),
      bestDay:mostExpensive?{day:mostExpensive.name,cost:mostExpensive.totals.cost.low}:null,
      coverage:{unmatchedTotals:missing.reduce((n,t)=>n+(t.dbTokens??0),0),missingUsage:new Set(missing.map(t=>this.root(t.id))).size,sourceUnknown:roots.filter(t=>!t.originator).length}};
  }
  familyEvents(id:string) {return this.root(id)===id?(this.familyMap.get(id)||[]):(this.eventMap.get(id)||[]);}
  private missingTotals(thread:Thread):Totals {
    const totals=emptyTotals();for(const k of tokenFields)totals[k]=null;
    totals.total=thread.dbTokens;totals.uncached=null;totals.incomplete=1;totals.cost.unpriced=thread.dbTokens??0;totals.cost.unpricedCalls=1;return totals;
  }
  row(id:string,own=false):HistoryRow {
    const thread=this.threads.get(id)!;const events=own?(this.eventMap.get(id)||[]):this.familyEvents(id);
    const members=own||this.root(id)!==id?[thread]:(this.members.get(id)||[thread]);
    const missing=members.filter(t=>!this.eventMap.get(t.id)?.length);
    const cacheKey=id+(own?':own':'');let summary=this.summaries.get(cacheKey);if(!summary){
      let totals=this.summarize(events);for(const member of missing)totals=mergeTotals(totals,this.missingTotals(member));
      totals.chats=1;
      summary={totals,modelModes:requestModes(events)};
      this.summaries.set(cacheKey,summary);
    }
    const {totals,modelModes}=summary;
    const children=own?0:Math.max(0,members.length-1);
    const warnings:string[]=[];
    if(members.some(t=>!t.available))warnings.push('source_unavailable');if(!thread.originator)warnings.push('origin_unknown');
    if(!events.length)warnings.push('no_usage');else if(missing.length||members.some(t=>t.usageIncomplete))warnings.push('partial_usage');
    if(totals.cost.unpriced||totals.cost.unpricedCalls)warnings.push('unpriced');if(totals.cost.ranged)warnings.push('cache_range');
    if(thread.lastMessageAt===null)warnings.push('catalog_date');
    const origins=[...new Set(members.flatMap(t=>t.origins||[]))];
    return {thread:origins.length?{...thread,origins}:thread,totals,modelModes,...turnDuration(this.turnMap.get(id)||[]),children,warnings};
  }
  history(f:Filters={}):HistoryRow[] {
    const dayBounds=f.activityDay?DateTime.fromISO(f.activityDay,{zone:this.settings.timezone}).startOf('day'):null;
    const dayStart=dayBounds?.toMillis(),dayEnd=dayBounds?.plus({days:1}).toMillis();
    return [...this.threads.values()].filter(t=>this.root(t.id)===t.id&&this.allowed(t.id,f.scope))
      .filter(t=>(!f.project||t.projectId===f.project)&&(!f.search||t.title.toLocaleLowerCase('ru').includes(f.search.toLocaleLowerCase('ru')))&&
        (f.archived!=='yes'||t.archived)&&(f.archived!=='no'||!t.archived)&&
        (f.from===undefined||lastMessage(t)>=f.from)&&(f.to===undefined||lastMessage(t)<=f.to))
      .filter(t=>!f.model||this.familyEvents(t.id).some(e=>e.model===f.model))
      .filter(t=>!f.activityDay||this.familyEvents(t.id).some(e=>e.at>=dayStart!&&e.at<dayEnd!&&(!f.model||e.model===f.model)))
      .sort((a,b)=>lastMessage(b)-lastMessage(a)||a.id.localeCompare(b.id)).map(t=>this.row(t.id));
  }
  detail(id:string):ThreadDetail|null {
    if(!this.threads.has(id)||!this.allowed(id,'all'))return null;
    const events=this.familyEvents(id),turnEvents=new Map<string,UsageEvent[]>();
    for(const e of events)if(e.threadId===id&&e.turnId!==null){const list=turnEvents.get(e.turnId)||[];list.push(e);turnEvents.set(e.turnId,list);}
    return {row:this.row(id),byModel:this.grouped(events,e=>[modelName(e),modelName(e)]),
      agents:(this.members.get(id)||[]).filter(t=>t.id!==id).map(t=>this.row(t.id,true)),
      turns:[...(this.turnMap.get(id)||[])].sort((a,b)=>(b.start??0)-(a.start??0)).map(t=>{
        const usage=turnEvents.get(t.id)||[];
        return {...t,modelModes:requestModes(usage),totals:usage.length?this.summarize(usage):{...this.missingTotals({...this.threads.get(id)!,dbTokens:null}),chats:1}};
      })};
  }
  options(){
    const threads=[...this.threads.values()].filter(t=>this.allowed(t.id,'all'));
    return {projects:[...new Map(threads.map(t=>{const root=this.threads.get(this.root(t.id))!;return[root.projectId,{id:root.projectId,name:root.project}];})).values()].sort((a,b)=>a.name.localeCompare(b.name)),
      models:[...new Set(this.events.filter(e=>this.allowed(e.threadId,'all')).map(e=>e.model).filter((m):m is string=>!!m))].sort()};
  }
}
