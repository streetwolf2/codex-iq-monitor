import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, copyFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateConfig } from './config.mjs';

function savedConfiguration(filename, checkIntegrity = false) {
  let db;
  try {
    // A writable connection could checkpoint the suspect WAL on close.
    db = new DatabaseSync(filename, { readOnly: true });
    const row = db.prepare('SELECT value FROM settings WHERE id=1').get();
    if (!row) return false;
    if (!checkIntegrity) return true;
    validateConfig(JSON.parse(row.value));
    return db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok';
  } catch { return false; }
  finally { db?.close(); }
}

export function openMonitorDatabase(directory) {
  const filename = path.join(directory, 'monitor.sqlite3');
  // First-time installations and valid committed WALs need no restoration.
  // Recovery is restricted to a missing settings row, with a healthy retained main file.
  if (existsSync(filename) && existsSync(filename + '-wal') && !savedConfiguration(filename)) {
    const incident = path.join(directory, 'backups', `startup-recovery-${Date.now()}-${randomUUID()}`);
    mkdirSync(incident, { recursive: true });
    const retained = path.join(incident, 'retained-main.sqlite3');
    copyFileSync(filename, retained);
    if (savedConfiguration(retained, true)) {
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(filename + suffix)) renameSync(filename + suffix, path.join(incident, 'monitor.sqlite3' + suffix));
      }
      copyFileSync(retained, filename);
    }
  }
  const db = new DatabaseSync(filename);
  try {
    // The desktop backend has a single writer. Committed data stays in the main file;
    // restart never depends on a leftover WAL belonging to another file snapshot.
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
    return db;
  } catch (error) { db.close(); throw error; }
}
