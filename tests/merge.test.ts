import { describe,it,expect } from 'vitest';
import { mergeSources,type MergeSource } from '../src/server/merge.js';
import { blankThread } from '../src/server/source.js';
import { Analytics } from '../src/server/analytics.js';
import type { Thread,Tokens,Turn,UsageEvent } from '../src/shared/types.js';

const tokens=(n=100):Tokens=>({input:n,cached:0,write:0,output:0,reasoning:0,total:n});
const thread=(patch:Partial<Thread>={}):Thread=>({...blankThread('root'),account:'a',originator:'Codex Desktop',source:'vscode',available:true,...patch});
const event=(id:string,patch:Partial<UsageEvent>={}):UsageEvent=>({...tokens(),id:`a:response:${id}`,threadId:'root',turnId:'turn',at:1000,model:'gpt-6.1-sol',provider:'openai',quality:'record',...patch});
const legacy=(id:string,n=100,patch:Partial<UsageEvent>={}):UsageEvent=>event(id,{...tokens(n),id:`a:legacy:turn:${id}`,quality:'legacy',...patch});
const turn=(patch:Partial<Turn>={}):Turn=>({id:'turn',threadId:'root',start:0,end:10000,duration:10000,status:'completed',...patch});
const source=(label:string,events:UsageEvent[],patch:Partial<MergeSource>={}):MergeSource=>({label,threads:[thread()],events,turns:[],...patch});
const total=(events:UsageEvent[])=>events.reduce((n,e)=>n+(e.total??0),0);

describe('cross-source response identities',()=>{
  it('counts a mirrored response once and joins local fallback to one known account through its owner',()=>{
    const result=mergeSources([source('Windows',[event('r')]),source('WSL',[event('r',{id:'local:response:r'})],{threads:[thread({account:'local'})]})]);
    expect(result.events).toHaveLength(1);expect(total(result.events)).toBe(100);expect(result.events[0].id).toBe('a:response:r');
    expect(result.threads[0].origins).toEqual(['Windows','WSL']);expect(result.duplicates).toMatchObject({threads:1,events:1,modern:1,unverified:0});
  });
  it('does not equate different known accounts, including events that retain a local ID spelling',()=>{
    const result=mergeSources([source('Windows',[event('r',{id:'local:response:r'})]),
      source('WSL',[event('r',{id:'local:response:r'})],{threads:[thread({account:'b'})]})]);
    expect(result.events).toHaveLength(2);expect(new Set(result.events.map(e=>e.id)).size).toBe(2);
    expect(result.issues.map(i=>i.code)).toContain('cross_source_account_conflict');
    expect(result.threads[0].usageIncomplete).toBe(true);
  });
  it('does not globally equate unknown accounts for unrelated response owners',()=>{
    const result=mergeSources([source('A',[event('r',{id:'local:response:r'})],{threads:[thread({account:'local'})]}),
      source('B',[event('r',{id:'local:response:r',threadId:'other'})],{threads:[thread({id:'other',account:'local'})]})]);
    expect(result.events).toHaveLength(2);expect(new Set(result.events.map(e=>e.id)).size).toBe(2);
  });
  it('keeps provider namespaces distinct and internal IDs unique',()=>{
    const result=mergeSources([source('A',[event('same')]),source('B',[event('same',{provider:'other'})])]);
    expect(result.events).toHaveLength(2);expect(new Set(result.events.map(e=>e.id)).size).toBe(2);expect(result.duplicates.events).toBe(0);
  });
  it('does not discard distinct responses with identical usage and timestamps',()=>{
    const result=mergeSources([source('A',[event('first')]),source('B',[event('second')])]);
    expect(result.events).toHaveLength(2);expect(total(result.events)).toBe(200);
  });
  it('enriches unknown categories and flags contradictory values while retaining a single response',()=>{
    const complete=mergeSources([source('A',[event('r',{cached:null,model:null})]),source('B',[event('r')])]);
    expect(complete.events[0]).toMatchObject({cached:0,model:'gpt-6.1-sol'});expect(complete.issues).toHaveLength(0);
    const conflict=mergeSources([source('A',[event('r')]),source('B',[event('r',{...tokens(200)})])]);
    expect(conflict.events).toHaveLength(1);expect(conflict.issues.map(i=>i.code)).toContain('cross_source_usage_conflict');
  });
  it('uses the response tier over the selected tier when deduplicating copies',()=>{
    const result=mergeSources([source('Windows',[event('r',{speed:'fast'})]),
      source('WSL',[event('r',{speed:'standard',speedFromResponse:true})])]);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({speed:'standard',speedFromResponse:true});
    expect(result.issues).toHaveLength(0);
  });
  it('uses original response ownership across an explicitly known fork',()=>{
    const fork=thread({id:'fork',forkedFrom:'root'});
    const result=mergeSources([source('A',[event('inherited')]),source('B',[event('inherited',{threadId:'fork'})],{threads:[fork]})]);
    expect(result.events).toHaveLength(1);expect(result.events[0].threadId).toBe('root');
    const local=mergeSources([source('A',[event('r',{id:'local:response:r'})],{threads:[thread({account:'local'})]}),
      source('B',[event('r',{id:'local:response:r',threadId:'fork'})],{threads:[{...fork,account:'local'}]})]);
    expect(local.events).toHaveLength(1);expect(local.events[0].threadId).toBe('root');
  });
  it('deduplicates fallback records by stable owner/ordinal identity, without treating equal tokens as an identity',()=>{
    const a=event('x',{id:'a:record:root:42'}),b=event('x',{id:'local:record:root:42'});
    const result=mergeSources([source('A',[a]),source('B',[b,event('x',{id:'local:record:root:43'})],{threads:[thread({account:'local'})]})]);
    expect(result.events).toHaveLength(2);expect(total(result.events)).toBe(200);
  });
  it('does not use a reused byte-offset fallback ID as proof of the same response',()=>{
    const result=mergeSources([source('A',[event('x',{id:'a:record:root:42',at:1000})]),source('B',[event('x',{id:'a:record:root:42',at:2000})])]);
    expect(result.events).toHaveLength(2);expect(new Set(result.events.map(e=>e.id)).size).toBe(2);
  });
});

