import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { listAccounts, readCredential, resolveSource, credentialAvailability } from '../backend/accounts.mjs';
import { defaultConfig, validateConfig, matchesAnswer, preparePrompt, evaluationKey, selectQuestions } from '../backend/config.mjs';
import { gradePelicanReply, SELECTABLE_SCORED_BENCHMARKS } from '../backend/cockpit-benchmark-bundle.mjs';
import { planLabel, cachedBalance } from '../backend/account-display.mjs';
import { parseBalance, queryBalance } from '../backend/balance.mjs';
import { selectedAccounts, usedPercent, balanceText, quotaExhausted, canDetect } from '../src/accountView.ts';
import { MonitorStore } from '../backend/store.mjs';
import { Monitor } from '../backend/monitor.mjs';
import { ResponsesDecoder, buildRequest, detectQuestion, redact } from '../backend/transport.mjs';
import { windowsProxy } from '../backend/proxy.mjs';
import { questionUsage, runUsage } from '../backend/usage.mjs';
import { parseQuota, quotaBlocked } from '../backend/quota.mjs';
import { defaultNotifications, validateNotifications, smtpScope } from '../backend/notification-config.mjs';
import { NotificationSecrets } from '../backend/notification-secrets.mjs';
import { poolMail, sendNotification, transitionEvent } from '../backend/notifications.mjs';
import nodemailer from 'nodemailer';

test('saved settings anchor the next run to account/model history, run overdue work and preserve other-model schedules', async () => {
  let current = 1000000, requests = 0;
  const monitor = await mockMonitor({ config: { accountIds: ['one'] }, dependencies: { now: () => current, detectQuestion: async () => { requests++; return { reply: '2' }; } } });
  await monitor.runNow(['one']); await idle(monitor); assert.equal(requests, 1);
  current += 100000;
  await monitor.saveConfig({ ...monitor.config, enabled: true, intervalSeconds: 600 });
  assert.equal(requests, 1); assert.equal(monitor.statuses.one.nextRunAt, 1600000);
  await monitor.saveConfig({ ...monitor.config, questions: [{ ...monitor.config.questions[0], expectedAnswer: '3' }] });
  assert.equal(requests, 1); assert.equal(monitor.statuses.one.nextRunAt, 1600000);
  current = 1599999; await monitor.tick(); assert.equal(requests, 1);
  current++; await monitor.tick(); await idle(monitor); assert.equal(requests, 2);
  await monitor.saveConfig({ ...monitor.config, intervalSeconds: 1200 }); assert.equal(monitor.statuses.one.nextRunAt, 2800000);
  await monitor.saveConfig({ ...monitor.config, model: 'another-model' }); await idle(monitor); assert.equal(requests, 3);
  current += 1000;
  await monitor.saveConfig({ ...monitor.config, model: 'gpt-6.1-sol' }); assert.equal(requests, 3); assert.equal(monitor.statuses.one.nextRunAt, 2800000);
  current = 2800001; await monitor.saveConfig({ ...monitor.config, privacy: true }); await idle(monitor); assert.equal(requests, 4);
  await monitor.shutdown();
});

test('interval-only edits keep in-flight same-evaluation requests and apply the new delay on completion', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; }); let current = 1000000;
  const monitor = await mockMonitor({ config: { enabled: true, accountIds: ['one'] }, dependencies: { now: () => current, detectQuestion: async () => { await gate; return { reply: '2' }; } } });
  await monitor.tick(); await new Promise(resolve => setTimeout(resolve, 5));
  const job = monitor.running.get('one');
  await monitor.saveConfig({ ...monitor.config, intervalSeconds: 600 }); assert.equal(job.controller.signal.aborted, false);
  current += 5000; release(); await idle(monitor); assert.equal(monitor.statuses.one.nextRunAt, current + 600000);
  assert.equal(monitor.store.history().items.length, 1); await monitor.shutdown();
});

const configuredMail = () => ({ ...defaultNotifications(), enabled: true, smtpHost: 'smtp.example.test', sender: 'sender@example.test', recipient: 'receiver@example.test' });
const memorySecrets = () => {
  const values = new Map(); return { available: () => true, has: scope => values.has(scope), get: scope => values.get(scope), set: (scope, value) => values.set(scope, value) };
};

test('notification validation blocks header injection and migrates legacy configs without storing plaintext auth', async () => {
  assert.equal(validateConfig({ ...defaultConfig(), notifications: undefined }).notifications.enabled, false);
  assert.throws(() => validateNotifications({ ...configuredMail(), recipient: 'bad@example.test\r\nBcc: attacker@example.test' }));
  assert.throws(() => validateNotifications({ ...configuredMail(), smtpHost: 'https://smtp.example.test/' }));
  assert.throws(() => validateNotifications({ ...configuredMail(), security: 'plain' }));
  const monitor = await mockMonitor({ dependencies: { notificationSecrets: memorySecrets() } });
  await assert.rejects(() => monitor.saveConfig({ ...monitor.config, notifications: configuredMail() }), /授权码/);
  await monitor.saveConfig({ ...monitor.config, notifications: configuredMail(), smtpPassword: 'fake-smtp-authorization' });
  assert.equal(monitor.snapshot().notificationStatus.hasPassword, true);
  assert.ok(!JSON.stringify(monitor.snapshot()).includes('fake-smtp-authorization'));
  assert.ok(!JSON.stringify(monitor.store.loadConfig()).includes('fake-smtp-authorization'));
  await assert.rejects(() => monitor.saveConfig({ ...monitor.config, notifications: { ...configuredMail(), sender: 'other@example.test' } }), /授权码/);
  await monitor.shutdown();
});

