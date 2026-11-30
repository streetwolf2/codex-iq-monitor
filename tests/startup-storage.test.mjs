import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MonitorStore } from '../backend/store.mjs';
import { defaultConfig } from '../backend/config.mjs';

test('startup preserves saved settings and history when an empty WAL overlays a healthy main file', () => {
  const directory=mkdtempSync(path.join(os.tmpdir(),'iq-startup-'));
  let store=new MonitorStore(directory);
  const config={...defaultConfig(),accountIds:['retained'],model:'retained-model',intervalSeconds:900};
  store.saveConfig(config);
  store.saveRun({id:'retained-run',accountId:'retained',finishedAt:123,model:config.model,effort:config.effort,questions:[]},{accountId:'retained'});
  store.close();
  const donor=path.join(directory,'empty-donor.sqlite3'),db=new DatabaseSync(donor);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL);');
  const overlay=readFileSync(donor+'-wal');db.close();
  writeFileSync(path.join(directory,'monitor.sqlite3-wal'),overlay);
  store=new MonitorStore(directory);
  try {
    assert.equal(store.loadConfig().model,'retained-model');
    assert.equal(store.history().items[0]?.id,'retained-run');
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.ok(readdirSync(path.join(directory,'backups')).some(name=>name.startsWith('startup-recovery-')));
  } finally {store.close();}
});

test('valid WAL configuration updates and SMTP ciphertext survive migration and repeated starts', () => {
  const directory=mkdtempSync(path.join(os.tmpdir(),'iq-startup-valid-'));
  let store=new MonitorStore(directory);
  store.saveConfig({...defaultConfig(),model:'old-model'});
  store.db.exec('CREATE TABLE notification_secret (id INTEGER PRIMARY KEY,scope TEXT,value BLOB);');
  store.db.prepare('INSERT INTO notification_secret VALUES(1,?,?)').run('mock-scope',Buffer.from('mock-encrypted-bytes'));
  store.close();
  const filename=path.join(directory,'monitor.sqlite3');const db=new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  const next={...defaultConfig(),model:'new-model',accountIds:['one']};
  db.prepare('UPDATE settings SET value=? WHERE id=1').run(JSON.stringify(next));
  const wal=readFileSync(filename+'-wal'),main=readFileSync(filename);db.close();
  writeFileSync(filename,main);writeFileSync(filename+'-wal',wal);
  for(let i=0;i<3;i++){
    store=new MonitorStore(directory);
    assert.equal(store.loadConfig().model,'new-model');
    assert.deepEqual(store.loadConfig().accountIds,['one']);
    assert.equal(Buffer.from(store.db.prepare('SELECT value FROM notification_secret WHERE id=1').get().value).toString(),'mock-encrypted-bytes');
    assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
    store.close();assert.equal(existsSync(filename+'-wal'),false);
  }
  assert.equal(existsSync(path.join(directory,'backups')),false);
});

test('new profiles remain empty and invalid saved settings are retained for diagnosis', () => {
  const directory=mkdtempSync(path.join(os.tmpdir(),'iq-startup-empty-'));
  let store=new MonitorStore(directory);
  assert.equal(store.loadConfig().accountIds.length,0);
  store.db.prepare('INSERT INTO settings VALUES(1,?)').run('{invalid');store.close();
  const filename=path.join(directory,'monitor.sqlite3'),db=new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE test_marker (value TEXT);');
  const wal=readFileSync(filename+'-wal'),main=readFileSync(filename);db.close();writeFileSync(filename,main);writeFileSync(filename+'-wal',wal);
  store=new MonitorStore(directory);assert.throws(()=>store.loadConfig());
  assert.equal(store.db.prepare('SELECT value FROM settings WHERE id=1').get().value,'{invalid');store.close();
  assert.equal(existsSync(path.join(directory,'backups')),false);
});
