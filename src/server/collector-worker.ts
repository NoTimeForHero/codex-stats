import { parentPort, workerData } from 'node:worker_threads';
import { collect } from './collector.js';

try {
  const report=await collect(workerData.sourcePath,workerData.indexDir,p=>parentPort?.postMessage({type:'progress',...p}));
  parentPort?.postMessage({type:'done',report});
} catch {
  parentPort?.postMessage({type:'error',error:'Не удалось прочитать источник. Проверьте доступность папки, баз и формат данных.'});
  process.exitCode=1;
}