test('encrypted SMTP secret is bound to identity and never read out through public configuration', async () => {
  const store = new MonitorStore(await temporary());
  const cipher = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text.split('').reverse().join('')), decryptString: bytes => bytes.toString().split('').reverse().join('') };
  const vault = new NotificationSecrets(store.db, cipher); const scope = smtpScope(configuredMail());
  vault.set(scope, 'fake-authorization'); assert.equal(vault.has(scope), true); assert.equal(vault.get(scope), 'fake-authorization');
  assert.equal(vault.has('other-identity'), false); assert.throws(() => vault.get('other-identity'), /授权码/);
  assert.ok(!Buffer.from(store.db.prepare('SELECT value FROM notification_secret').get().value).toString().includes('fake-authorization'));
  const unavailable = new NotificationSecrets(store.db, { isEncryptionAvailable: () => false });
  assert.throws(() => unavailable.set(scope, 'fake-authorization'), /本地加密/); store.close();
});

test('notifications send only normal-to-degraded and recovered events, preserving IQ across errors and restarts', async () => {
  const sent = []; let reply = '2', fail = false;
  const secrets = memorySecrets(); secrets.set(smtpScope(configuredMail()), 'fake-authorization');
  const dependencies = { notificationSecrets: secrets, sendNotification: async (settings, password, message) => { sent.push({ settings, password, message }); return { messageId: 'mock' }; },
    detectQuestion: async () => { if (fail) throw new Error('network'); return { reply, usage: { input_tokens: 10, output_tokens: 20 } }; } };
  const monitor = await mockMonitor({ config: { accountIds: ['one'], notifications: configuredMail() }, dependencies });
  const run = async () => { await monitor.runNow(['one']); await idle(monitor); if (monitor.mailDrain) await monitor.mailDrain; };
  await run(); assert.equal(sent.length, 0);
  reply = '3'; await run(); assert.equal(sent.length, 1); assert.match(sent[0].message.subject, /降智/);
  assert.match(sent[0].message.html, /账号池/); assert.match(sent[0].message.html, /30/);
  await run(); assert.equal(sent.length, 1);
  reply = '2'; await run(); assert.equal(sent.length, 2); assert.match(sent[1].message.subject, /恢复/);
  fail = true; await run(); assert.equal(sent.length, 2);
  fail = false; await run(); assert.equal(sent.length, 3);
  assert.equal(monitor.store.db.prepare("SELECT COUNT(*) n FROM notifications WHERE state='sent'").get().n, 3);
  const sourceDir = monitor.sourceDir; await monitor.shutdown();
  const next = new Monitor(new MonitorStore(sourceDir), { ...dependencies, listAccounts: async () => ({ sourceDir, accounts: [{ id: 'one', name: 'One', available: true }], sourceError: null }), readCredential: async () => ({}) });
  await next.refreshAccounts(); await next.runNow(['one']); await idle(next); if (next.mailDrain) await next.mailDrain;
  assert.equal(sent.length, 3); await next.shutdown();
});

test('HTML pool reports escape content, omit unselected accounts and honor privacy', async () => {
  const monitor = await mockMonitor({ config: { accountIds: ['one'], notifications: configuredMail() } });
  const snapshot = monitor.snapshot(); snapshot.accounts[0].name = '<img src=x onerror=bad>'; snapshot.accounts[1].name = 'unselected-private';
  const mail = poolMail(snapshot, 'test'); assert.ok(mail.html.includes('&lt;img')); assert.ok(!mail.html.includes('<img src=x')); assert.ok(!mail.html.includes('unselected-private'));
  snapshot.config.privacy = true; assert.ok(!poolMail(snapshot, 'test').html.includes('&lt;img'));
  assert.equal(transitionEvent({ evaluationKey: 'old', verdict: 'normal' }, { evaluationKey: 'new', verdict: 'degraded' }, configuredMail()), null);
  await monitor.shutdown();
});

test('SMTP delivery builds HTML plus text and reports safe failures separately from IQ', async () => {
  let payload;
  await sendNotification(configuredMail(), 'fake-authorization', { subject: 'Test', text: 'plain', html: '<b>pool</b>' }, {
    createTransport: () => { const transport = nodemailer.createTransport({ jsonTransport: true }); const send = transport.sendMail.bind(transport); transport.sendMail = async data => { payload = JSON.parse((await send(data)).message); return { messageId: 'mock' }; }; return transport; },
  });
  assert.equal(payload.html, '<b>pool</b>'); assert.equal(payload.text, 'plain'); assert.equal(payload.to[0].address, 'receiver@example.test');
  await assert.rejects(() => sendNotification(configuredMail(), 'fake-authorization', { subject: 'Test' }, {
    createTransport: () => ({ sendMail: async () => { const error = new Error('credential=fake-authorization'); error.code = 'EAUTH'; throw error; }, close: () => {} }),
  }), error => error.message.includes('认证失败') && !error.message.includes('fake-authorization'));
  const secrets = memorySecrets(); secrets.set(smtpScope(configuredMail()), 'fake-authorization');
  const monitor = await mockMonitor({ config: { notifications: configuredMail() }, dependencies: { notificationSecrets: secrets, sendNotification: async () => { throw new Error('fake-authorization upstream-echo'); } } });
  await assert.rejects(() => monitor.testNotification(), /邮件发送失败/);
  assert.ok(!JSON.stringify(monitor.snapshot()).includes('fake-authorization'));
  assert.equal(monitor.store.history().items.length, 0); await monitor.shutdown();
});

