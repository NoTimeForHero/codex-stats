// Read-only API smoke check. Prints aggregate counts, never chat titles or text.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const base=process.env.CODEX_STATS_URL||'http://127.0.0.1:3210';
async function get(route){const r=await fetch(base+route);assert.equal(r.status,200,route);return r.json();}
const status=await get('/api/status');assert.ok(status.report,'Wait for the initial import to finish');
assert.equal(status.lastError,null);
const config=await get('/api/config');assert.ok(config.settings.timezone);assert.ok(config.prices.models.length);
const results=[];
for(const period of ['today','7','30','all']){
  const began=performance.now(),value=await get('/api/overview?period='+period);
  if(value.totals.input!==null&&value.totals.output!==null)assert.equal(value.totals.input+value.totals.output,value.totals.total);
  const seriesTotal=value.series.flatMap(p=>Object.values(p.models)).reduce((n,t)=>n+(t.total||0),0);
  if(value.totals.total!==null)assert.equal(seriesTotal,value.totals.total,period+' series total');
  const modelTotal=value.byModel.reduce((n,t)=>n+(t.totals.total||0),0);
  if(value.totals.total!==null)assert.equal(modelTotal,value.totals.total,period+' model breakdown');
  results.push({period,calls:value.totals.calls,tokens:value.totals.total,milliseconds:Math.round(performance.now()-began)});
}
let page=await get('/api/history'),ids=new Set(),pages=0;const total=page.total;
while(true){
  pages++;
  for(const row of page.items){assert.ok(!ids.has(row.thread.id),'Duplicate history row');ids.add(row.thread.id);}
  if(!page.nextCursor)break;
  page=await get('/api/history?cursor='+encodeURIComponent(page.nextCursor));
}
assert.equal(ids.size,total,'All history pages must be reachable');
if(ids.size){const detail=await get('/api/thread/'+encodeURIComponent(ids.values().next().value));assert.ok(detail.row);assert.ok(Array.isArray(detail.turns));}
const forbidden=await fetch(base+'/api/status',{headers:{Origin:'https://example.invalid'}});assert.equal(forbidden.status,403);
console.log(JSON.stringify({revision:status.report.revision,files:status.report.files,events:status.report.events,periods:results,history:{pages,chats:ids.size},boundary:'foreign origins rejected'},null,2));
