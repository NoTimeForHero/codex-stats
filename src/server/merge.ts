import type { ImportIssue,ImportReport,Thread,Tokens,Turn,UsageEvent } from '../shared/types.js';
import { tokenFields } from '../shared/types.js';
import { hash, speedEvidence } from './parser.js';

/** Source order is metadata priority: pass the Windows GUI catalog first. */
export interface MergeSource {
  label:string;threads:Thread[];events:UsageEvent[];turns:Turn[];report?:ImportReport|null;
}
export interface MergeResult {
  threads:(Thread&{origins:string[];usageIncomplete?:boolean})[];events:UsageEvent[];turns:Turn[];issues:ImportIssue[];
  /** unverified exclusions are deliberately separate from proved duplicates. */
  duplicates:{threads:number;events:number;turns:number;modern:number;legacy:number;overlap:number;unverified:number};
}
type Identity={kind:'response'|'record'|'legacy'|'opaque';account:string|null;rest:string};
type Candidate={event:UsageEvent;source:number;identity:Identity;account:string;key:string};
type Modern={event:UsageEvent;key:string;sources:Set<number>};
const unknown=(s:string|null|undefined)=>!s||s==='local'||s==='unknown';
const identity=(id:string):Identity=>{
  const match=/^([^:]+):(response|record|legacy):(.+)$/.exec(id);
  return match?{kind:match[2] as Identity['kind'],account:unknown(match[1])?null:match[1],rest:match[3]}:{kind:'opaque',account:null,rest:id};
};
const sameTokens=(a:Tokens,b:Tokens)=>tokenFields.every(k=>a[k]!==null&&b[k]!==null&&a[k]===b[k]);
const totals=(events:UsageEvent[]):Tokens=>{
  const total:Tokens={input:0,cached:0,write:0,output:0,reasoning:0,total:0};
  for(const e of events)for(const k of tokenFields)total[k]=total[k]===null||e[k]===null?null:total[k]!+e[k]!;
  return total;
};
const add=<T>(map:Map<string,T[]>,key:string,value:T)=>{const list=map.get(key)||[];list.push(value);map.set(key,list);};

/**
 * Canonicalize persistent per-source snapshots before constructing Analytics.
 * Response IDs identify calls; token counts or similar timestamps alone do not.
 * Legacy counter deltas cannot safely be unioned across different checkpoints.
 */
