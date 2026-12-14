import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DateTime } from 'luxon';
import { discounts, type DiscountOverrides } from '../shared/discounts.js';
import type { Settings } from '../shared/types.js';
import { validWslDistro } from './wsl.js';

export const defaultSource = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
export const dataDir = () => path.resolve(process.env.CODEX_STATS_DATA_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'CodexStats'));
function discountOverrides(value: unknown = {}, strict = false): DiscountOverrides {
  const result: DiscountOverrides = Object.fromEntries(discounts.map(rule => [rule.id, null]));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (strict) throw new Error('Неверные настройки скидок');
    return result;
  }
  for (const [id, state] of Object.entries(value)) {
    if (Object.hasOwn(result, id) && (state === null || typeof state === 'boolean')) result[id] = state;
    else if (strict) throw new Error('Неверная скидка или её состояние');
  }
  return result;
}
export function loadSettings(dir = dataDir()): Settings {
  fs.mkdirSync(dir, { recursive: true });
  let saved: Partial<Settings> = {};
  if (fs.existsSync(path.join(dir, 'settings.json'))) saved = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  return {
    sourcePath: defaultSource(), timezone: 'Europe/Moscow', aliases: {}, includeCli: true, wsl: { enabled: true, sources: [] },
    ...saved, discounts: discountOverrides(saved.discounts), showDiscountsOnOverview: saved.showDiscountsOnOverview === true,
  };
}
export function validateSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object') throw new Error('Настройки должны быть объектом');
  const s = raw as Settings;
  if (typeof s.sourcePath !== 'string' || !path.isAbsolute(s.sourcePath) || !fs.statSync(s.sourcePath).isDirectory()) throw new Error('Укажите существующую абсолютную папку Codex');
  if (typeof s.timezone !== 'string' || !s.timezone || s.timezone.length > 100 || !DateTime.now().setZone(s.timezone).isValid) throw new Error('Неизвестный часовой пояс');
  // Luxon also accepts aliases/fixed-offset strings that browser Intl formatters
  // reject. Both layers must agree before persisting a user-supplied zone.
  try { new Intl.DateTimeFormat('ru', { timeZone: s.timezone }).format(); }
  catch { throw new Error('Укажите поддерживаемый часовой пояс IANA'); }
  if (!s.aliases || typeof s.aliases !== 'object' || Array.isArray(s.aliases) || Object.entries(s.aliases).some(([k,v]) => !k || typeof v !== 'string' || !v || k.length > 150 || v.length > 150)) throw new Error('Неверная таблица алиасов');
  if (s.includeCli !== undefined && typeof s.includeCli !== 'boolean') throw new Error('Неверная настройка учёта Codex CLI');
  if (s.showDiscountsOnOverview !== undefined && typeof s.showDiscountsOnOverview !== 'boolean') throw new Error('Неверный режим скидок в обзоре');
  const wsl=s.wsl ?? {enabled:true,sources:[]};
  if (!wsl || typeof wsl.enabled!=='boolean' || !Array.isArray(wsl.sources) || wsl.sources.length>16) throw new Error('Неверные настройки WSL');
  const seen=new Set<string>();
  for(const source of wsl.sources){
    if(!source || !validWslDistro(source.distro) || source.distro.toLowerCase().startsWith('docker-desktop') || typeof source.path!=='string' || source.path.length>1000 || (source.path!=='' && (!source.path.startsWith('/') || source.path.split('/').some(p=>p==='..'||p==='.') || /[\x00-\x1f\\:]/.test(source.path)))) throw new Error('Укажите имя дистрибутива и абсолютную Linux-папку Codex');
    const key=source.distro.toLowerCase()+':'+(source.path?path.posix.normalize(source.path).replace(/\/$/,'')||'/':'');
    if(seen.has(key))throw new Error('Источник WSL указан дважды');seen.add(key);
  }
  return {
    sourcePath: path.resolve(s.sourcePath), timezone: s.timezone, aliases: { ...s.aliases },
    discounts: discountOverrides(s.discounts, true), showDiscountsOnOverview: s.showDiscountsOnOverview,
    includeCli: s.includeCli ?? true,
    wsl:{enabled:wsl.enabled,sources:wsl.sources.map(s=>({...s,path:s.path?path.posix.normalize(s.path).replace(/\/$/,'')||'/':''}))},
  };
}
export function saveSettings(settings: Settings, dir = dataDir()) {
  fs.writeFileSync(path.join(dir, 'settings.json.tmp'), JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.renameSync(path.join(dir, 'settings.json.tmp'), path.join(dir, 'settings.json'));
}
