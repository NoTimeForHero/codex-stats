import { collectSources, readSources } from './sources.js';
import { dataDir,loadSettings } from './config.js';

const config=loadSettings();
await collectSources(config,dataDir());
const report=readSources(dataDir(),config).report!;
console.log(JSON.stringify({revision:report.revision,files:report.files,scanned:report.scanned,skipped:report.skipped,compressed:report.compressed,
  events:report.events,threads:report.threads,durationMs:report.durationMs,issues:report.issues.reduce((n,i)=>n+i.count,0)},null,2));