test('live quota uses remaining percentage and blocks exhausted present windows', () => {
  const q = parseQuota({ rate_limit: { allowed: true, primary_window: { used_percent: 100 }, secondary_window: { used_percent: 47 } } });
  assert.equal(q.hourlyRemaining, 0); assert.equal(q.weeklyRemaining, 53); assert.equal(quotaBlocked({ kind: 'OAuth', ...q }), true);
  assert.equal(parseQuota({ rate_limit: { primary_window: { used_percent: 4 } } }).weeklyRemaining, null);
  assert.throws(() => parseQuota({ rate_limit: { primary_window: { used_percent: '100' } } }));
});

test('request preflight skips newly exhausted quota and live recovery replaces stale Cockpit cache', async () => {
  let remaining = 0, detected = 0;
  const monitor = await mockMonitor({ config: { accountIds: ['one'], enabled: false }, dependencies: {
    listAccounts: async () => ({ sourceDir: 'live-source', accounts: [{ id: 'one', name: 'One', kind: 'OAuth', available: true, hourlyRemaining: 95, weeklyRemaining: 90 }], sourceError: null }),
    queryQuota: async () => ({ hourlyRemaining: remaining, weeklyRemaining: 80, quotaAllowed: remaining > 0, quotaSource: 'live', quotaUpdatedAt: Date.now(), quotaError: null }),
    detectQuestion: async () => { detected++; return { reply: '2' }; },
  } });
  await monitor.runNow(['one']); await idle(monitor);
  assert.equal(detected, 0); assert.equal(monitor.accounts[0].hourlyRemaining, 0);
  assert.equal(monitor.store.history('one').items[0].errorCode, 'quota_exhausted');
  await monitor.refreshAccounts(); assert.equal(monitor.accounts[0].hourlyRemaining, 0);
  remaining = 50; await monitor.refreshQuotas(); await monitor.refreshAccounts();
  assert.equal(monitor.accounts[0].hourlyRemaining, 50);
  await monitor.runNow(['one']); await idle(monitor); assert.equal(detected, 1); await monitor.shutdown();
});

test('usage accepts Responses and Chat counters, counts subsets once and never estimates missing tokens', () => {
  const responses = questionUsage({ input_tokens: 111, output_tokens: 331, total_tokens: 442, input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 317 } });
  assert.equal(responses.totalTokens, 442); assert.equal(responses.cachedTokens, 10); assert.equal(responses.reasoningTokens, 317);
  assert.equal(questionUsage({ prompt_tokens: 10, completion_tokens: 20 }).totalTokens, 30);
  assert.equal(questionUsage({ total_tokens: 0 }).reportedRequests, 1);
  assert.equal(questionUsage({ input_tokens: 10 }).totalTokens, null);
  assert.equal(questionUsage({ input_tokens: '111', output_tokens: -1, total_tokens: NaN }).totalTokens, null);
  const partial = runUsage({ questions: [{ usage: { input_tokens: 10, output_tokens: 20 } }, {}] });
  assert.equal(partial.totalTokens, 30); assert.equal(partial.reportedRequests, 1); assert.equal(partial.unreportedRequests, 1);
});

test('exhausted 5-hour OAuth quota stays visible but cannot be queued', async () => {
  assert.equal(quotaExhausted({ kind: 'OAuth', hourlyRemaining: 0 }), true);
  assert.equal(canDetect({ kind: 'OAuth', hourlyRemaining: 0, available: true }), false);
  assert.equal(canDetect({ kind: 'OAuth', hourlyRemaining: null, available: true }), true);
  const monitor = await mockMonitor({ config: { accountIds: ['one'], enabled: true }, dependencies: {
    listAccounts: async () => ({ sourceDir: 'quota-source', accounts: [{ id: 'one', name: 'No quota', kind: 'OAuth', available: true, hourlyRemaining: 0, weeklyRemaining: 80 }], sourceError: null }),
    detectQuestion: async () => { throw new Error('must not request'); },
  } });
  await monitor.refreshAccounts(); await monitor.tick();
  assert.equal(monitor.queue.length, 0); assert.equal(monitor.running.size, 0);
  await assert.rejects(() => monitor.runNow(['one']), /没有可检测/); await monitor.shutdown();
});

test('all-time usage survives history pruning and restart, deduplicates runs and separates source directories', async () => {
  const directory = await temporary(); let store = new MonitorStore(directory);
  const makeRun = (id, sourceDir = 'source-one') => ({ id, accountId: 'one', accountName: 'One', sourceDir, finishedAt: Number(id.replace(/\D/g, '')) || 1,
    questions: [{ usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } }] });
  for (let i = 1; i <= 105; i++) store.saveRun(makeRun(`run-${i}`), { accountId: 'one' });
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 100);
  store.saveUsage(makeRun('run-1')); store.saveRun(makeRun('other-106', 'source-two'), { accountId: 'one' });
  assert.equal(store.usageForSource('source-one').one.total.totalTokens, 3150);
  assert.equal(store.usageForSource('source-two').one.total.totalTokens, 30);
  assert.equal(store.usageForSource('source-one').one.last.runId, 'run-105');
  store.close(); store = new MonitorStore(directory);
  assert.equal(store.usageForSource('source-one').one.total.totalTokens, 3150);
  assert.equal(store.usageForSource('source-one').one.total.requests, 105); store.close();
});

test('old retained history backfills usage once and exposes per-run tokens in history/details', async () => {
  const directory = await temporary(); let store = new MonitorStore(directory);
  const legacy = { id: 'legacy', accountId: 'one', sourceDir: 'old-source', finishedAt: 123,
    questions: [{ usage: { prompt_tokens: 5, completion_tokens: 8 } }, {}] };
  store.db.prepare('INSERT INTO runs(id,account_id,finished_at,value) VALUES(?,?,?,?)').run(legacy.id, legacy.accountId, legacy.finishedAt, JSON.stringify(legacy));
  store.close(); store = new MonitorStore(directory);
  assert.equal(store.usageForSource('old-source').one.total.totalTokens, 13);
  assert.equal(store.history('one').items[0].tokenUsage.unreportedRequests, 1);
  assert.equal(store.getRun('legacy').tokenUsage.totalTokens, 13);
  store.close(); store = new MonitorStore(directory);
  assert.equal(store.usageForSource('old-source').one.total.requests, 2); store.close();
});

