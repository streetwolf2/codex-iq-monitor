// Live integration check for the auto-login feature. Run with Electron:
//   electron scripts/auto-login-check.mjs "<credential>" 19529 "<result.json>"
import { app } from 'electron';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { CockpitOAuth } from '../backend/cockpit-oauth.mjs';
import { LoginBrowser } from '../electron/login-browser.mjs';
import { runAutoLogin } from '../backend/auto-login.mjs';

const credentialArg = process.argv[2] || '';
const credential = credentialArg.startsWith('@') ? readFileSync(credentialArg.slice(1), 'utf8').trim() : credentialArg;
const port = Number(process.argv[3] || 19529);
const output = process.argv[4] || 'auto-login-result.json';
const progressLog = output.replace(/\.json$/, '') + '.log';
const debugLog = output.replace(/\.json$/, '') + '.debug.jsonl';
writeFileSync(progressLog, ''); writeFileSync(debugLog, '');
app.commandLine.appendSwitch('remote-debugging-port', '9333');
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
app.on('window-all-closed', () => { /* keep running until the flow settles */ });
const write = (file, line) => { try { appendFileSync(file, line + '\n'); } catch { /* ignore */ } };
process.on('uncaughtException', error => write(progressLog, 'UNCAUGHT ' + (error?.stack || error)));
process.on('unhandledRejection', error => write(progressLog, 'UNHANDLED ' + (error?.stack || error)));
app.on('render-process-gone', (_event, _contents, details) => write(progressLog, 'RENDER-GONE ' + JSON.stringify(details)));
app.on('child-process-gone', (_event, details) => write(progressLog, 'CHILD-GONE ' + JSON.stringify(details)));
app.on('before-quit', () => write(progressLog, 'BEFORE-QUIT'));
app.on('will-quit', () => write(progressLog, 'WILL-QUIT'));
const finish = () => { write(progressLog, 'FINISH'); try { app.quit(); } catch { process.exit(0); } };
setTimeout(() => { write(progressLog, 'hard timeout'); finish(); }, 13 * 60 * 1000).unref();
app.whenReady().then(async () => {
  const events = [];
  try {
    const result = await runAutoLogin({
      credential,
      cockpit: new CockpitOAuth(port),
      browser: new LoginBrowser(),
      onProgress: event => {
        events.push(event);
        write(progressLog, `[${new Date(event.at).toISOString()}] ${event.phase} ${event.message}`);
        console.log(`[${event.phase}] ${event.message}`);
      },
      debug: entry => write(debugLog, JSON.stringify(entry)),
    });
    writeFileSync(output, JSON.stringify({ ok: true, result, events }, null, 2));
  } catch (error) {
    write(progressLog, `FAILED ${String(error?.message || error)}`);
    writeFileSync(output, JSON.stringify({ ok: false, error: String(error?.message || error), events }, null, 2));
  } finally {
    finish();
  }
});
