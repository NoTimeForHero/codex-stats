import { execFile } from 'node:child_process';
import path from 'node:path';
import type { WslSource } from '../shared/types.js';
import { catalogFromMetadata, type Catalog, type CatalogMetadata } from './source.js';

export type { WslSource } from '../shared/types.js';
export function validWslDistro(value:unknown):value is string {
  return typeof value==='string' && /^[\p{L}\p{N}][\p{L}\p{N} _().-]{0,127}$/u.test(value) && !value.includes('..') && !/[ .]$/.test(value);
}
function linuxPath(value:string):string {
  if (!value.startsWith('/') || /[\\:\x00-\x1f]/.test(value) || value.split('/').some(p=>p==='..'||p==='.') || value.length>4096)
    throw new Error('Укажите абсолютный Linux-путь без переходов между папками');
  return path.posix.normalize(value);
}
export function wslPath(distro:string,value:string):string {
  if(!validWslDistro(distro))throw new Error('Некорректное имя дистрибутива WSL');
  const absolute=linuxPath(value),drive=absolute.match(/^\/mnt\/([a-z])(?:\/|$)/i);
  if(drive)return path.win32.normalize(`${drive[1].toUpperCase()}:\\${absolute.slice(drive[0].length).replace(/\//g,'\\')}`);
  return `\\\\wsl.localhost\\${distro}${absolute==='/'?'\\':absolute.replace(/\//g,'\\')}`;
}

function runWsl(args:string[],metadata=false):Promise<Buffer> {
  return new Promise((resolve,reject)=>{
    execFile('wsl.exe',args,{encoding:'buffer',shell:false,windowsHide:true,timeout:metadata?30_000:5_000,maxBuffer:metadata?32*1024*1024:1024*1024},(error,stdout)=>{
      if(error){const safe=new Error(metadata?'Не удалось прочитать метаданные WSL':'Не удалось получить список WSL');Object.assign(safe,{code:error.code});reject(safe);}
      else resolve(stdout);
    });
  });
}
function distroNames(output:Buffer):string[] {
  const encoding=output.includes(0)||output[0]===0xff&&output[1]===0xfe?'utf16le':'utf8';
  return output.toString(encoding).replace(/^\uFEFF/,'').replace(/\0/g,'').split(/\r?\n/).map(v=>v.trim())
    .filter(v=>validWslDistro(v)&&!v.toLowerCase().startsWith('docker-desktop'));
}
export async function discoverWsl():Promise<{distro:string;running:boolean}[]> {
  try {
    const [all,running]=await Promise.all([runWsl(['--list','--quiet']),runWsl(['--list','--quiet','--running'])]);
    const active=new Set(distroNames(running).map(v=>v.toLowerCase()));
    return [...new Set(distroNames(all))].map(distro=>({distro,running:active.has(distro.toLowerCase())}));
  } catch(error) {
    // Listing never starts a distro. Exit code 1 can also mean access denied,
    // so only a missing executable is safely treated as an absent installation.
    if((error as {code?:unknown}).code==='ENOENT')return [];
    throw error;
  }
}