test('late completed replies cannot change IQ results but their reported usage is still accounted', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const monitor = await mockMonitor({ dependencies: { detectQuestion: async () => { await gate; return { reply: '2', usage: { input_tokens: 11, output_tokens: 22 } }; } } });
  await monitor.runNow(['one']);
  while (!monitor.running.get('one') || !release) await new Promise(resolve => setTimeout(resolve, 1));
  await new Promise(resolve => setTimeout(resolve, 5));
  await monitor.saveConfig({ ...monitor.config, model: 'different-model' }); release(); await idle(monitor);
  assert.equal(monitor.store.history('one').items.length, 0);
  assert.equal(monitor.snapshot().tokenUsage.one.total.totalTokens, 33);
  assert.equal(monitor.statuses.one.verdict, undefined); await monitor.shutdown();
});

test('staggering spaces manual and automatic starts and stopping cancels delayed work', async () => {
  let current = 1000000; const starts = [];
  const monitor = await mockMonitor({ config: { enabled: true, concurrency: 3, staggerEnabled: true, staggerSeconds: 10 },
    dependencies: { now: () => current, detectQuestion: async account => { starts.push([account.id, current]); return { reply: '2', usage: { total_tokens: 5 } }; } } });
  await monitor.tick(); await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(starts.length, 1); assert.equal(monitor.statuses.two.phase, 'queued');
  assert.equal(monitor.statuses.two.scheduledAt, current + 10000);
  current += 9999; await monitor.tick(); assert.equal(starts.length, 1);
  current++; await monitor.tick(); await idle(monitor); assert.equal(starts.length, 2);
  assert.equal(starts[1][1] - starts[0][1], 10000);
  await monitor.runNow(['one']); assert.equal(monitor.queue.length, 1);
  await monitor.setEnabled(false); current += 10000; await monitor.tick(); await idle(monitor);
  assert.equal(starts.length, 2); assert.equal(monitor.pumpTimer, null);
  const legacy = { ...defaultConfig() }; delete legacy.staggerEnabled; delete legacy.staggerSeconds;
  assert.equal(validateConfig(legacy).staggerEnabled, false);
  assert.throws(() => validateConfig({ ...defaultConfig(), staggerSeconds: 0 })); await monitor.shutdown();
});

test('Windows manual HTTPS proxy is recognized without overriding explicit disabled settings', () => {
  assert.equal(windowsProxy({ enabled: 0, server: '127.0.0.1:7897' }), '');
  assert.equal(windowsProxy({ enabled: 1, server: '127.0.0.1:7897' }), 'http://127.0.0.1:7897');
  assert.equal(windowsProxy({ enabled: 1, server: 'http=127.0.0.1:8080;https=127.0.0.1:7897' }), 'http://127.0.0.1:7897');
  assert.equal(windowsProxy({ enabled: 1, server: 'socks=127.0.0.1:1080' }), 'socks5://127.0.0.1:1080');
});

const temporary = () => mkdtemp(path.join(os.tmpdir(), 'codex-iq-test-'));
const token = exp => `header.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`;
const sse = event => `data: ${JSON.stringify(event)}\n\n`;
const completed = text => ({ type: 'response.completed', response: { status: 'completed', model: 'test-model', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] } });

test('encrypted and legacy accounts are read without changing any source files or exposing secrets', async () => {
  const root = await temporary(); await mkdir(path.join(root, 'codex_accounts'));
  await writeFile(path.join(root, 'codex_accounts.json'), JSON.stringify({ accounts: [{ id: 'one', email: 'one@example.test' }, { id: 'two' }] }));
  const key = randomBytes(32), nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
  const detail = { id: 'one', account_name: 'One', tokens: { access_token: token(9999999999), refresh_token: 'never-persist-this' }, account_password: 'private-password', two_factor_secret: 'private-totp', quota: { hourly_percentage: 83 } };
  const bytes = Buffer.concat([cipher.update(JSON.stringify(detail)), cipher.final(), cipher.getAuthTag()]);
  await writeFile(path.join(root, 'secure-account-storage.key'), key.toString('base64'));
  await writeFile(path.join(root, 'codex_accounts/one.json'), JSON.stringify({ version: 1, kind: 'codex', algorithm: 'AES-256-GCM', nonce: nonce.toString('base64'), ciphertext: bytes.toString('base64') }));
  await writeFile(path.join(root, 'codex_accounts/two.json'), JSON.stringify({ id: 'two', tokens: { access_token: token(1) } }));
  const files = ['codex_accounts.json', 'secure-account-storage.key', 'codex_accounts/one.json', 'codex_accounts/two.json'];
  const before = await Promise.all(files.map(file => readFile(path.join(root, file))));
  const result = await listAccounts(root);
  assert.equal(result.accounts.length, 2); assert.equal(result.accounts[0].hourlyRemaining, 83);
  assert.equal(result.accounts[1].available, false); assert.match(result.accounts[1].unavailable, /过期/);
  const publicText = JSON.stringify(result);
  for (const secret of ['access_token', 'refresh_token', 'account_password', 'private-password', 'private-totp', 'never-persist-this']) assert.ok(!publicText.includes(secret));
  assert.equal((await readCredential(root, 'one')).tokens.refresh_token, 'never-persist-this');
  const after = await Promise.all(files.map(file => readFile(path.join(root, file))));
  before.forEach((bytes, index) => assert.deepEqual(bytes, after[index]));
  assert.deepEqual((await readdir(root)).sort(), ['codex_accounts', 'codex_accounts.json', 'secure-account-storage.key'].sort());
});

