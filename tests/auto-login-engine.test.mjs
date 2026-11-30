import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LoginSecrets } from '../backend/login-secrets.mjs';
import { OAuthBroker } from '../backend/oauth-self.mjs';
import { AutoLoginManager, validateLoginSettings } from '../electron/auto-login-manager.mjs';
import { parseCredential } from '../backend/auto-login.mjs';

const encryption = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(`enc:${value}`, 'utf8'),
  decryptString: buffer => Buffer.from(buffer).toString('utf8').replace(/^enc:/, ''),
};
const cred = (email = 'a@example.com', url = '') => `${email}----pass-${email.length}----JBSWY3DPEHPK3PXP${url ? `----${url}` : ''}`;

test('LoginSecrets stores multiple encrypted credentials and failure state', () => {
  const db = new DatabaseSync(':memory:');
  const store = new LoginSecrets(db, encryption);
  store.upsert(cred('a@example.com'));
  store.upsert(cred('b@example.com', 'https://mail.example/show/b'));
  const rows = store.list();
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.email === 'b@example.com').hasPickupUrl, true);
  assert.equal(store.get('a@example.com'), cred('a@example.com'));
  store.recordFailure('a@example.com', { code: 'auth_failed', message: 'bad', cooldownMs: 60000, at: 1000 });
  const failed = store.list().find(row => row.email === 'a@example.com');
  assert.equal(failed.failCount, 1);
  assert.equal(failed.errorCode, 'auth_failed');
  assert.ok(failed.nextAttemptAt >= 61000);
  store.recordSuccess('a@example.com', 'codex_1', 2000);
  const ok = store.list().find(row => row.email === 'a@example.com');
  assert.equal(ok.failCount, 0);
  assert.equal(ok.accountId, 'codex_1');
  store.recordFailure('b@example.com', { code: 'banned', message: 'deactivated', at: 3000 });
  const banned = store.list().find(row => row.email === 'b@example.com');
  assert.equal(banned.enabled, false);
  store.setEnabled('b@example.com', true);
  const reenabled = store.list().find(row => row.email === 'b@example.com');
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.failCount, 0);
  assert.equal(reenabled.errorCode, null);
  store.remove('a@example.com');
  assert.equal(store.list().length, 1);
});

test('LoginSecrets migrates the legacy single credential row', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE login_credential (id INTEGER PRIMARY KEY, value BLOB NOT NULL, updated_at INTEGER NOT NULL)');
  const legacy = cred('legacy@example.com');
  db.prepare('INSERT INTO login_credential(id,value,updated_at) VALUES(1,?,?)').run(Buffer.from(`enc:${legacy}`), 1);
  const store = new LoginSecrets(db, encryption);
  assert.equal(store.has('legacy@example.com'), true);
  assert.equal(store.get('legacy@example.com'), legacy);
});

test('OAuthBroker routes concurrent callbacks by state', async () => {
  const broker = new OAuthBroker({ port: 0, sessionTimeoutMs: 5000 });
  const port = await broker.start();
  const first = broker.createSession();
  const second = broker.createSession();
  const firstCode = first.waitForCode();
  const secondCode = second.waitForCode();
  const reply = await fetch(`http://127.0.0.1:${port}/auth/callback?state=${encodeURIComponent(second.state)}&code=second-code`);
  assert.equal(reply.status, 200);
  await fetch(`http://127.0.0.1:${port}/auth/callback?state=${encodeURIComponent(first.state)}&code=first-code`);
  assert.deepEqual(await firstCode, { code: 'first-code', state: first.state });
  assert.deepEqual(await secondCode, { code: 'second-code', state: second.state });
  const bad = await fetch(`http://127.0.0.1:${port}/auth/callback?state=unknown&code=x`);
  assert.equal(bad.status, 400);
  await broker.stop();
});

