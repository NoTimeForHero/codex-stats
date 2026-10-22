import { parentPort, workerData } from 'node:worker_threads';
import { collectSources } from './sources.js';

try {
  const result=await collectSources(workerData.settings,workerData.directory,p=>parentPort?.postMessage({type:'progress',...p}));
  parentPort?.postMessage({type:'done',...result});
} catch {
  parentPort?.postMessage({type:'error',error:'Не удалось прочитать источник. Проверьте доступность папки, баз и формат данных.'});
  process.exitCode=1;
}