test('deleted accounts and malicious index paths cannot read a credential', async () => {
  const root = await temporary(); await mkdir(path.join(root, 'codex_account_tombstones'));
  await writeFile(path.join(root, 'codex_accounts.json'), JSON.stringify({ accounts: [{ id: 'deleted' }, { id: '../escape' }] }));
  await writeFile(path.join(root, 'codex_account_tombstones/deleted.json'), JSON.stringify({ deleted: true }));
  assert.rejects(() => readCredential(root, '../escape'), /无效/);
  assert.rejects(() => readCredential(root, 'deleted'), /删除/);
  assert.equal((await listAccounts(root)).accounts.length, 1);
});

test('accounts missing from the index are discovered from valid non-deleted details', async () => {
  const root = await temporary(); await mkdir(path.join(root, 'codex_accounts')); await mkdir(path.join(root, 'codex_account_tombstones'));
  await writeFile(path.join(root, 'codex_accounts.json'), JSON.stringify({ accounts: [{ id: 'indexed' }] }));
  for (const id of ['indexed', 'recovered', 'deleted']) await writeFile(path.join(root, 'codex_accounts', `${id}.json`), JSON.stringify({ id, email: `${id}@example.test`, tokens: { access_token: token(9999999999) } }));
  await writeFile(path.join(root, 'codex_account_tombstones/deleted.json'), JSON.stringify({ deleted: true }));
  await writeFile(path.join(root, 'codex_accounts/broken.json'), '{');
  const result = await listAccounts(root);
  assert.deepEqual(result.accounts.map(a => a.id).sort(), ['indexed', 'recovered']);
});

test('Cockpit bank draws distinct eligible questions and grades using upstream rules', () => {
  const config = validateConfig({ ...defaultConfig(), questionBank: 'Cockpit', questionCount: 4 });
  const picked = selectQuestions(config);
  assert.equal(picked.length, 4); assert.equal(new Set(picked.map(q => q.id)).size, 4);
  assert.ok(picked.every(q => SELECTABLE_SCORED_BENCHMARKS.some(item => item.id === q.id && item.suite === 'Cockpit')));
  const math = picked.find(q => q.id === 'cockpitMathExactV1');
  assert.equal(gradePelicanReply(math.prompt, '{"validSubsets":850,"totalSubsets":3003,"probability":"850/3003","conditionalProbability":"85/217"}').status, 'passed');
  assert.notEqual(gradePelicanReply(math.prompt, '{"validSubsets":0}').status, 'passed');
  assert.throws(() => validateConfig({ ...config, questionCount: 5 }), /抽题数/);
  assert.notEqual(evaluationKey(config), evaluationKey({ ...config, questionCount: 2 }));
});

test('a builtin question is drawn, sent without its reference, scored, and retained in history', async () => {
  let sent = '';
  const monitor = await mockMonitor({ config: { accountIds: ['one'], questionBank: 'IFEval', questionCount: 1 }, dependencies: { detectQuestion: async (_account, _config, prompt) => { sent = prompt; return { reply: '{"ad":"soft diapers"}' }; } } });
  await monitor.runNow(['one']); await idle(monitor);
  const record = monitor.store.getRun(monitor.history('one', 0).items[0].id);
  assert.equal(record.verdict, 'normal'); assert.equal(record.questions[0].id, 'ifeval1075');
  assert.equal(sent, record.questions[0].prompt); assert.ok(!sent.includes(record.questions[0].expectedAnswer));
  await monitor.shutdown();
});

test('missing source and missing encryption key do not create files', async () => {
  const root = await temporary(); const missing = path.join(root, 'does-not-exist');
  assert.ok((await listAccounts(missing)).sourceError);
  assert.deepEqual(await readdir(root), []);
  assert.equal(await resolveSource('custom', {}, root), path.resolve('custom'));
  assert.equal(await resolveSource('', {}, root), path.join(root, '.cockpit_tools'));
});

test('exact and contains modes normalize only edges and line endings, use entire reply and reject empty answers', () => {
  assert.equal(matchesAnswer(' 2\r\n', '2', 'exact'), true);
  assert.equal(matchesAnswer('答案是 2', '2', 'exact'), false);
  assert.equal(matchesAnswer('答案是 2', '2', 'contains'), true);
  assert.equal(matchesAnswer('A\r\nB', 'A\nB', 'exact'), true);
  assert.equal(matchesAnswer('answer', 'ANSWER', 'contains'), false);
  assert.equal(matchesAnswer('x'.repeat(20000) + '最后答案', '最后答案', 'contains'), true);
  assert.throws(() => matchesAnswer('anything', ' \n', 'contains'));
  assert.throws(() => validateConfig({ ...defaultConfig(), intervalSeconds: 0 }));
  assert.throws(() => validateConfig({ ...defaultConfig(), enabled: true }));
});

test('responses require a completed event; partial matches, DONE and error streams cannot pass', () => {
  const decoder = new ResponsesDecoder();
  decoder.push(sse({ type: 'response.output_text.delta', delta: '2' }) + 'data: [DONE]\n\n');
  assert.throws(() => decoder.finish(), /完整/);
  const valid = new ResponsesDecoder(); const text = sse(completed('鹈鹕答案 2'));
  for (const char of text) valid.push(char);
  assert.equal(valid.finish().reply, '鹈鹕答案 2');
  const error = new ResponsesDecoder();
  assert.throws(() => error.push('event: error\ndata: {"message":"failed"}\n\n'), /failed/);
});