export function mergeSources(sources:MergeSource[]):MergeResult {
  const issues=new Map<string,ImportIssue>();
  const issue=(code:string,threadId:string|null,count=1)=>{
    const key=JSON.stringify([code,threadId]),previous=issues.get(key);
    issues.set(key,{code,threadId,count:count+(previous?.count||0)});
  };
  const duplicates={threads:0,events:0,turns:0,modern:0,legacy:0,overlap:0,unverified:0};
  const sourceThreads=sources.map(s=>new Map(s.threads.map(t=>[t.id,t]))),threadGroups=new Map<string,{thread:Thread;source:number}[]>();
  sources.forEach((source,index)=>source.threads.forEach(thread=>add(threadGroups,thread.id,{thread,source:index})));
  const threads:(Thread&{origins:string[];usageIncomplete?:boolean})[]=[];
  for(const [id,rows] of threadGroups){
    const base={...rows[0].thread},knownAccounts=new Set(rows.map(r=>r.thread.account).filter(a=>!unknown(a)));
    if(knownAccounts.size>1)issue('cross_source_account_conflict',id);
    for(const {thread:t} of rows.slice(1)){
      if(!base.title||base.title==='Без названия')base.title=t.title;
      for(const key of ['originator','parentId','forkedFrom','model'] as const)if(base[key]===null&&t[key]!==null)base[key]=t[key];
      if(unknown(base.source)&&!unknown(t.source))base.source=t.source;
      if(unknown(base.provider)&&!unknown(t.provider))base.provider=t.provider;
      if(unknown(base.account)&&!unknown(t.account))base.account=t.account;
      if(!base.cwd&&t.cwd)base.cwd=t.cwd;
      if(base.projectId==='unknown'&&t.projectId!=='unknown'){base.projectId=t.projectId;base.project=t.project;}
      if(base.dbTokens===null&&t.dbTokens!==null)base.dbTokens=t.dbTokens; // Gauges are never added.
      if(!base.createdAt||t.createdAt>0&&t.createdAt<base.createdAt)base.createdAt=t.createdAt;
      base.catalogAt=Math.max(base.catalogAt,t.catalogAt);
      if(t.lastMessageAt!==null)base.lastMessageAt=Math.max(base.lastMessageAt??t.lastMessageAt,t.lastMessageAt);
      base.available ||= t.available;
    }
    const desktop=rows.find(r=>r.thread.originator==='Codex Desktop'||r.thread.source==='vscode');
    if(desktop){base.originator=desktop.thread.originator;base.source=desktop.thread.source;}
    if(rows.some(r=>r.thread.kind==='service'))base.kind='service';
    else if(base.parentId)base.kind='subagent';
    threads.push({...base,origins:[...new Set(rows.flatMap(r=>[...((r.thread as Thread&{origins?:string[]}).origins||[]),sources[r.source].label]))]});
    duplicates.threads+=rows.length-1;
  }
  const threadMap=new Map(threads.map(t=>[t.id,t]));
  const isForkOf=(child:string,parent:string)=>{
    const seen=new Set<string>();let current=child;
    while(!seen.has(current)){
      if(current===parent)return true;seen.add(current);
      const ancestor=threadMap.get(current)?.forkedFrom;if(!ancestor)return false;current=ancestor;
    }
    return false;
  };
  const originalOwner=(owners:string[])=>owners.find(owner=>owners.every(other=>isForkOf(other,owner)))||null;

  // A global turn UUID copied into a known fork still belongs to the original
  // chat. Unrelated owners sharing a turn ID are kept separate.
  const turnOwners=new Map<string,string[]>();
  for(const source of sources)for(const turn of source.turns){const list=turnOwners.get(turn.id)||[];if(!list.includes(turn.threadId))list.push(turn.threadId);turnOwners.set(turn.id,list);}
  const legacyOwner=(owner:string,turn:string|null)=>turn?originalOwner([owner,...(turnOwners.get(turn)||[]).filter(other=>isForkOf(owner,other))])||owner:owner;
  const candidates:Candidate[]=[];
  sources.forEach((source,index)=>source.events.forEach(raw=>{
    const id=identity(raw.id),event={...raw};
    if(event.quality==='legacy')event.threadId=legacyOwner(event.threadId,event.turnId);
    const account=id.account||(!unknown(sourceThreads[index].get(raw.threadId)?.account)?sourceThreads[index].get(raw.threadId)!.account:null);
    candidates.push({event,source:index,identity:id,account:account||'',key:''});
  }));
  const responseOwners=new Map<string,Candidate[]>();
  for(const c of candidates)if(c.identity.kind==='response'||c.identity.kind==='legacy')add(responseOwners,JSON.stringify([c.event.provider,c.identity.kind,c.identity.rest]),c);
  for(const rows of responseOwners.values()){
    const accounts=new Set(rows.map(c=>c.account).filter(Boolean));
    if(accounts.size>1){for(const owner of new Set(rows.map(c=>c.event.threadId)))issue('cross_source_account_conflict',owner);continue;}
    const owner=originalOwner([...new Set(rows.map(c=>c.event.threadId))]);
    if(owner)for(const c of rows)c.event.threadId=owner;
  }
  // Unknown is not a shared account. It can join a single known account only
  // through the same explicit logical owner, never through token similarity.
  const ownerAccounts=new Map<string,Set<string>>();
  for(const c of candidates)if(c.account){const key=JSON.stringify([c.event.provider,c.event.threadId]),set=ownerAccounts.get(key)||new Set<string>();set.add(c.account);ownerAccounts.set(key,set);}
  for(const c of candidates){
    if(!c.account){
      const known=ownerAccounts.get(JSON.stringify([c.event.provider,c.event.threadId]));
      c.account=known?.size===1?[...known][0]:known&&known.size>1?`unknown-source:${c.source}`:'unknown';
    }
    c.key=JSON.stringify([c.event.provider,c.account,c.identity.kind,c.identity.rest,
      c.identity.kind==='response'&&!c.account.startsWith('unknown')?null:c.event.threadId]);
    // Fallback IDs can contain a byte offset, which can be reused after a
    // journal rewrite. Unlike response IDs, they also need exact record proof.
    if(c.identity.kind!=='response'&&c.event.quality!=='legacy')c.key+=JSON.stringify([c.event.at,c.event.turnId,c.event.model,...tokenFields.map(k=>c.event[k])]);
  }

  const mergeEvent=(rows:Candidate[]):UsageEvent=>{
    // A richer record can fill unknown fields; contradictions remain visible and
    // never turn into two calls or a fabricated maximum across token categories.
    const ranked=[...rows].sort((a,b)=>tokenFields.filter(k=>b.event[k]!==null).length-tokenFields.filter(k=>a.event[k]!==null).length||a.source-b.source);
    const base={...ranked[0].event};let conflict=false;
    for(const c of ranked.slice(1)){
      const e=c.event;
      for(const k of tokenFields){if(base[k]===null)base[k]=e[k];else if(e[k]!==null&&base[k]!==e[k])conflict=true;}
      if(base.model===null)base.model=e.model;else if(e.model!==null&&base.model!==e.model)conflict=true;
      if(base.turnId===null)base.turnId=e.turnId;else if(e.turnId!==null&&base.turnId!==e.turnId)conflict=true;
      if(speedEvidence(e)>speedEvidence(base)){
        base.speed=e.speed;base.speedFromResponse=e.speedFromResponse;
      }else if(e.speed&&base.speed&&e.speed!==base.speed&&speedEvidence(e)===speedEvidence(base))conflict=true;
      base.at=Math.min(base.at,e.at);
    }
    const owners=[...new Set(rows.map(c=>c.event.threadId))];
    if(owners.length>1){const owner=originalOwner(owners);if(owner)base.threadId=owner;else issue('cross_source_owner_conflict',base.threadId);}
    if(conflict)issue('cross_source_usage_conflict',base.threadId);
    // Prefer the stable known account ID over its local fallback spelling.
    const known=rows.find(c=>c.identity.account!==null);if(known)base.id=known.event.id;
    return base;
  };
  const modernGroups=new Map<string,Candidate[]>(),legacy:Candidate[]=[];
  for(const c of candidates)if(c.event.quality==='legacy')legacy.push(c);else add(modernGroups,c.key,c);
  const modern:Modern[]=[];
  for(const [key,rows] of modernGroups){modern.push({key,event:mergeEvent(rows),sources:new Set(rows.map(c=>c.source))});duplicates.modern+=rows.length-1;}

  const removed=new Set<Candidate>(),proved=new Set<Candidate>();
  const context=(e:UsageEvent,account:string)=>JSON.stringify([e.threadId,e.turnId,e.provider,account]);
  const modernByContext=new Map<string,Modern[]>();
  for(const m of modern){const account=modernGroups.get(m.key)![0].account;add(modernByContext,context(m.event,account),m);}
  const legacyByContext=new Map<string,Candidate[]>();
  for(const c of legacy)add(legacyByContext,context(c.event,c.account),c);
  // Narrow partial overlap proof: one unique response at the exact event instant,
  // with every category equal and the same owner/turn/provider/model. A response
  // already recorded by the legacy source cannot explain its additional delta.
  for(const [key,rows] of legacyByContext){
    const responses=modernByContext.get(key)||[],matches=new Map<Candidate,Modern[]>();
    for(const c of rows){
      if(c.event.turnId===null)continue;
      matches.set(c,responses.filter(m=>!m.sources.has(c.source)&&m.event.at===c.event.at&&m.event.model===c.event.model&&sameTokens(m.event,c.event)));
    }
    for(const [c,list] of matches)if(list.length===1&&[...matches].filter(([other,otherMatches])=>other.source===c.source&&otherMatches.includes(list[0])).length===1){removed.add(c);proved.add(c);}
  }

  type Cohort={source:number;modern:Candidate[];legacy:Candidate[];total:Tokens};
  const sameBoundary=(a:Cohort,b:Cohort)=>{
    const last=(cohort:Cohort)=>[...cohort.legacy].sort((x,y)=>y.event.at-x.event.at)[0];
    const endA=last(a),endB=last(b);
    if(endA&&endB&&endA.key===endB.key&&endA.event.at===endB.event.at)return true;
    const first=a.modern[0]||a.legacy[0];if(!first?.event.turnId)return false;
    const complete=(source:number)=>sources[source].turns.filter(t=>t.id===first.event.turnId&&legacyOwner(t.threadId,t.id)===first.event.threadId&&t.status!=='inProgress'&&t.start!==null&&t.end!==null);
    return complete(a.source).some(x=>complete(b.source).some(y=>x.start===y.start&&x.end===y.end));
  };
  const contexts=new Map<string,Candidate[]>();
  for(const c of candidates)if(!removed.has(c))add(contexts,context(c.event,c.account),c);
  for(const rows of contexts.values()){
    const bySource=new Map<number,Candidate[]>();for(const c of rows){const list=bySource.get(c.source)||[];list.push(c);bySource.set(c.source,list);}
    if(bySource.size<2||!rows.some(c=>c.event.quality==='legacy'))continue;
    const cohorts:Cohort[]=[...bySource].map(([source,events])=>({source,modern:events.filter(c=>c.event.quality!=='legacy'),legacy:events.filter(c=>c.event.quality==='legacy'),total:totals(events.map(c=>c.event))}));
    cohorts.sort((a,b)=>b.modern.length-a.modern.length||tokenFields.filter(k=>b.total[k]!==null).length-tokenFields.filter(k=>a.total[k]!==null).length||
      (b.total.total??0)-(a.total.total??0)||b.legacy.length-a.legacy.length||a.source-b.source);
    const authority=cohorts[0],modernKeys=new Set(authority.modern.map(c=>c.key));
    for(const cohort of cohorts.slice(1)){
      if(!cohort.legacy.length)continue;
      const equivalent=sameTokens(cohort.total,authority.total)&&cohort.modern.every(c=>modernKeys.has(c.key))&&sameBoundary(cohort,authority);
      for(const c of cohort.legacy){removed.add(c);if(equivalent)proved.add(c);}
      if(!equivalent)issue('cross_source_overlap_unverified',cohort.legacy[0].event.threadId,cohort.legacy.length);
    }
  }
  const legacyGroups=new Map<string,Candidate[]>();
  for(const c of legacy)if(!removed.has(c))add(legacyGroups,c.key,c);
  const events=modern.map(m=>m.event),eventScopes=new Map<UsageEvent,string>(modern.map(m=>[m.event,m.key]));
  for(const [key,rows] of legacyGroups){
    const event=mergeEvent(rows);events.push(event);eventScopes.set(event,key);duplicates.legacy+=rows.length-1;
  }
  duplicates.overlap=proved.size;duplicates.legacy+=proved.size;duplicates.unverified=removed.size-proved.size;duplicates.events=duplicates.modern+duplicates.legacy;
  // Identical response IDs from different providers/accounts must remain unique
  // internal event IDs, without falsely merging their actual calls.
  const idGroups=new Map<string,UsageEvent[]>();for(const event of events)add(idGroups,event.id,event);
  for(const rows of idGroups.values())if(rows.length>1)for(const e of rows)e.id+=`:source-scope:${hash(eventScopes.get(e))}`;
  events.sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));

  const turnGroups=new Map<string,Turn[]>();
  for(const source of sources)for(const raw of source.turns){
    const owner=legacyOwner(raw.threadId,raw.id),turn={...raw,threadId:owner};add(turnGroups,JSON.stringify([owner,turn.id]),turn);
  }
  const turns:Turn[]=[];
  for(const rows of turnGroups.values()){
    const complete=(t:Turn)=>(t.status==='inProgress'?0:4)+(t.duration!==null?2:0)+(t.start!==null&&t.end!==null?1:0);
    const ranked=[...rows].sort((a,b)=>complete(b)-complete(a)),base={...ranked[0]};
    for(const t of ranked.slice(1)){if(base.start===null)base.start=t.start;if(base.end===null)base.end=t.end;if(base.duration===null)base.duration=t.duration;}
    if(['start','end','duration'].some(k=>new Set(rows.map(t=>t[k as 'start'|'end'|'duration']).filter(v=>v!==null)).size>1))issue('cross_source_turn_conflict',base.threadId);
    turns.push(base);duplicates.turns+=rows.length-1;
  }
  const incomplete=new Set([...issues.values()].filter(i=>['cross_source_overlap_unverified','cross_source_usage_conflict','cross_source_account_conflict','cross_source_owner_conflict'].includes(i.code)).map(i=>i.threadId));
  for(const thread of threads)if(incomplete.has(thread.id))thread.usageIncomplete=true;
  return {threads,events,turns,issues:[...issues.values()],duplicates};
}
