import { describe,it,expect,vi } from 'vitest';
import * as discountRegistry from '../src/shared/discounts.js';
import { Analytics,periodBounds,priceEvent,turnDuration } from '../src/server/analytics.js';
import { blankThread } from '../src/server/source.js';
import { bundledPrices } from '../src/server/pricing.js';
import type { Settings,Turn,UsageEvent } from '../src/shared/types.js';

const settings:Settings={sourcePath:'test',timezone:'Europe/Moscow',aliases:{}};
const event=(patch:Partial<UsageEvent>={}):UsageEvent=>({id:'r',threadId:'root',turnId:'turn',at:Date.parse('2026-10-21T21:30:00Z'),
  input:1000000,cached:500000,write:0,output:100000,reasoning:20000,total:1100000,model:'gpt-6.1-sol',provider:'openai',quality:'record',...patch});
const thread=(id='root')=>({...blankThread(id),originator:'Codex Desktop',source:'vscode',available:true});
describe('API estimates',()=>{
  it('prices each request by tier and counts only requests of that model within each scope',()=>{
    const sol=bundledPrices.models.find(model=>model.id==='gpt-6.1-sol')!;
    const prices={...bundledPrices,models:[{...sol,accelerated:{
      fast:{input:4,cached:.2,write30:5,write12:10,output:20,threshold:272000},
      ultrafast:{input:9,cached:.4,write30:11,write12:22,output:35,threshold:272000,
        longRates:{input:15,cached:.8,write30:24,write12:48,output:54}},
    }}]};
    const calls=[
      event({id:'standard',input:100000,cached:50000,output:10000,total:110000}),
      event({id:'fast',speed:'fast',input:100000,cached:50000,output:10000,total:110000}),
      event({id:'ultra',speed:'ultrafast',input:100000,cached:50000,output:10000,total:110000,turnId:'other-turn'}),
      event({id:'legacy',quality:'legacy',input:100000,cached:50000,output:10000,total:110000}),
      event({id:'long-ultra',speed:'ultrafast',input:300000,cached:0,output:10000,total:310000,turnId:'other-turn'}),
      event({id:'long-fast',speed:'fast',input:300000,cached:0,output:10000,total:310000,turnId:'other-turn'}),
    ];
    const turn=(id:string):Turn=>({id,threadId:'root',start:0,end:100,duration:100,status:'completed'});
    const a=new Analytics([thread()],calls,[turn('turn'),turn('other-turn')],settings,prices);
    expect(calls.map(e=>a.summarize([e]).cost.low)).toEqual(['0.205','0.41','0.82','0.205','5.04','0']);
    expect(a.summarize(calls).cost.unpricedCalls).toBe(1);
    const detail=a.detail('root')!;
    expect(detail.row.modelModes[sol.id]).toEqual({standard:1,fast:2,ultrafast:2,other:0});
    expect(detail.turns.find(t=>t.id==='turn')?.modelModes[sol.id]).toMatchObject({standard:1,fast:1,ultrafast:0});
    expect(detail.turns.find(t=>t.id==='other-turn')?.modelModes[sol.id]).toMatchObject({standard:0,fast:1,ultrafast:2});
  });
  it('keeps the GPT-5.5 Standard session rule separate from its Fast request prices',()=>{
    const base=bundledPrices.models.find(model=>model.id==='gpt-5.5')!;
    const prices={...bundledPrices,models:[{...base,accelerated:{
      fast:{input:12.5,cached:1.25,write30:null,write12:null,output:75,threshold:272000},
    }}]};
    const fast=event({id:'fast',model:base.id,speed:'fast',input:100000,cached:50000,output:10000,total:110000});
    const long=event({id:'long',model:base.id,input:300000,cached:0,output:0,total:300000});
    const a=new Analytics([thread()],[fast,long],[],settings,prices);
    expect(a.summarize([fast]).cost.low).toBe('1.4375');
    expect(a.summarize([long]).cost.low).toBe('3');
  });
  it('prices GPT-6.1 Terra usage, cache writes and long context at its published rates',()=>{
    const terra={model:'gpt-6.1-terra'};
    const short=priceEvent(event({...terra,input:100000,cached:50000,output:10000,total:110000}));
    expect(short.low).toBe('0.1025');expect(short.unpriced).toBe(0);
    expect(priceEvent(event(terra)).low).toBe('1.8');
    const write=priceEvent(event({...terra,input:12000,cached:4000,write:7000,output:0,total:12000}));
    expect(write.low).toBe('0.00995');expect(write.high).toBe('0.0187');
    const a=new Analytics([thread()],[event({...terra,input:100000,cached:50000,output:10000,total:110000})],[],settings);
    expect(a.history()[0].totals.cost.low).toBe('0.1025');
  });
  it('marks conflicting or unresolved cross-source usage as a partial API estimate',()=>{
    const a=new Analytics([{...thread(),usageIncomplete:true}],[event()],[],settings),totals=a.history()[0].totals;
    expect(totals.cost.low).toBe('3.6');expect(totals.cost.unpricedCalls).toBeGreaterThan(0);expect(totals.incomplete).toBeGreaterThan(0);
    expect(a.history()[0].warnings).toContain('partial_usage');
  });
  it('applies long-context prices to the whole individual request',()=>{
    const cost=priceEvent(event());expect(cost.low).toBe('3.6');expect(cost.high).toBe('3.6');
    // (500k * $2 + 500k * $0.1) * 2 + 100k * $10 * 1.5
  });
  it('does not apply a long-context multiplier to accumulated chat tokens',()=>{
    const e=event({input:100000,cached:50000,output:10000,total:110000});
    expect(priceEvent(e).low).toBe('0.205');
  });
  it('replaces ordinary input with cache-write pricing and returns a TTL range',()=>{
    const cost=priceEvent(event({input:12000,cached:4000,write:7000,output:0,total:12000}));
    expect(cost.low).toBe('0.0199');expect(cost.high).toBe('0.0374');expect(cost.ranged).toBe(12000);
  });
  it('keeps unknown provider, model and missing categories unpriced',()=>{
    for(const e of [event({provider:'other'}),event({model:'unknown'}),event({cached:null})]){const c=priceEvent(e);expect(c.low).toBe('0');expect(c.unpriced).toBe(1100000);}
  });
  it('does not confuse unknown token volume with a fully priced zero-cost call',()=>{
    const cost=priceEvent(event({input:null,output:null,total:null}));expect(cost.unpriced).toBe(0);expect(cost.unpricedCalls).toBe(1);
  });
  it('supports an explicit alias without applying OpenAI prices to other providers',()=>{
    expect(priceEvent(event({model:'alias'}),{alias:'gpt-6.1-sol'}).priced).toBe(1100000);
    expect(priceEvent(event({model:'alias',provider:'other'}),{alias:'gpt-6.1-sol'}).unpriced).toBe(1100000);
  });
  it('uses the strict input threshold and does not count reasoning a second time',()=>{
    const e=event({input:272000,cached:0,output:1,reasoning:1,total:272001});
    expect(priceEvent(e).low).toBe('0.54401');
    expect(priceEvent({...e,input:272001,total:272002}).low).toBe('1.088019');
    expect(priceEvent({...e,reasoning:0}).low).toBe('0.54401');
  });
  it('does not price impossible input category splits',()=>{
    for(const e of [event({input:1,cached:2}),event({input:-1}),event({write:NaN})])expect(priceEvent(e).unpriced).toBe(1100000);
  });
  it('applies GPT-5.5 long context to its whole session, including aliases, without affecting other models',()=>{
    const calls=[
      event({id:'short',model:'alias',input:100,cached:0,output:10,total:110}),
      event({id:'long',model:'gpt-5.5',input:272001,cached:0,output:0,total:272001}),
      event({id:'other',input:100,cached:0,output:10,total:110}),
    ];
    const a=new Analytics([thread()],calls,[],{...settings,aliases:{alias:'gpt-5.5'}});
    expect(a.summarize([calls[0]]).cost.low).toBe('0.00145');
    expect(a.summarize([calls[2]]).cost.low).toBe('0.0003');
    const external=event({model:'gpt-5.5',provider:'other',input:300000,cached:0,output:0,total:300000});
    const short={...calls[0],model:'gpt-5.5'};
    const b=new Analytics([thread()],[external,short],[],settings);
    expect(b.summarize([short]).cost.low).toBe('0.0008');
  });
});
describe('subscription discounts', () => {
  const model = 'gpt-6.3-astra';
  const astra = event({ model, input: 0, cached: 0, output: 225000, total: 225000, reasoning: 0 });
  const sol = event({ id: 's', input: 0, cached: 0, output: 200000, total: 200000, reasoning: 0 });
  const turn: Turn = { id: 'turn', threadId: 'root', status: 'completed', start: 0, end: 100, duration: 100 };
  const agent = { ...thread('agent'), kind: 'subagent' as const, parentId: 'root' };

  it('keeps registry IDs and target models unique and uses valid divisors', () => {
    const { discounts } = discountRegistry;
    expect(new Set(discounts.map(rule => rule.id)).size).toBe(discounts.length);
    expect(new Set(discounts.map(rule => rule.model)).size).toBe(discounts.length);
    for (const rule of discounts) {
      expect(Number.isFinite(rule.divisor) && rule.divisor > 1).toBe(true);
      expect(discountRegistry.activeDiscounts({ [rule.id]: null }).has(rule.model)).toBe(rule.enabledByDefault);
      expect(discountRegistry.activeDiscounts({ [rule.id]: true }).get(rule.model)).toBe(rule.divisor);
      expect(discountRegistry.activeDiscounts({ [rule.id]: false }).has(rule.model)).toBe(false);
    }
  });

  it('supports independent divisors for multiple models in one turn', () => {
    const rules = vi.spyOn(discountRegistry, 'activeDiscounts').mockReturnValueOnce(new Map([[model, 3], [sol.model!, 2]]));
    try {
      const a = new Analytics([thread('root')], [astra, sol], [turn], settings);
      expect(a.detail('root')!.turns[0].totals).toMatchObject({ cost: { low: '11' }, discountedCost: { low: '4' } });
      expect(a.overview('all', {}, astra.at, true).totals.cost.low).toBe('4');
    } finally { rules.mockRestore(); }
  });

  it('uses the bundled Standard and Fast tiers at the exact request boundary', () => {
    const short = event({ model, input: 272000, cached: 20000, write: 2000, output: 1000, total: 273000, reasoning: 0 });
    const long = { ...short, input: 272001, total: 273001 };
    expect(priceEvent(short)).toMatchObject({ low: '2.068', high: '2.088' });
    expect(priceEvent(long)).toMatchObject({ low: '4.116016', high: '4.156016' });
    expect(priceEvent({ ...short, speed: 'fast' })).toMatchObject({ low: '4.136', high: '4.176' });
    expect(priceEvent({ ...long, speed: 'fast' })).toMatchObject({ low: '8.232032', high: '8.312032' });
    expect(priceEvent({ ...short, speed: 'ultrafast' }).unpricedCalls).toBe(1);
  });

  it('discounts only the eligible requests across turns, models and agents, leaving every overview total intact', () => {
    const events = [astra, sol, { ...astra, id: 'a', speed: 'fast' as const, threadId: 'agent' }];
    const create = (override: boolean | null) => new Analytics([thread('root'), agent], events, [turn],
      { ...settings, discounts: { 'astra-6.3': override } });
    const enabled = create(null), disabled = create(false);
    const detail = enabled.detail('root')!;
    expect(enabled.history()[0].totals).toEqual(detail.row.totals);
    expect(detail.row.totals).toMatchObject({ cost: { low: '29' }, discountedCost: { low: '11', high: '11' } });
    expect(detail.turns[0].totals).toMatchObject({ cost: { low: '11' }, discountedCost: { low: '5' } });
    expect(detail.byModel.find(row => row.id === model)?.totals).toMatchObject({ cost: { low: '27' }, discountedCost: { low: '9' } });
    expect(detail.byModel.find(row => row.id === sol.model)?.totals.discountedCost).toBeUndefined();
    expect(detail.agents[0].totals).toMatchObject({ cost: { low: '18' }, discountedCost: { low: '6' } });
    expect(create(true).detail('root')).toEqual(detail);
    expect(JSON.stringify(disabled.detail('root'))).not.toContain('discountedCost');
    const now = astra.at + 1000;
    const overview = enabled.overview('all', {}, now);
    expect(overview.totals.cost.low).toBe('29');
    expect(overview).toEqual(disabled.overview('all', {}, now));
    expect(JSON.stringify(overview)).not.toContain('discountedCost');
    const discounted = enabled.overview('all', {}, now, true);
    expect(discounted.totals.cost).toEqual(detail.row.totals.discountedCost);
    expect(discounted.byProject[0].totals.cost.low).toBe('11');
    expect(disabled.overview('all', {}, now, true)).toEqual(overview);
    expect(enabled.detail('root')).toEqual(detail);
  });

  it('switches the peak day, model and project rankings and series together without changing usage', () => {
    const threads = [
      { ...thread('root'), projectId: 'first', project: 'First' },
      { ...thread('other'), projectId: 'second', project: 'Second' },
    ];
    const other = { ...sol, threadId: 'other', at: astra.at + 86_400_000, output: 500000, total: 500000 };
    const a = new Analytics(threads, [astra, other], [], settings);
    const full = a.overview('all', {}, other.at);
    const reduced = a.overview('all', {}, other.at, true);
    expect(full.totals.cost.low).toBe('14');
    expect(full.bestDay).toEqual({ day: '2026-10-22', cost: '9' });
    expect(full.byModel[0].id).toBe(model);
    expect(full.byProject[0].id).toBe('first');
    expect(reduced.totals).toEqual({ ...full.totals, cost: { ...full.totals.cost, low: '8', high: '8' } });
    expect(reduced.bestDay).toEqual({ day: '2026-10-23', cost: '5' });
    expect(reduced.byModel.map(row => [row.id, row.totals.cost.low])).toEqual([[sol.model, '5'], [model, '3']]);
    expect(reduced.byProject.map(row => [row.id, row.totals.cost.low])).toEqual([['second', '5'], ['first', '3']]);
    expect(reduced.series[0].models[model].cost.low).toBe('3');
    expect(reduced.series[1].models[sol.model!].cost.low).toBe('5');
    expect(JSON.stringify(reduced)).not.toContain('discountedCost');
    expect(a.overview('all', { model }, other.at, true).totals.cost.low).toBe('3');
    expect(a.overview('today', {}, other.at, true).totals.cost.low).toBe('5');
    expect(a.overview('all', {}, other.at)).toEqual(full);
  });

  it('matches only the exact logged model, independent of price aliases and similar model names', () => {
    const aliases = { 'gpt-6.3-astra-preview': model, 'gpt-6.3-astra-healthcare': model };
    const a = new Analytics([thread('root')], [astra], [], { ...settings, aliases });
    expect(a.history()[0].totals.discountedCost?.low).toBe('3');
    for (const id of ['gpt-6-astra', ...Object.keys(aliases)]) {
      const totals = a.summarize([{ ...astra, model: id }]);
      expect(totals.cost.priced).toBeGreaterThan(0);
      expect(totals.discountedCost).toBeUndefined();
    }
    for (const call of [{ ...astra, provider: 'other' }, { ...astra, speed: 'ultrafast' as const }]) {
      const totals = a.summarize([call]);
      expect(totals.cost.unpricedCalls).toBe(1);
      expect(totals.discountedCost).toBeUndefined();
    }
  });

  it('preserves both bounds, partial coverage and exact sums of repeated thirds', () => {
    const write = event({ model, input: 100000, cached: 0, write: 100000, output: 0, reasoning: 0, total: 100000 });
    const a = new Analytics([thread('root'), { ...agent, dbTokens: 42 }],
      [write, { ...write, id: '2' }, { ...write, id: '3' }, sol], [], settings);
    const totals = a.history()[0].totals;
    expect(totals.cost).toMatchObject({ low: '5', high: '8', ranged: 300000, unpriced: 42, unpricedCalls: 1 });
    expect(totals.discountedCost).toEqual({ ...totals.cost, low: '3', high: '4' });
    expect(a.detail('root')!.agents[0].totals.discountedCost).toBeUndefined();
    const overview = a.overview('all', {}, write.at, true);
    expect(overview.totals.cost).toMatchObject({ low: '3', high: '4', ranged: 300000 });
    expect(overview.series[0].models[model].cost).toMatchObject({ low: '1', high: '2' });
    expect(overview.coverage).toMatchObject({ unmatchedTotals: 42, missingUsage: 1 });
  });
});

