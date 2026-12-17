import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DateTime } from 'luxon';
import { periods, type Period } from '../shared/types.js';
import type { Filters } from './analytics.js';
import { validateSettings } from './config.js';
import { Engine,HttpError } from './engine.js';
import { RemoteError } from './remote-http.js';
import { discoverWsl } from './wsl.js';

export function parseFilters(query:Record<string,unknown>):Filters {
  const text=(key:string,max=250)=>{
    const raw=query[key];if(raw===undefined||raw==='')return undefined;
    if(typeof raw!=='string'||raw.length>max)throw new HttpError(400,'Неверный фильтр');return raw;
  };
  const numeric=(key:string)=>{const value=text(key);if(value===undefined)return undefined;const n=Number(value);if(!Number.isSafeInteger(n)||n<0)throw new HttpError(400,'Неверная дата');return n;};
  const scope=text('scope')||'user',archived=text('archived')||'all',activityDay=text('activityDay');
  if(!['user','service','all'].includes(scope)||!['all','yes','no'].includes(archived)||(activityDay&&(!/^\d{4}-\d{2}-\d{2}$/.test(activityDay)||DateTime.fromISO(activityDay,{zone:'UTC'}).toISODate()!==activityDay)))throw new HttpError(400,'Неверный фильтр');
  const from=numeric('from'),to=numeric('to');if(from!==undefined&&to!==undefined&&from>to)throw new HttpError(400,'Начало периода позже окончания');
  return {project:text('project',600),model:text('model',150),search:text('search',200),scope:scope as Filters['scope'],archived:archived as Filters['archived'],from,to,activityDay};
}
export async function createApp(options:{directory?:string;port?:number;dev?:boolean;serveClient?:boolean;autoStart?:boolean;instance?:string}={}){
  const engine=new Engine(options.directory),requestedPort=options.port??3210;
  const app=Fastify({logger:false,bodyLimit:16000,requestTimeout:10000});
  app.addHook('onRequest',async(request,reply)=>{
    // The desktop launcher asks Windows for an available port. Validate the
    // actual listener rather than weakening the boundary for port zero.
    const address=app.server.address();
    const port=address&&typeof address==='object'?address.port:requestedPort;
    const host=request.headers.host;
    if(!host||!['127.0.0.1','localhost'].some(h=>host===`${h}:${port}`))return reply.code(403).send({error:'Доступ разрешён только с локального адреса приложения.'});
    const origin=request.headers.origin;
    const allowed=new Set([`http://127.0.0.1:${port}`,`http://localhost:${port}`]);
    if(options.dev){allowed.add('http://127.0.0.1:5173');allowed.add('http://localhost:5173');}
    if((origin&&!allowed.has(origin))||request.headers['sec-fetch-site']==='cross-site')return reply.code(403).send({error:'Запрос с другого сайта запрещён.'});
    if(!['GET','HEAD','OPTIONS'].includes(request.method)&&!request.headers['content-type']?.startsWith('application/json'))return reply.code(415).send({error:'Для изменения данных требуется JSON.'});
    reply.header('X-Content-Type-Options','nosniff');reply.header('Referrer-Policy','no-referrer');
    reply.header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'");
    if(request.url.startsWith('/api/'))reply.header('Cache-Control','no-store');
  });
  app.setErrorHandler((error,_request,reply)=>{
    if(error instanceof RemoteError)return reply.code(400).send({error:error.message});
    const status=error instanceof HttpError?error.statusCode:((error as any).statusCode>=400&&(error as any).statusCode<500?(error as any).statusCode:500);
    reply.code(status).send({error:error instanceof HttpError?error.message:status<500?'Неверный запрос. Проверьте введённые данные.':'Не удалось обработать запрос. Повторите действие.'});
  });
  app.get('/api/health',async()=>({application:'codex-stats',instance:options.instance??null,pid:process.pid}));
  app.get('/api/status',async()=>engine.status());
  app.get('/api/config',async()=>({settings:engine.settings,prices:engine.analytics.prices,options:engine.view.options(),remote:engine.remote.settings()}));
  app.get('/api/tray',async()=>engine.remote.status());
  app.post('/api/tray',async request=>{
    const value=(request.body as {background?:unknown})?.background;
    if(typeof value!=='boolean')throw new HttpError(400,'Неизвестный режим окна.');
    engine.tray(value);return {background:value};
  });
  app.post('/api/remote/check',async request=>{await engine.remote.check(request.body);return {ok:true};});
  app.post('/api/remote/settings',async request=>{
    await engine.remote.configure(request.body);
    engine.pager.clear();
    if(engine.remote.enabled)engine.sync(true);
    return engine.remote.settings();
  });
  app.post('/api/remote/select',async request=>{
    engine.remote.select((request.body as {id?:unknown})?.id);
    engine.pager.clear();return engine.remote.status();
  });
  app.get('/api/wsl',async()=>{
    try{return {distros:await discoverWsl()};}
    catch{throw new HttpError(503,'Не удалось прочитать список WSL. Проверьте доступность службы WSL.');}
  });
  app.get('/api/overview',async request=>{
    const q=request.query as Record<string,unknown>,period=q.period||'today';
    if(typeof period!=='string'||!periods.includes(period as Period))throw new HttpError(400,'Неизвестный период');
    if(q.discounts!==undefined&&q.discounts!=='true'&&q.discounts!=='false')throw new HttpError(400,'Неверный режим скидок');
    return engine.overview(period as Period,parseFilters(q),q.discounts==='true');
  });
  app.get('/api/history',async request=>{
    const q=request.query as Record<string,unknown>;
    if(q.cursor!==undefined&&(typeof q.cursor!=='string'||q.cursor.length>100))throw new HttpError(400,'Неверный курсор');
    return engine.history(parseFilters(q),q.cursor as string|undefined);
  });
  app.get('/api/thread/:id',async request=>{
    const id=(request.params as {id:string}).id;
    const detail=engine.view.detail(id);if(!detail)throw new HttpError(404,'Чат не найден в выбранной истории.');return detail;
  });
  app.post('/api/sync',async()=>({started:engine.sync(true)}));
  app.post('/api/prices/refresh',async()=>engine.refreshPrices());
  app.post('/api/rebuild',async()=>({started:engine.rebuild()}));
  app.post('/api/settings/overview',async request=>{
    const value=(request.body as {showDiscountsOnOverview?:unknown} | null)?.showDiscountsOnOverview;
    if(typeof value!=='boolean')throw new HttpError(400,'Неверный режим скидок в обзоре');
    engine.updateSettings({...engine.settings,showDiscountsOnOverview:value});
    return {showDiscountsOnOverview:value};
  });
  app.post('/api/settings',async request=>{
    let settings;
    try{settings=validateSettings(request.body);}catch{throw new HttpError(400,'Проверьте папку источника, настройки CLI и WSL, часовой пояс, скидки и таблицу алиасов.');}
    if(Object.values(settings.aliases).some(id=>!engine.analytics.prices.models.some(m=>m.id===id)))throw new HttpError(400,'Для алиаса выберите модель из таблицы тарифов.');
    engine.updateSettings(settings);return {settings:engine.settings};
  });
  const client=fileURLToPath(new URL('../client/',import.meta.url));
  if(options.serveClient!==false&&fs.existsSync(client)){
    await app.register(fastifyStatic,{root:client,list:false,index:['index.html']});
    app.setNotFoundHandler((request,reply)=>request.url.startsWith('/api/')?reply.code(404).send({error:'Маршрут не найден'}):reply.sendFile('index.html'));
  }
  app.addHook('onClose',async()=>engine.close());
  if(options.autoStart!==false)app.addHook('onReady',async()=>{engine.start();});
  return {app,engine};
}
