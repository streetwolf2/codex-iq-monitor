// Run with ELECTRON_RUN_AS_NODE=1 to check the actual packaged runtime's backend.
import { MonitorStore } from '../backend/store.mjs';
import { Monitor } from '../backend/monitor.mjs';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const store = new MonitorStore(await mkdtemp(path.join(os.tmpdir(), 'iq-electron-')));
const monitor = new Monitor(store);
const state = await monitor.getState();
if (state.config.enabled || monitor.running.size) throw new Error('Unexpected auto detection');
console.log(JSON.stringify({ node: process.versions.node, electron: process.versions.electron, accountCount: state.accounts.length,
  sourceReadable: !state.sourceError, configEnabled: state.config.enabled, credentialFieldsExposed: JSON.stringify(state).includes('access_token') }));
await monitor.shutdown();
