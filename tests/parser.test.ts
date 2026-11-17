import { describe,it,expect } from 'vitest';
import { RolloutParser,tokens } from '../src/server/parser.js';
import { blankThread } from '../src/server/source.js';
import type { UsageEvent,Turn } from '../src/shared/types.js';

const usage=(input=100,output=20,cached=50)=>({input_tokens:input,output_tokens:output,cached_input_tokens:cached,cache_write_input_tokens:0,reasoning_output_tokens:Math.floor(output/4),total_tokens:input+output});
function harness(){
  const events=new Map<string,UsageEvent>(),issues:string[]=[],turns:Turn[]=[];
  const parser=new RolloutParser({...blankThread('t'),account:'a'}, {
    event(e){if(events.has(e.id))return false;events.set(e.id,e);return true;},
    issue(c){issues.push(c);},patch(){},turn(t){turns.push(t);},
  });
  const feed=(type:string,payload:any,at='2026-10-22T12:00:00Z')=>parser.feed({type,payload,timestamp:at},events.size);
  const context=(id='turn',model='gpt-6.1-sol')=>feed('turn_context',{turn_id:id,model});
  const record=(id:string,u=usage())=>feed('token_usage_record',{response_id:id,usage:u,thread_id:'t',turn_id:'turn'});
  const checkpoint=(u=usage())=>feed('event_msg',{type:'token_count',info:{total_token_usage:u,last_token_usage:u}});
  return {parser,events,issues,turns,feed,context,record,checkpoint};
}
describe('Codex usage normalization',()=>{
  it('tracks thread and turn speeds, with the response speed taking precedence',()=>{
    const h=harness();
    h.context();
    h.record('before');
    h.feed('event_msg',{type:'thread_settings_applied',thread_settings:{model:'gpt-6.1-sol',service_tier:'priority'}});
    h.record('fast');
    h.feed('token_usage_record',{response_id:'downgraded',usage:usage(),response_service_tier:'default'});
    h.feed('turn_context',{turn_id:'turn',service_tier:'ultrafast'});
    h.record('ultra');
    h.context('next');
    h.feed('token_usage_record',{response_id:'next',usage:usage()});
    h.feed('event_msg',{type:'thread_settings_applied',thread_settings:{model:'gpt-6.1-sol',service_tier:'default'}});
    h.feed('token_usage_record',{response_id:'standard',usage:usage()});
    expect([...h.events.values()].map(event=>event.speed)).toEqual([undefined,'fast','standard','ultrafast','fast','standard']);
    expect(h.events.get('a:response:downgraded')?.speedFromResponse).toBe(true);
  });
  it('does not add cache or reasoning to the total',()=>expect(tokens(usage())).toMatchObject({input:100,output:20,total:120,cached:50,reasoning:5}));
  it('preserves unknown categories',()=>expect(tokens({total_tokens:10})).toMatchObject({total:10,input:null,write:null}));
  it('does not double count records and repeated cumulative notifications',()=>{
    const h=harness();h.context();h.record('r');h.checkpoint();h.checkpoint();h.record('r');h.checkpoint();
    expect(h.events.size).toBe(1);expect(h.parser.reconciliation()).toBeNull();
  });
  it('recovers legacy deltas, not the sum of totals',()=>{
    const h=harness();h.context();h.checkpoint();h.checkpoint(usage(200,40,100));
    expect([...h.events.values()].map(e=>e.total)).toEqual([120,120]);
  });
  it('retains a legacy prefix when modern records appear',()=>{
    const h=harness();h.context();h.checkpoint();h.record('r');h.checkpoint(usage(200,40,100));
    expect([...h.events.values()].map(e=>e.quality)).toEqual(['legacy','record']);expect(h.parser.reconciliation()).toBeNull();
  });
  it('only reconstructs the uncovered part of a mixed checkpoint',()=>{
    const h=harness();h.context();h.record('r');h.checkpoint(usage(200,40,100));
    expect([...h.events.values()].map(e=>e.total)).toEqual([120,120]);
  });
  it('carries modern records across lagging GUI notifications until the counter catches up',()=>{
    const h=harness();h.context();h.record('r1');h.checkpoint(usage(0,0,0));
    h.record('r2');h.checkpoint(usage(100,20,50));
    h.record('r3');h.checkpoint(usage(300,60,150));
    expect([...h.events.values()].map(e=>e.quality)).toEqual(['record','record','record']);
    expect([...h.events.values()].reduce((n,e)=>n+e.total!,0)).toBe(360);
    expect(h.parser.reconciliation()).toBeNull();
  });
  it('reconciles a lagging notification against the record boundary it actually observed',()=>{
    const h=harness();h.context();
    h.feed('token_usage_record',{response_id:'r1',thread_id:'t',usage:usage(),thread_token_usage:usage()});
    h.checkpoint(usage(0,0,0));
    h.feed('token_usage_record',{response_id:'r2',thread_id:'t',usage:usage(),thread_token_usage:usage(200,40,100)});
    expect(h.parser.reconciliation()).toBe('gui_counter_lag');
    h.checkpoint(usage(200,40,100));expect(h.events.size).toBe(2);expect(h.parser.reconciliation()).toBeNull();
  });
  it('does not label a counter ahead in a conflicting category as GUI lag',()=>{
    const h=harness();h.context();
    h.feed('token_usage_record',{response_id:'r1',thread_id:'t',usage:usage(),thread_token_usage:usage()});
    h.checkpoint(usage(100,21,0));
    expect(h.issues).toContain('checkpoint_conflict');expect(h.parser.reconciliation()).toBe('reconciliation_mismatch');
  });
  it('deduplicates inherited legacy turn IDs across forks',()=>{
    const a=harness(),b=harness();a.context('shared');b.parser.state.threadId='fork';b.context('shared');a.checkpoint();b.checkpoint();
    expect([...a.events.keys()]).toEqual([...b.events.keys()]);
  });
  it('uses response ownership instead of the containing fork',()=>{
    const h=harness();h.parser.state.threadId='fork';h.record('r');expect([...h.events.values()][0].threadId).toBe('t');
  });
  it('excludes inherited fork counters when the file begins with new fork responses only',()=>{
    const h=harness();h.feed('session_meta',{id:'t',forked_from_id:'parent'});h.context();
    h.feed('token_usage_record',{response_id:'new1',thread_id:'t',usage:usage(),thread_token_usage:usage(1100,220,550)});
    h.feed('event_msg',{type:'token_count',info:{total_token_usage:usage(2100,420,1050),last_token_usage:usage()}});
    h.feed('token_usage_record',{response_id:'new2',thread_id:'t',usage:usage(),thread_token_usage:usage(1200,240,600)});
    h.feed('event_msg',{type:'token_count',info:{total_token_usage:usage(2200,440,1100),last_token_usage:usage()}});
    expect([...h.events.values()].map(e=>e.quality)).toEqual(['record','record']);
    expect(h.parser.reconciliation()).toBeNull();expect(h.issues).toContain('fork_counter_baseline');
  });
  it('keeps the explicitly reported first legacy request while excluding a fork inherited prefix',()=>{
    const h=harness();h.feed('session_meta',{id:'t',forked_from_id:'parent'});h.context();
    h.feed('event_msg',{type:'token_count',info:{total_token_usage:usage(1100,220,550),last_token_usage:usage()}});
    h.feed('event_msg',{type:'token_count',info:{total_token_usage:usage(1200,240,600),last_token_usage:usage()}});
    expect([...h.events.values()].map(e=>e.total)).toEqual([120,120]);
    expect(h.parser.reconciliation()).toBeNull();
  });
  it('tracks model changes per request',()=>{
    const h=harness();h.context();h.record('r1');h.context('two','gpt-6-luna');h.record('r2');h.context('three','gpt-6.1-terra');h.record('r3');
    expect([...h.events.values()].map(e=>e.model)).toEqual(['gpt-6.1-sol','gpt-6-luna','gpt-6.1-terra']);
  });
  it('does not invent a request model from latest catalog model',()=>{
    const h=harness();h.record('r');expect([...h.events.values()][0].model).toBeNull();
  });
  it('flags and handles an explicit counter reset without negative usage',()=>{
    const h=harness();h.context();h.checkpoint(usage(200,40,100));h.context('two');h.checkpoint();
    expect(h.issues).toContain('counter_reset');expect([...h.events.values()].every(e=>e.total!>=0)).toBe(true);
    expect([...h.events.values()].reduce((s,e)=>s+e.total!,0)).toBe(360);
  });
  it('retains precise turn timing for completion and interruption',()=>{
    const h=harness();h.context();h.feed('event_msg',{type:'task_complete',turn_id:'turn',started_at:1792670400,completed_at:1792670402,duration_ms:2010});
    expect(h.turns[0]).toMatchObject({duration:2010,status:'completed',start:1792670400000});
  });
});