describe('calendar and execution time',()=>{
  it('uses local midnight and calendar days',()=>{
    const now=Date.parse('2026-10-22T12:00:00Z');
    expect(new Date(periodBounds('today','Europe/Moscow',now).start).toISOString()).toBe('2026-10-21T21:00:00.000Z');
    expect(periodBounds('7','Europe/Moscow',now).days).toBe(7);
  });
  it('handles a DST transition by calendar dates rather than fixed 24h offsets',()=>{
    const now=Date.parse('2026-11-02T12:00:00Z');
    const b=periodBounds('7','America/New_York',now);expect(b.days).toBe(7);expect(new Date(b.start).toISOString()).toBe('2026-10-27T04:00:00.000Z');
  });
  it('starts all-time at the first available event and counts its partial calendar day',()=>{
    const first=Date.parse('2026-10-21T12:30:00Z'),now=Date.parse('2026-10-22T12:00:00Z');
    expect(periodBounds('all','Europe/Moscow',now,first)).toEqual({start:first,end:now,days:2});
  });
  it('unions overlapping turns, preserves precise duration and excludes idle gaps',()=>{
    const t=(id:string,start:number,end:number,duration:number|null=null):Turn=>({id,threadId:'root',start,end,duration,status:'completed'});
    expect(turnDuration([t('1',1000,3000,2001),t('2',2000,4000),t('3',100000,102000)]).duration).toBe(5000);
  });
  it('marks open and unknown turns',()=>{
    expect(turnDuration([{id:'1',threadId:'root',start:1000,end:null,duration:null,status:'inProgress'}],2000)).toMatchObject({duration:1000,active:true});
    expect(turnDuration([]).duration).toBeNull();
  });
  it('deduplicates duration-only records and does not produce negative duration for clock skew',()=>{
    const t:Turn={id:'same',threadId:'root',start:null,end:null,duration:1000,status:'completed'};
    expect(turnDuration([t,{...t}]).duration).toBe(1000);
    expect(turnDuration([{...t,start:3000,duration:null,status:'inProgress'}],2000).duration).toBe(0);
  });
});
describe('overview and chat history',()=>{
  it('groups descendants and respects the separate CLI and guardian filters',()=>{
    const child={...thread('child'),parentId:'root',kind:'subagent' as const};
    const service={...thread('review'),kind:'service' as const};const cli={...thread('cli'),originator:'codex-tui',source:'cli'};
    const a=new Analytics([thread(),child,service,cli],[event(),event({id:'c',threadId:'child'}),event({id:'s',threadId:'review'}),event({id:'cli',threadId:'cli'})],[],{...settings,includeCli:false});
    const result=a.overview('today',{},Date.parse('2026-10-22T12:00:00Z'));
    expect(result.totals.calls).toBe(2);expect(result.totals.chats).toBe(1);expect(a.history()).toHaveLength(1);expect(a.row('root').children).toBe(1);
    expect(a.history({scope:'service'})).toHaveLength(1);
  });
  it('buckets usage by event time and filters history by message time',()=>{
    const t={...thread(),lastMessageAt:Date.parse('2026-10-20T12:00:00Z')};const a=new Analytics([t],[event()],[],settings);
    const result=a.overview('today',{},Date.parse('2026-10-22T12:00:00Z'));
    expect(result.totals.calls).toBe(1);expect(result.series.reduce((n,s)=>n+Object.values(s.models).reduce((n,t)=>n+t.calls,0),0)).toBe(1);
    expect(a.history({from:Date.parse('2026-10-21T21:00:00Z')})).toHaveLength(0);
  });
  it('keeps catalog-only totals out of invented daily data and unknown cost',()=>{
    const a=new Analytics([{...thread(),dbTokens:123}],[],[],settings);
    expect(a.row('root').totals.total).toBe(123);expect(a.row('root').warnings).toContain('no_usage');expect(a.overview('all').coverage.unmatchedTotals).toBe(123);
    expect(a.row('root').totals.input).toBeNull();expect(a.row('root').totals.incomplete).toBe(1);expect(a.overview('all').totals.calls).toBe(0);
  });
  it('preserves catalog-only children as unknown categories and unpriced totals in family rows',()=>{
    const child={...thread('child'),parentId:'root',kind:'subagent' as const,dbTokens:123};
    const a=new Analytics([thread(),child],[event()],[],settings),row=a.row('root');
    expect(row.totals.total).toBe(1100123);expect(row.totals.input).toBeNull();expect(row.totals.cost.low).toBe('3.6');
    expect(row.totals.cost.unpriced).toBe(123);expect(row.warnings).toContain('partial_usage');
    expect(a.overview('all').coverage).toMatchObject({unmatchedTotals:123,missingUsage:1});
  });
  it('inherits GUI provenance for subagents even if they report CLI metadata',()=>{
    const cli={...thread('cli'),parentId:'root',originator:'codex-tui',source:'cli',kind:'subagent' as const};
    const a=new Analytics([thread(),cli],[event(),event({id:'cli',threadId:'cli'})],[],{...settings,includeCli:false});
    expect(a.row('root').totals.calls).toBe(2);expect(a.row('root').children).toBe(1);
  });
  it('keeps child token costs while measuring elapsed time only on root turns',()=>{
    const child={...thread('child'),parentId:'root',kind:'subagent' as const};
    const turns:Turn[]=[{id:'root-turn',threadId:'root',start:1000,end:3000,duration:2000,status:'completed'},
      {id:'child-turn',threadId:'child',start:1000,end:3000,duration:2000,status:'completed'}];
    const a=new Analytics([thread(),child],[event(),event({id:'child',threadId:'child'})],turns,settings);
    expect(a.row('root').totals.cost.low).toBe('7.2');expect(a.row('root').duration).toBe(2000);expect(a.detail('root')?.agents[0].duration).toBe(2000);
  });
  it('preserves unknown categories across all breakdowns and exact decimal sums',()=>{
    const calls=Array.from({length:100},(_,n)=>event({id:String(n),input:1,cached:0,write:0,output:0,reasoning:0,total:1}));
    calls.push(event({id:'unknown',input:null,cached:null,output:null,total:null}));
    const result=new Analytics([thread()],calls,[],settings).overview('today',{},Date.parse('2026-10-22T12:00:00Z'));
    for(const total of [result.totals,result.byModel[0].totals,result.byProject[0].totals,...result.series.flatMap(s=>Object.values(s.models))]){
      expect(total.total).toBeNull();expect(total.input).toBeNull();expect(total.cost.low).toBe('0.0002');expect(total.incomplete).toBe(1);
    }
  });
  it('assigns repeated DST hours to separate buckets and excludes future usage',()=>{
    const calls=[event({id:'first',at:Date.parse('2026-11-01T05:30:00Z')}),event({id:'second',at:Date.parse('2026-11-01T06:30:00Z')}),
      event({id:'future',at:Date.parse('2026-11-01T13:00:00Z')})];
    const result=new Analytics([thread()],calls,[],{...settings,timezone:'America/New_York'}).overview('today',{},Date.parse('2026-11-01T12:00:00Z'));
    const buckets=result.series.filter(s=>Object.keys(s.models).length);
    expect(result.totals.calls).toBe(2);expect(buckets).toHaveLength(2);expect(buckets.map(s=>s.label)).toEqual(['01:00','01:00']);
    expect(buckets[0].key).not.toBe(buckets[1].key);
  });
  it('matches model and activity day on the same usage event, while row totals remain lifetime',()=>{
    const calls=[event({id:'yesterday',model:'gpt-6-sol',at:Date.parse('2026-10-20T21:30:00Z')}),event()];
    const a=new Analytics([{...thread(),title:'ПоИсК',archived:true,projectId:'p',lastMessageAt:1}],calls,[],settings);
    expect(a.history({activityDay:'2026-10-22',model:'gpt-6-sol'})).toHaveLength(0);
    const rows=a.history({activityDay:'2026-10-22',model:'gpt-6.1-sol',search:'поиск',project:'p',archived:'yes',from:0,to:1});
    expect(rows).toHaveLength(1);expect(rows[0].totals.calls).toBe(2);expect(a.history({archived:'no'})).toHaveLength(0);
  });
  it('keeps a turn without usage unknown rather than inventing a zero-cost completion',()=>{
    const a=new Analytics([thread()],[],[{id:'turn',threadId:'root',start:0,end:1,duration:1,status:'completed'}],settings);
    expect(a.detail('root')?.turns[0].totals.total).toBeNull();expect(a.detail('root')?.turns[0].totals.incomplete).toBe(1);
  });
});
