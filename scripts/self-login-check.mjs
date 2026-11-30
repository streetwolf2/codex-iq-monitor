import { app, net } from 'electron';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { LoginBrowser } from '../electron/login-browser.mjs';
import { OAuthBroker, exchangeCode } from '../backend/oauth-self.mjs';
import { CockpitOAuth } from '../backend/cockpit-oauth.mjs';
import { parseCredential } from '../backend/auto-login.mjs';

const logFile = 'self-check.log';
writeFileSync(logFile, '');
const log = line => { try { appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`); } catch { /* ignore */ } };
const credential = readFileSync(process.argv[2], 'utf8').trim();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  let broker;
  try {
    const parsed = parseCredential(credential);
    log(`start ${parsed.email}`);
    const cockpit = new CockpitOAuth(9223);
    await cockpit.connect();
    log('cockpit connected');
    broker = new OAuthBroker({ port: 1455, fetchImpl: (url, options) => net.fetch(url, options) });
    const port = await broker.start();
    log('broker ' + port);
    const session = broker.createSession();
    log('authUrl ' + session.authUrl.slice(0, 160));
    const browser = new LoginBrowser();
    await browser.run({
      authUrl: session.authUrl, email: parsed.email, password: parsed.password,
      totpSecret: parsed.totpSecret, pickupUrl: parsed.pickupUrl, debug: entry => log('debug ' + JSON.stringify(entry)),
      requestEmailCode: async () => { throw new Error('测试脚本不提供邮箱验证码'); },
    });
    log('browser done');
    const { code } = await session.waitForCode();
    log('callback code ' + code.slice(0, 12));
    const tokens = await exchangeCode({ code, verifier: session.verifier, redirectUri: session.redirectUri, fetchImpl: (url, options) => net.fetch(url, options) });
    log('tokens ' + tokens.email);
    const account = await cockpit.addAccountWithToken(tokens);
    log('SUCCESS ' + account.email + ' ' + account.plan_type);
  } catch (error) {
    log('FAILED ' + (error?.stack || error));
  } finally {
    try { await broker?.stop(); } catch { /* ignore */ }
    app.quit();
  }
});