function fakeStore(initial = []) {
  const rows = new Map();
  const write = (text) => {
    const parsed = parseCredential(text);
    rows.set(parsed.email.toLowerCase(), { email: parsed.email, text, enabled: true, hasPickupUrl: !!parsed.pickupUrl, accountId: null,
      failCount: 0, lastError: null, errorCode: null, nextAttemptAt: null, lastLoginAt: null });
  };
  initial.forEach(write);
  return {
    rows,
    list: () => [...rows.values()].map(row => ({ ...row })),
    get: email => rows.get(String(email).toLowerCase()).text,
    upsert: text => write(text),
    recordSuccess(email, accountId) { const row = rows.get(String(email).toLowerCase()); if (row) Object.assign(row, { accountId, lastLoginAt: Date.now(), failCount: 0, lastError: null, errorCode: null, nextAttemptAt: null }); },
    recordFailure(email, { code, message }) { const row = rows.get(String(email).toLowerCase()); if (!row) return; row.failCount++; row.errorCode = code; row.lastError = message; if (code === 'banned') row.enabled = false; },
    recordFailureCalled: true,
    remove(email) { rows.delete(String(email).toLowerCase()); },
    setEnabled(email, enabled) { rows.get(String(email).toLowerCase()).enabled = enabled; },
  };
}

function waitFor(predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeout) return reject(new Error('timeout'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('AutoLoginManager runs batch jobs with the configured concurrency', async () => {
  const store = fakeStore();
  let active = 0; let maxActive = 0;
  const manager = new AutoLoginManager({
    store, monitor: { refreshAccounts: async () => {}, notifyReauthFailure: () => {} },
    settings: { concurrency: 2, autoReauth: true, cooldownMinutes: 30, retryLimit: 5 }, saveSettings: () => {},
    cockpitPort: () => 9223, netFetch: null,
    createCockpit: () => ({ connect: async () => {}, addAccountWithToken: async tokens => ({ id: 'codex_1', email: tokens.email, plan_type: 'plus', quota: { hourly_percentage: 100, weekly_percentage: 50 }, usage_updated_at: 1 }) }),
    createBrowser: () => ({ run: async () => { active++; maxActive = Math.max(maxActive, active); await new Promise(resolve => setTimeout(resolve, 30)); active--; } }),
    exchange: async () => ({ id_token: 'id', access_token: 'access', refresh_token: 'refresh', email: 'batch@example.com' }),
    brokerFactory: () => ({ server: {}, start: async () => {}, stop: async () => {}, createSession: () => ({ authUrl: 'https://example.com', verifier: 'v', redirectUri: 'http://localhost:1455/auth/callback', waitForCode: async () => ({ code: 'c' }) }) }),
  });
  const result = manager.startBatch([cred('a@example.com'), cred('b@example.com'), cred('c@example.com'), cred('d@example.com')].join('\n'), false);
  assert.equal(result.queued, 4);
  await waitFor(() => manager.state().jobs.length === 4 && manager.state().jobs.every(job => job.status === 'success'));
  assert.equal(maxActive, 2);
  assert.equal(manager.state().jobs.filter(job => job.status === 'success').length, 4);
});

test('AutoLoginManager asks for an email code and resumes the job', async () => {
  const store = fakeStore([cred('need@example.com')]);
  let answer = null;
  const manager = new AutoLoginManager({
    store, monitor: { refreshAccounts: async () => {}, notifyReauthFailure: () => {} },
    settings: { concurrency: 1, autoReauth: true, cooldownMinutes: 30, retryLimit: 5 }, saveSettings: () => {},
    cockpitPort: () => 9223, netFetch: null,
    createCockpit: () => ({ connect: async () => {}, addAccountWithToken: async tokens => ({ id: 'codex_2', email: tokens.email, plan_type: 'plus', quota: {}, usage_updated_at: 1 }) }),
    createBrowser: () => ({ run: async options => { answer = await options.requestEmailCode({ email: 'need@example.com', hasPickupUrl: false, reason: '需要邮箱验证码' }); } }),
    exchange: async () => ({ id_token: 'id', access_token: 'access', refresh_token: 'refresh', email: 'need@example.com' }),
    brokerFactory: () => ({ server: {}, start: async () => {}, stop: async () => {}, createSession: () => ({ authUrl: 'https://example.com', verifier: 'v', redirectUri: 'http://localhost:1455/auth/callback', waitForCode: async () => ({ code: 'c' }) }) }),
  });
  manager.startSaved('need@example.com');
  await waitFor(() => manager.state().pending.length === 1);
  manager.provideEmailCode({ email: 'need@example.com', code: '123456' });
  await waitFor(() => manager.state().jobs[0]?.status === 'success');
  assert.deepEqual(answer, { code: '123456', url: '' });
});

test('AutoLoginManager notifies on a banned re-authorization', async () => {
  const store = fakeStore([cred('ban@example.com')]);
  const notices = [];
  const manager = new AutoLoginManager({
    store, monitor: { refreshAccounts: async () => {}, notifyReauthFailure: payload => notices.push(payload) },
    settings: { concurrency: 1, autoReauth: true, cooldownMinutes: 30, retryLimit: 5 }, saveSettings: () => {},
    cockpitPort: () => 9223, netFetch: null,
    createCockpit: () => ({ connect: async () => {}, addAccountWithToken: async () => { throw new Error('unused'); } }),
    createBrowser: () => ({ run: async () => { throw new Error('Your account has been deactivated'); } }),
    exchange: async () => ({ id_token: 'id', access_token: 'access', refresh_token: 'refresh', email: 'ban@example.com' }),
    brokerFactory: () => ({ server: {}, start: async () => {}, stop: async () => {}, createSession: () => ({ authUrl: 'https://example.com', verifier: 'v', redirectUri: 'http://localhost:1455/auth/callback', waitForCode: async () => ({ code: 'c' }) }) }),
  });
  manager.reauth('ban@example.com');
  await waitFor(() => manager.state().jobs[0]?.status === 'failed');
  assert.equal(manager.state().jobs[0].errorCode, 'banned');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].errorCode, 'banned');
  assert.equal(store.rows.get('ban@example.com').enabled, false);
});

