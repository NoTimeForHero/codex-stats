import path from 'node:path';
import { collect } from './collector.js';
import { dataDir,loadSettings } from './config.js';
import { hash } from './parser.js';

const config=loadSettings();
const dir=path.join(dataDir(),'sources',hash(config.sourcePath));
const report=await collect(config.sourcePath,dir);
console.log(JSON.stringify({revision:report.revision,files:report.files,scanned:report.scanned,skipped:report.skipped,compressed:report.compressed,
  events:report.events,threads:report.threads,durationMs:report.durationMs,issues:report.issues.reduce((n,i)=>n+i.count,0)},null,2));