test('direct request specifies original model/account and never sends the reference answer or HTML instructions', () => {
  const config = { ...defaultConfig(), model: 'chosen-model', questions: [{ expectedAnswer: 'secret-correct-answer' }] };
  const request = buildRequest({ account_id: 'business-id', tokens: { access_token: 'access' } }, config, 'only-question');
  assert.equal(request.headers['ChatGPT-Account-Id'], 'business-id');
  assert.equal(request.body.model, 'chosen-model');
  assert.equal(request.body.input[0].content[0].text, 'only-question');
  assert.ok(!JSON.stringify(request.body).includes('secret-correct-answer'));
  assert.ok(!request.body.instructions.includes('HTML'));
  assert.equal(credentialAvailability({ tokens: { access_token: token(1) } }).includes('过期'), true);
  assert.equal(redact('Bearer access refresh private-key', { tokens: { access_token: 'access', refresh_token: 'refresh' }, agent_identity: { agent_private_key: 'private-key' } }).includes('private-key'), false);
});

test('HTTP SSE transport handles split Unicode and refuses expired tokens without any request', async t => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++; assert.equal(req.url, '/test');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const bytes = Buffer.from(sse(completed('中文答案 2')));
    for (let i = 0; i < bytes.length; i += 3) res.write(bytes.subarray(i, i + 3));
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}/test`;
  const account = { tokens: { access_token: token(9999999999) }, egress_proxy_disabled: true };
  assert.equal((await detectQuestion(account, defaultConfig(), 'question', '', new AbortController().signal, { endpoint })).reply, '中文答案 2');
  assert.equal(requests, 1);
  await assert.rejects(() => detectQuestion({ ...account, tokens: { access_token: token(1) } }, defaultConfig(), 'question', '', new AbortController().signal, { endpoint }), /过期/);
  assert.equal(requests, 1);
});

test('real-world SSE without Content-Type is recognized even with fragmented field names', async t => {
  const server = createServer((_req, res) => {
    res.writeHead(200);
    const payload = `event: response.completed\n${sse(completed('1541023937'))}`;
    res.write(payload.slice(0, 2));
    setTimeout(() => res.end(payload.slice(2)), 10);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const output = await detectQuestion({ tokens: { access_token: token(9999999999) }, egress_proxy_disabled: true },
    defaultConfig(), 'question', '', undefined, { endpoint: `http://127.0.0.1:${server.address().port}` });
  assert.equal(output.reply, '1541023937');
});

