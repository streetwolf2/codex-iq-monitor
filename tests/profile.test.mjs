import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MonitorStore } from '../backend/store.mjs';
import { defaultConfig } from '../backend/config.mjs';
import { monitorProfilePath,migrateMonitorProfile,legacyMonitorProfiles } from '../backend/profile.mjs';

test('desktop and packaged launches use one non-virtualized profile and recover packaged legacy data',async()=>{
  const user=mkdtempSync(path.join(os.tmpdir(),'iq-profile-')),roaming=path.join(user,'AppData','Roaming');
  const empty=path.join(roaming,'codex-iq-monitor');let store=new MonitorStore(empty);store.close();
  const source=path.join(user,'AppData','Local','Packages','OpenAI.Codex_test','LocalCache','Roaming','codex-iq-monitor');
  store=new MonitorStore(source);store.saveConfig({...defaultConfig(),accountIds:['retained'],model:'retained-model'});
  store.saveRun({id:'retained-run',accountId:'retained',finishedAt:123,questions:[]},{accountId:'retained'});
  store.db.exec('CREATE TABLE notification_secret(id INTEGER PRIMARY KEY,value BLOB);');
  store.db.prepare('INSERT INTO notification_secret VALUES(1,?)').run(Buffer.from('encrypted'));
  store.close();writeFileSync(path.join(source,'Local State'),'encryption-context');
  const target=monitorProfilePath(user);assert.equal(target,path.join(user,'.codex-iq-monitor'));
  assert.equal(await migrateMonitorProfile(target,legacyMonitorProfiles(user,roaming)),source);
  store=new MonitorStore(target);assert.equal(store.loadConfig().model,'retained-model');assert.equal(store.history().items[0].id,'retained-run');
  assert.equal(Buffer.from(store.db.prepare('SELECT value FROM notification_secret').get().value).toString(),'encrypted');
  store.saveConfig({...store.loadConfig(),model:'updated'});store.close();
  assert.equal(readFileSync(path.join(target,'Local State'),'utf8'),'encryption-context');
  assert.equal(await migrateMonitorProfile(target,[source]),null);
  store=new MonitorStore(target);assert.equal(store.loadConfig().model,'updated');store.close();
});
