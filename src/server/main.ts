import { createApp } from './app.js';

const port=Number(process.env.CODEX_STATS_PORT||3210);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('CODEX_STATS_PORT должен быть числом от 1024 до 65535');
const {app}=await createApp({port,dev:process.argv.includes('--dev')});
try{
  await app.listen({port,host:'127.0.0.1'});
  console.log(`Codex Stats: http://127.0.0.1:${port}`);
  console.log('Локальная Windows · Ctrl+C для остановки');
}catch(error){
  console.error((error as any).code==='EADDRINUSE'?`Порт ${port} занят. Закройте другой экземпляр или задайте CODEX_STATS_PORT.`:'Не удалось запустить локальный сервер.');
  await app.close();process.exitCode=1;
}
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,async()=>{await app.close();process.exit(0);});
