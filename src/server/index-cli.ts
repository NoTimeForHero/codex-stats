import { collectSources, readSources } from './sources.js';
import { dataDir,loadSettings } from './config.js';
import { acquireDataLock,startupFailure } from './desktop.js';

let lock:Awaited<ReturnType<typeof acquireDataLock>>|undefined;
try{
  lock=await acquireDataLock(dataDir());
  const config=loadSettings();
  await collectSources(config,dataDir());
  const report=readSources(dataDir(),config).report!;
  console.log(JSON.stringify({revision:report.revision,files:report.files,scanned:report.scanned,skipped:report.skipped,compressed:report.compressed,
    events:report.events,threads:report.threads,durationMs:report.durationMs,issues:report.issues.reduce((n,i)=>n+i.count,0)},null,2));
}catch(error){console.error(startupFailure(error).message);process.exitCode=1;}
finally{await lock?.release();}