test('HTTP authorization errors and cancellation are separate from degraded IQ', async t => {
  const server = createServer((req, res) => { if (req.url === '/fail') { res.writeHead(401); res.end('sensitive-echo'); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const root = `http://127.0.0.1:${server.address().port}`;
  const account = { tokens: { access_token: token(9999999999) }, egress_proxy_disabled: true };
  await assert.rejects(() => detectQuestion(account, defaultConfig(), 'q', '', new AbortController().signal, { endpoint: `${root}/fail` }), error => error.code === 'auth_invalid' && !error.message.includes('sensitive-echo'));
  const controller = new AbortController();
  const pending = detectQuestion(account, defaultConfig(), 'q', '', controller.signal, { endpoint: `${root}/pending` });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, error => error.code === 'cancelled');
});

async function idle(monitor) {
  for (let count = 0; count < 200; count++) {
    if (!monitor.running.size && !monitor.queue.length) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('monitor did not settle');
}

async function mockMonitor(overrides = {}) {
  const directory = await temporary(); const store = new MonitorStore(directory);
  const config = { ...defaultConfig(), accountIds: ['one', 'two'], concurrency: 1, ...overrides.config };
  store.saveConfig(config);
  const monitor = new Monitor(store, {
    listAccounts: async () => ({ sourceDir: directory, accounts: [{ id: 'one', name: 'One', available: true }, { id: 'two', name: 'Two', available: true }], sourceError: null }),
    readCredential: async (_, id) => ({ id }), detectQuestion: async () => ({ reply: '2' }), ...overrides.dependencies,
  });
  await monitor.refreshAccounts();
  return monitor;
}

test('scheduler persists normal/degraded results, prevents duplicates and waits the configured interval after completion', async () => {
  let current = 1000000, requests = 0, running = 0, maximum = 0;
  const monitor = await mockMonitor({ config: { enabled: true }, dependencies: { now: () => current, detectQuestion: async account => {
    requests++; running++; maximum = Math.max(running, maximum); await new Promise(resolve => setTimeout(resolve, 10)); running--; return { reply: account.id === 'one' ? '2' : '3' };
  } } });
  await monitor.tick(); await monitor.runNow(); await idle(monitor);
  assert.equal(requests, 2); assert.equal(maximum, 1);
  assert.equal(monitor.statuses.one.verdict, 'normal'); assert.equal(monitor.statuses.two.verdict, 'degraded');
  assert.equal(monitor.store.history().items.length, 2);
  current += 1799999; await monitor.tick(); await idle(monitor); assert.equal(requests, 2);
  current++; await monitor.tick(); await idle(monitor); assert.equal(requests, 4);
  await monitor.shutdown();
});

test('disabling or changing settings cancels old work; late replies cannot replace the new status', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const monitor = await mockMonitor({ dependencies: { detectQuestion: async () => { await gate; return { reply: '2' }; } } });
  await monitor.runNow(['one']);
  await monitor.saveConfig({ ...monitor.config, questions: [{ ...monitor.config.questions[0], expectedAnswer: '3' }] });
  release(); await idle(monitor);
  assert.equal(monitor.statuses.one.verdict, undefined); assert.equal(monitor.store.history().items.length, 0);
  await monitor.runNow(['one']); await idle(monitor);
  assert.equal(monitor.statuses.one.verdict, 'degraded');
  await monitor.shutdown();
});

test('failed question preserves previous conclusion and history; restart restores state without a network request when disabled', async () => {
  let fail = false;
  const monitor = await mockMonitor({ dependencies: { detectQuestion: async () => { if (fail) throw new Error('授权已过期'); return { reply: '2' }; } } });
  await monitor.runNow(['one']); await idle(monitor); fail = true;
  await monitor.runNow(['one']); await idle(monitor);
  assert.equal(monitor.statuses.one.phase, 'failed'); assert.equal(monitor.statuses.one.verdict, 'normal');
  const history = monitor.store.history('one'); assert.equal(history.items.length, 2); assert.equal(history.items[0].verdict, null);
  const run = monitor.store.getRun(history.items[1].id); assert.equal(run.questions[0].reply, '2');
  const storePath = monitor.sourceDir; await monitor.shutdown();
  const reopened = new MonitorStore(storePath); assert.equal(reopened.statuses().one.verdict, 'normal'); assert.equal(reopened.loadConfig().enabled, false); reopened.close();
});

test('the panel starts empty and follows only saved account choices, not every source account', () => {
  const accounts = [{ id: 'oauth' }, { id: 'api' }, { id: 'other' }];
  assert.deepEqual(selectedAccounts(accounts, defaultConfig().accountIds), []);
  assert.deepEqual(selectedAccounts(accounts, ['api', 'oauth']).map(a => a.id), ['oauth', 'api']);
  assert.deepEqual(selectedAccounts(accounts, ['other']).map(a => a.id), ['other']);
  assert.deepEqual(selectedAccounts(accounts, ['removed']), []);
});

test('account choices identify plans and show consumed quota; API money never becomes a percentage', () => {
  assert.equal(planLabel('plus'), 'Plus 账号'); assert.equal(planLabel('chatgptplusplan'), 'Plus 账号'); assert.equal(planLabel('FREE'), 'Free 账号'); assert.equal(planLabel('pro'), 'Pro 账号');
  assert.equal(planLabel(null), '套餐未知');
  assert.equal(usedPercent(86), 14); assert.equal(usedPercent(0), 100); assert.equal(usedPercent(null), null);
  assert.equal(balanceText({ value: 0, unit: 'USD' }), '0 USD'); assert.equal(balanceText(null), '未知');
  assert.equal(balanceText({ value: 12.5, unit: 'CNY' }), '12.5 CNY');
  assert.match(balanceText({ value: 2, unit: '' }), /单位未提供/);
  assert.equal(cachedBalance({ quota: { raw_data: { usage: { balance: '0', unit: 'USD' } } } }).value, 0);
  assert.equal(cachedBalance({ quota: { raw_data: { quota: { remaining: 9000000 } } } }), null);
});

test('API balance parsing preserves provider currency and rejects token counters and failure responses', () => {
  assert.deepEqual(parseBalance({ data: { display: { remaining: '140', unit: 'CNY' }, total_available: 700000000 } }), { value: 140, unit: 'CNY' });
  assert.deepEqual(parseBalance({ balance_infos: [{ currency: 'CNY', total_balance: '99' }, { currency: 'USD', total_balance: '8.2' }] }), { value: 8.2, unit: 'USD' });
  assert.equal(parseBalance({ data: { total_available: 700000000 } }), null);
  assert.equal(parseBalance({ success: false, balance: 100 }), null);
  assert.equal(parseBalance({ error: { message: 'invalid' }, balance: 100 }), null);
  assert.deepEqual(parseBalance({ balance: 0 }), { value: 0, unit: '' });
  assert.equal(parseBalance({ balance: 50, unit: '%' }), null);
});

test('API balance queries use existing API credentials and source display units without a guessed conversion', async () => {
  const urls = [];
  const account = { auth_mode: 'apikey', openai_api_key: 'fake-key', api_base_url: 'https://example.test/v1', egress_proxy_disabled: true };
  const balance = await queryBalance(account, '', { request: async url => { urls.push(url); return { data: { display: { remaining: 11.25, unit: 'USD' } } }; } });
  assert.equal(balance.value, 11.25); assert.equal(balance.unit, 'USD');
  assert.equal(urls[0], 'https://example.test/api/usage/token/');
  assert.ok(!JSON.stringify(balance).includes('fake-key'));
  await assert.rejects(() => queryBalance(account, '', { request: async () => ({ data: { total_available: 700000000 } }) }), /未提供/);
});

test('anti-match mode is off for old settings, uses a unique nonce per request and leaves templates intact', () => {
  const config = defaultConfig(); const legacy = { ...config }; delete legacy.antiMatch;
  assert.equal(validateConfig(legacy).antiMatch, false);
  assert.deepEqual(preparePrompt('question', false), { sentPrompt: 'question', nonce: null });
  const first = preparePrompt('question', true), second = preparePrompt('question', true);
  assert.match(first.nonce, /^[0-9!@#$%&*?]{5,6}$/);
  assert.ok(first.sentPrompt.startsWith(`${first.prefixNonce}\n`)); assert.ok(first.sentPrompt.endsWith(`\n${first.suffixNonce}`));
  assert.ok(first.sentPrompt.includes('\nquestion\n')); assert.notEqual(first.sentPrompt, second.sentPrompt);
  assert.notEqual(evaluationKey(config), evaluationKey({ ...config, antiMatch: true }));
  assert.throws(() => validateConfig({ ...config, antiMatch: 'yes' }));
});

test('actual randomized prompts are sent and saved per account and per round, without reference answers', async () => {
  const prompts = [];
  const monitor = await mockMonitor({ config: { antiMatch: true }, dependencies: { detectQuestion: async (_a, _c, prompt) => { prompts.push(prompt); return { reply: '2' }; } } });
  await monitor.runNow(); await idle(monitor); await monitor.runNow(['one']); await idle(monitor);
  assert.equal(new Set(prompts).size, 3);
  const latest = monitor.store.history('one').items[0]; const record = monitor.store.getRun(latest.id);
  assert.equal(record.antiMatch, true); assert.equal(record.questions[0].prompt, monitor.config.questions[0].prompt);
  assert.ok(prompts.includes(record.questions[0].sentPrompt)); assert.match(record.questions[0].nonce, /^[0-9!@#$%&*?]{5,6}$/);
  assert.ok(record.questions[0].prefixNonce); assert.ok(record.questions[0].suffixNonce);
  assert.equal(record.questions[0].expectedAnswer, '2'); assert.equal(record.verdict, 'normal');
  await monitor.shutdown();
});

test('both anti-match codes have 5–6 characters including symbols and digits, with independent ends', () => {
  const sent = new Set();
  for (let i = 0; i < 100; i++) {
    const prepared = preparePrompt('original\nquestion', true);
    for (const code of [prepared.prefixNonce, prepared.suffixNonce]) {
      assert.match(code, /^[0-9!@#$%&*?]{5,6}$/); assert.match(code, /[0-9]/); assert.match(code, /[!@#$%&*?]/);
    }
    assert.notEqual(prepared.prefixNonce, prepared.suffixNonce);
    assert.ok(prepared.sentPrompt.startsWith(prepared.prefixNonce + '\n'));
    assert.ok(prepared.sentPrompt.endsWith('\n' + prepared.suffixNonce));
    assert.ok(prepared.sentPrompt.includes('\noriginal\nquestion\n')); sent.add(prepared.sentPrompt);
  }
  assert.equal(sent.size, 100);
});

test('failed randomized requests retain their nonce in history but do not mark an unfinished answer as degraded', async () => {
  const monitor = await mockMonitor({ config: { antiMatch: true }, dependencies: { detectQuestion: async () => { throw new Error('network'); } } });
  await monitor.runNow(['one']); await idle(monitor);
  const record = monitor.store.getRun(monitor.store.history('one').items[0].id);
  assert.equal(record.verdict, null); assert.equal(record.questions[0].matched, null); assert.ok(record.questions[0].nonce);
  await monitor.shutdown();
});

test('quota endpoint 401 does not block detection or mark authorization lost', async () => {
  const monitor = await mockMonitor({ config: { enabled: true, accountIds: ['one'] }, dependencies: {
    listAccounts: async () => ({ sourceDir: 'fixture-root', accounts: [{ id: 'one', name: 'One', kind: 'OAuth', available: true }], sourceError: null }),
    queryQuota: async () => { throw new Error('额度查询失败（HTTP 401）'); },
    detectQuestion: async () => ({ reply: '2' }),
  } });
  await monitor.runNow(['one']); await idle(monitor);
  assert.equal(monitor.statuses.one.error, null);
  assert.equal(monitor.statuses.one.verdict, 'normal');
  assert.match(monitor.accounts[0].quotaError || '', /HTTP 401/);
  await monitor.shutdown();
});

test('reauth failure notifications honor the toggle and carry the account state', async () => {
  const settings = { ...configuredMail(), onReauthFailed: true };
  const sent = [];
  const secrets = memorySecrets(); secrets.set(smtpScope(settings), 'pw');
  const monitor = await mockMonitor({ config: { notifications: settings }, dependencies: {
    notificationSecrets: secrets,
    sendNotification: async (config, password, notice) => { sent.push({ config, password, notice }); },
    listAccounts: async () => ({ sourceDir: 'fixture-root', accounts: [{ id: 'one', name: 'Lost', email: 'lost@example.com', kind: 'OAuth', available: false, unavailable: '授权已过期', plan: 'plus', planLabel: 'Plus', hourlyRemaining: 10, weeklyRemaining: 20 }], sourceError: null }),
  } });
  monitor.notifyReauthFailure({ email: 'lost@example.com', errorCode: 'banned', error: '账号已被停用' });
  await monitor.drainNotifications();
  assert.equal(sent.length, 1);
  assert.match(sent[0].notice.subject, /封禁/);
  assert.match(sent[0].notice.text, /lost@example\.com/);
  assert.equal(sent[0].password, 'pw');
  const disabled = await mockMonitor({ config: { notifications: { ...configuredMail(), onReauthFailed: false } }, dependencies: { sendNotification: async () => { throw new Error('must not send'); } } });
  disabled.notifyReauthFailure({ email: 'lost@example.com', errorCode: 'network', error: 'x' });
  await disabled.drainNotifications();
  await monitor.shutdown(); await disabled.shutdown();
});

test('balance refresh is separate from detection and preserves the last valid money snapshot on errors', async () => {
  let fail = false; let detected = 0;
  const monitor = await mockMonitor({ dependencies: {
    listAccounts: async () => ({ sourceDir: 'fixture-root', accounts: [{ id: 'one', name: 'API', kind: 'API Key', available: true }], sourceError: null }),
    queryBalance: async () => { if (fail) throw new Error('余额查询失败'); return { value: 12.5, unit: 'USD', updatedAt: Date.now(), error: null }; },
    detectQuestion: async () => { detected++; return { reply: '2' }; },
  } });
  await monitor.refreshBalances(); fail = true; await monitor.refreshBalances();
  assert.equal(monitor.accounts[0].balance.value, 12.5); assert.equal(monitor.accounts[0].balance.unit, 'USD');
  assert.equal(monitor.accounts[0].balance.error, '余额查询失败'); assert.equal(detected, 0);
  await monitor.refreshAccounts(); assert.equal(monitor.accounts[0].balance.value, 12.5);
  await monitor.shutdown();
});