test('AutoLoginManager scans expired accounts and honors cooldown, grace and disabled rows', () => {
  const store = fakeStore([cred('expired@example.com'), cred('cool@example.com'), cred('recent@example.com'), cred('quota@example.com')]);
  const manager = new AutoLoginManager({
    store, monitor: { refreshAccounts: async () => {}, notifyReauthFailure: () => {} },
    settings: { concurrency: 1, autoReauth: true, cooldownMinutes: 30, retryLimit: 5 }, saveSettings: () => {},
    cockpitPort: () => 9223, netFetch: null,
    createCockpit: () => ({ connect: async () => {} }), createBrowser: () => ({}),
  });
  manager.pump = () => {};
  const expired = { email: 'expired@example.com', available: false, unavailable: '授权已过期，请在 Cockpit 中更新授权后刷新账号' };
  assert.equal(manager.scan([expired]), 1);
  assert.equal(manager.state().jobs[0].reason, 'reauth');
  assert.equal(manager.scan([expired]), 0);
  store.rows.get('cool@example.com').nextAttemptAt = Date.now() + 60000;
  assert.equal(manager.scan([{ ...expired, email: 'cool@example.com' }]), 0);
  store.rows.get('cool@example.com').nextAttemptAt = 0;
  store.rows.get('cool@example.com').enabled = false;
  assert.equal(manager.scan([{ ...expired, email: 'cool@example.com' }]), 0);
  assert.equal(manager.scan([{ ...expired, available: true }]), 0);
  // A quota endpoint 401 or an unconfirmed subscription expiry is not lost authorization.
  assert.equal(manager.scan([{ email: 'quota@example.com', available: true, quotaError: '额度查询失败（HTTP 401）' }]), 0);
  // Do not reauth again shortly after a successful login, even if the snapshot is stale.
  store.rows.get('recent@example.com').lastLoginAt = Date.now();
  assert.equal(manager.scan([{ ...expired, email: 'recent@example.com' }]), 0);
});

test('validateLoginSettings bounds concurrency and cooldown', () => {
  assert.equal(validateLoginSettings({}).concurrency, 2);
  assert.throws(() => validateLoginSettings({ concurrency: 0 }), /并发数/);
  assert.throws(() => validateLoginSettings({ cooldownMinutes: 1 }), /重试间隔/);
});