describe('legacy copies and mixed-format coverage',()=>{
  it('does not turn checkpoints 120+120 versus a single cumulative 240 into 360',()=>{
    const a=[legacy('checkpoint120',120,{at:1000}),legacy('checkpoint240',120,{at:2000})],b=[legacy('checkpoint240',240,{at:2000})];
    const result=mergeSources([source('A',a),source('B',b)]);
    expect(total(result.events)).toBe(240);expect(result.events).toHaveLength(2);expect(result.duplicates).toMatchObject({events:1,overlap:1,unverified:0});
    expect(result.issues).toHaveLength(0);
  });
  it('prefers modern records for a completed equivalent full legacy turn',()=>{
    const result=mergeSources([source('A',[legacy('end',240,{at:3000})],{turns:[turn()]}),
      source('B',[event('r1',{...tokens(120),at:1000}),event('r2',{...tokens(120),at:2000})],{turns:[turn()]})]);
    expect(total(result.events)).toBe(240);expect(result.events.map(e=>e.quality)).toEqual(['record','record']);
    expect(result.duplicates).toMatchObject({overlap:1,unverified:0});
  });
  it('does not claim equal scalar totals alone prove a complete legacy range',()=>{
    const result=mergeSources([source('A',[legacy('different-start',120,{at:1000})]),source('B',[legacy('different-end',120,{at:2000})])]);
    expect(total(result.events)).toBe(120);expect(result.duplicates.unverified).toBe(1);expect(result.duplicates.overlap).toBe(0);
    expect(result.issues.map(i=>i.code)).toContain('cross_source_overlap_unverified');
    expect(result.threads[0].usageIncomplete).toBe(true);
  });
  it('keeps a legitimate legacy prefix when its modern companion is mirrored elsewhere',()=>{
    const result=mergeSources([source('A',[legacy('prefix',120,{at:500}),event('new',{...tokens(120),at:1000})]),source('B',[event('new',{...tokens(120),at:1000})])]);
    expect(total(result.events)).toBe(240);expect(result.events).toHaveLength(2);expect(result.issues).toHaveLength(0);
  });
  it('retains a same-source residual even if it has the same time and categories as a mirrored modern record',()=>{
    const result=mergeSources([source('A',[event('r'),legacy('residual')]),source('B',[event('r')])]);
    expect(total(result.events)).toBe(200);expect(result.events).toHaveLength(2);expect(result.issues).toHaveLength(0);
  });
  it('proves a unique partial modern overlap only with all categories, exact time and shared owner/turn',()=>{
    const result=mergeSources([source('A',[event('old',{at:1000})]),source('B',[legacy('old',100,{at:1000}),event('new',{at:2000})])]);
    expect(total(result.events)).toBe(200);expect(result.events.every(e=>e.quality==='record')).toBe(true);expect(result.duplicates.overlap).toBe(1);
  });
  it('does not suppress unknown categories as a proved partial duplicate',()=>{
    const result=mergeSources([source('A',[event('r')]),source('B',[legacy('maybe',100,{cached:null})])]);
    expect(result.duplicates.overlap).toBe(0);expect(result.duplicates.unverified).toBe(1);
    expect(result.issues.map(i=>i.code)).toContain('cross_source_overlap_unverified');
  });
  it('does not guess which of two identical simultaneous responses explains a legacy delta',()=>{
    const result=mergeSources([source('A',[event('first'),event('second')]),source('B',[legacy('maybe')])]);
    expect(result.events).toHaveLength(2);expect(result.duplicates.overlap).toBe(0);expect(result.duplicates.unverified).toBe(1);
  });
  it('does not sum ambiguous legacy fragments but retains every distinct modern response',()=>{
    const result=mergeSources([source('A',[event('first',{at:2000}),legacy('A',150,{at:3000})]),
      source('B',[event('second',{at:4000}),legacy('B',120,{at:5000})])]);
    expect(result.events.filter(e=>e.quality==='record')).toHaveLength(2);expect(total(result.events)).toBe(350);
    expect(result.duplicates.unverified).toBe(1);expect(result.issues.map(i=>i.code)).toContain('cross_source_overlap_unverified');
  });
  it('does not combine unrelated owners or different turns just because legacy amounts match',()=>{
    const result=mergeSources([source('A',[legacy('x')]),source('B',[legacy('x',100,{threadId:'other'})],{threads:[thread({id:'other'})]}),
      source('C',[legacy('x',100,{turnId:'other-turn',id:'a:legacy:other-turn:x'})])]);
    expect(result.events).toHaveLength(3);expect(total(result.events)).toBe(300);
  });
  it('deduplicates inherited legacy checkpoints across known forks even without timing records',()=>{
    const result=mergeSources([source('A',[legacy('same')]),source('B',[legacy('same',100,{threadId:'fork'})],{threads:[thread({id:'fork',forkedFrom:'root'})]})]);
    expect(result.events).toHaveLength(1);expect(result.events[0].threadId).toBe('root');expect(total(result.events)).toBe(100);
  });
});