// This fixed helper reads selected metadata only. It never opens auth/config,
// copies databases or journals, or prints SQLite errors/tracebacks to stdout.
const metadataHelper=String.raw`
import json, os, pathlib, re, sqlite3, sys

def connect(file):
    db=sqlite3.connect(pathlib.Path(file).resolve().as_uri()+'?mode=ro', uri=True, timeout=2)
    try:
        db.row_factory=sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        return db
    except Exception:
        db.close()
        raise

def rows(db,sql):
    return [dict(row) for row in db.execute(sql)]

def present(db,table):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",(table,)).fetchone() is not None

def find(root,prefix,table):
    candidates=[]
    for name in os.listdir(root):
        match=re.fullmatch(re.escape(prefix)+r'_(\d+)\.sqlite',name)
        if match: candidates.append((int(match.group(1)),os.path.join(root,name)))
    for _,file in sorted(candidates,reverse=True):
        db=None
        try:
            db=connect(file)
            if present(db,table): return file
        except Exception: pass
        finally:
            if db is not None: db.close()
    return None

def read(root):
    result={'threads':[],'projects':[],'parents':[],'turns':[],'dates':[],'issues':[],'remoteThreads':[]}
    state=find(root,'state','threads')
    if state:
        db=connect(state)
        try:
            if present(db,'projects'): result['projects']=rows(db,'SELECT id,name FROM projects')
            allowed=['id','title','name','created_at','created_at_ms','updated_at','recency_at','rollout_path','originator','source','thread_source','model_provider','model','project_id','cwd','archived','tokens_used','creator_account_id']
            columns={row['name'] for row in db.execute('PRAGMA table_info(threads)')}
            selected=[name for name in allowed if name in columns]
            if 'id' not in selected: raise ValueError('unsupported')
            order='created_at_ms' if 'created_at_ms' in columns else 'created_at' if 'created_at' in columns else 'id'
            result['threads']=rows(db,'SELECT '+','.join(selected)+' FROM threads ORDER BY '+order+' ASC')
            if present(db,'thread_spawn_edges'): result['parents']=rows(db,'SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges')
        except Exception: result['issues'].append('state_schema_unsupported')
        finally: db.close()
    else: result['issues'].append('state_db_missing')
    history=find(root,'thread_history','thread_turns')
    if history:
        db=connect(history)
        try:
            result['turns']=rows(db,'SELECT thread_id,turn_id,status,started_at,completed_at,duration_ms FROM thread_turns')
            result['dates']=rows(db,"SELECT thread_id,MAX(COALESCE(completed_at_ms,created_at_ms)) AS at FROM thread_items WHERE item_type IN ('userMessage','agentMessage') GROUP BY thread_id")
        except Exception: result['issues'].append('history_schema_unsupported')
        finally: db.close()
    return result

try:
    requested=json.loads(sys.argv[1]).get('root')
    default_root=os.path.abspath(os.path.expanduser('~/.codex'))
    root=os.path.abspath(requested if requested else default_root)
    if not os.path.isdir(root): raise ValueError('unavailable')
    print(json.dumps({'root':root,'defaultRoot':default_root,'metadata':read(root)},ensure_ascii=True,separators=(',',':')))
except Exception:
    print(json.dumps({'error':'wsl_source_unavailable'}))
`;

export async function readWslSource(source:WslSource):Promise<{root:string;defaultRoot?:string;catalog:Catalog}> {
  if(!source||!validWslDistro(source.distro)||source.distro.toLowerCase().startsWith('docker-desktop'))throw new Error('Некорректное имя дистрибутива WSL');
  if(typeof source.path!=='string')throw new Error('Некорректный путь WSL');
  if(source.path)linuxPath(source.path);
  const running=(await discoverWsl()).find(v=>v.distro.toLowerCase()===source.distro.toLowerCase()&&v.running);
  if(!running)throw new Error('Дистрибутив WSL остановлен или недоступен; запустите его вручную');
  const output=await runWsl(['--distribution',running.distro,'--exec','/usr/bin/python3','-c',metadataHelper,JSON.stringify({root:source.path||null})],true);
  let parsed:{root?:unknown;defaultRoot?:unknown;metadata?:CatalogMetadata};
  try{parsed=JSON.parse(output.toString('utf8'));}catch{throw new Error('Неподдерживаемый ответ сборщика WSL');}
  if(typeof parsed.root!=='string'||!parsed.metadata||!['threads','projects','parents','turns','dates','issues'].every(k=>Array.isArray((parsed.metadata as any)[k])))
    throw new Error('Не удалось прочитать метаданные папки Codex в WSL');
  return {root:wslPath(running.distro,parsed.root),...(typeof parsed.defaultRoot==='string'?{defaultRoot:wslPath(running.distro,parsed.defaultRoot)}:{}),catalog:catalogFromMetadata(parsed.metadata,{
    mapPath:value=>wslPath(running.distro,value),projectScope:`wsl:${running.distro.toLowerCase()}:`,caseSensitivePaths:true,
  })};
}
