import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { validateConfig } from './config.mjs';

export function monitorProfilePath(userProfile) {
  // MSIX launchers virtualize AppData. User-profile data outside AppData is shared
  // by both Explorer launches and children of packaged applications.
  return path.join(userProfile, '.codex-iq-monitor');
}

function configuredProfile(directory) {
  const filename=path.join(directory,'monitor.sqlite3');
  if(!existsSync(filename))return false;
  let db;
  try {
    db=new DatabaseSync(filename,{readOnly:true});
    const row=db.prepare('SELECT value FROM settings WHERE id=1').get();
    if(!row)return false;
    validateConfig(JSON.parse(row.value));
    return db.prepare('PRAGMA integrity_check').get().integrity_check==='ok';
  } catch {return false;}
  finally {db?.close();}
}

export async function migrateMonitorProfile(target, candidates) {
  mkdirSync(target,{recursive:true});
  const destination=path.join(target,'monitor.sqlite3');
  // Never overwrite a profile that has already been created, including an empty one.
  if(existsSync(destination))return null;
  const source=candidates.find(configuredProfile);
  if(!source)return null;
  let db;
  try {
    db=new DatabaseSync(path.join(source,'monitor.sqlite3'),{readOnly:true});
    await backup(db,destination);
    // safeStorage requires the original profile's encryption context.
    const localState=path.join(source,'Local State');
    if(existsSync(localState)&&!existsSync(path.join(target,'Local State')))copyFileSync(localState,path.join(target,'Local State'));
    const backupDirectory=path.join(target,'backups');mkdirSync(backupDirectory,{recursive:true});
    copyFileSync(destination,path.join(backupDirectory,'profile-migration.sqlite3'));
    return source;
  } finally {db?.close();}
}

export function legacyMonitorProfiles(userProfile, roaming) {
  const candidates=[path.join(roaming,'codex-iq-monitor')];
  const packages=path.join(userProfile,'AppData','Local','Packages');
  if(existsSync(packages))for(const entry of readdirSync(packages)){
    if(entry.startsWith('OpenAI.Codex_'))candidates.push(path.join(packages,entry,'LocalCache','Roaming','codex-iq-monitor'));
  }
  return candidates;
}
