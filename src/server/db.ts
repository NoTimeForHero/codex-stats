import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export function openIndex(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'index.sqlite'));
  try {
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS event_thread ON events(thread_id);
    CREATE INDEX IF NOT EXISTS event_at ON events(at);
    CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER, mtime REAL, birth REAL, head TEXT, offset INTEGER, state TEXT NOT NULL, issues TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS occurrences (file_path TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(file_path, event_id));
    CREATE TABLE IF NOT EXISTS issues (code TEXT NOT NULL, thread_id TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(code,thread_id));
  `);
  return db;
  } catch(error) { db.close(); throw error; }
}
export function openSource(file: string) {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2000 });
  try { db.pragma('query_only = ON'); return db; }
  catch(error) { db.close(); throw error; }
}
export function findDatabase(root: string, prefix: string, table: string): string | null {
  if (!fs.existsSync(root)) return null;
  const files = fs.readdirSync(root).filter(n => new RegExp(`^${prefix}_\\d+\\.sqlite$`).test(n)).sort((a,b) => Number(b.match(/_(\d+)/)?.[1]) - Number(a.match(/_(\d+)/)?.[1]));
  for (const name of files) {
    const file = path.join(root, name);
    let db:ReturnType<typeof openSource>|undefined;
    try {
      db=openSource(file);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return file;
    } catch { /* A locked or incomplete newer database must not hide an older readable schema. */ }
    finally { db?.close(); }
  }
  return null;
}
