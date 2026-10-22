import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DateTime } from 'luxon';
import type { Settings } from '../shared/types.js';

export const defaultSource = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
export const dataDir = () => path.resolve(process.env.CODEX_STATS_DATA_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'CodexStats'));
export function loadSettings(dir = dataDir()): Settings {
  fs.mkdirSync(dir, { recursive: true });
  let saved: Partial<Settings> = {};
  if (fs.existsSync(path.join(dir, 'settings.json'))) saved = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  return { sourcePath: defaultSource(), timezone: 'Europe/Moscow', aliases: {}, ...saved };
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
  return { sourcePath: path.resolve(s.sourcePath), timezone: s.timezone, aliases: { ...s.aliases } };
}
export function saveSettings(settings: Settings, dir = dataDir()) {
  fs.writeFileSync(path.join(dir, 'settings.json.tmp'), JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.renameSync(path.join(dir, 'settings.json.tmp'), path.join(dir, 'settings.json'));
}