describe('thread metadata and timing',()=>{
  it('keeps GUI provenance and gauges, includes original source labels, and combines measured turns once',()=>{
    const result=mergeSources([source('Windows',[event('r')],{threads:[thread({title:'Название GUI',dbTokens:100,available:false})],turns:[turn({end:null,duration:null,status:'inProgress'})]}),
      source('WSL',[event('r')],{threads:[thread({title:'Сырой запрос',dbTokens:100,originator:'codex-tui',source:'cli',lastMessageAt:2000})],turns:[turn()]})]);
    expect(result.threads).toHaveLength(1);expect(result.threads[0]).toMatchObject({title:'Название GUI',dbTokens:100,available:true,lastMessageAt:2000,source:'vscode'});
    expect(result.turns).toEqual([turn()]);expect(result.duplicates.turns).toBe(1);
    const analytics=new Analytics(result.threads,result.events,result.turns,{sourcePath:'test',timezone:'Europe/Moscow',aliases:{}});
    expect(analytics.row('root').duration).toBe(10000);expect(analytics.row('root').totals.calls).toBe(1);
  });
  it('does not merge turn IDs from unrelated owners or add child elapsed time into the root',()=>{
    const child=thread({id:'child',parentId:'root',kind:'subagent'});
    const result=mergeSources([source('A',[event('root')],{turns:[turn()]}),source('B',[event('child',{threadId:'child'})],{threads:[child],turns:[turn({threadId:'child'})]})]);
    expect(result.turns).toHaveLength(2);
    const analytics=new Analytics(result.threads,result.events,result.turns,{sourcePath:'test',timezone:'Europe/Moscow',aliases:{}});
    expect(analytics.row('root').duration).toBe(10000);expect(analytics.row('root').totals.calls).toBe(2);
  });
  it('flags conflicting timing instead of adding two durations for a mirrored turn',()=>{
    const result=mergeSources([source('A',[],{turns:[turn()]}),source('B',[],{turns:[turn({duration:11000})]})]);
    expect(result.turns).toHaveLength(1);expect(result.turns[0].duration).toBe(10000);expect(result.issues.map(i=>i.code)).toContain('cross_source_turn_conflict');
  });
  it('leaves input snapshots unchanged across repeated merges',()=>{
    const sources=[source('A',[event('r')]),source('B',[event('r')])],before=structuredClone(sources);
    expect(mergeSources(sources)).toEqual(mergeSources(sources));expect(sources).toEqual(before);
  });
});
