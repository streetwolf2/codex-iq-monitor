// Isolated local verification: synthetic encrypted accounts, no real credentials or remote requests.
import { createServer } from 'node:http';
import { createServer as createVite } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCipheriv, randomBytes } from 'node:crypto';
import { MonitorStore } from '../backend/store.mjs';
import { Monitor } from '../backend/monitor.mjs';
import { defaultConfig } from '../backend/config.mjs';
import { poolMail } from '../backend/notifications.mjs';

const directory = path.resolve('.verification/fixture');
const source = path.join(directory, 'cockpit');
await mkdir(path.join(source, 'codex_accounts'), { recursive: true });
const key = randomBytes(32);
await writeFile(path.join(source, 'secure-account-storage.key'), key.toString('base64'));
const accounts = [
  { id: 'fixture-alice', email: 'alice@example.test', account_name: 'Alice', plan_type: 'pro', tags: ['主力账号'], answer: '2', quota: { hourly_percentage: 86, weekly_percentage: 72 } },
  { id: 'fixture-bob', email: 'bob@example.test', account_name: 'Bob', plan_type: 'plus', tags: ['备用'], answer: '3', quota: { hourly_percentage: 54, weekly_percentage: 31 } },
  { id: 'fixture-carol', email: 'carol@example.test', account_name: 'Carol', plan_type: 'free', tags: [], answer: '2', expired: true, quota: { hourly_percentage: 93, weekly_percentage: 85 } },
  { id: 'fixture-long', email: 'long.account.name@example.test', account_name: '用于验证长名称换行和卡片布局的 Codex 账号', plan_type: 'plus', tags: ['长文本', '测试'], answer: '2' },
  { id: 'fixture-api', email: 'api-key@example.test', account_name: '测试 API', auth_mode: 'apikey', openai_api_key: 'fixture-not-a-real-key', tags: ['API'], answer: '2', quota: { raw_data: { usage: { balance: 12.5, unit: 'USD' } } } },
];
await writeFile(path.join(source, 'codex_accounts.json'), JSON.stringify({ accounts, current_account_id: accounts[0].id }));
for (const account of accounts) {
  const token = `fixture.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + (account.expired ? -3600 : 3600) })).toString('base64url')}.not-a-secret`;
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
  const data = { ...account, tokens: { access_token: token }, auth_mode: account.auth_mode || 'oauth' };
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]);
  await writeFile(path.join(source, 'codex_accounts', `${account.id}.json`), JSON.stringify({ version: 1, kind: 'codex', algorithm: 'AES-256-GCM', nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64') }));
}
const store = new MonitorStore(path.join(directory, 'monitor'));
store.saveConfig({ ...defaultConfig(), sourceDir: source, accountIds: [], model: 'fixture-model' });
const mockSecretValues = new Map();
const mockSecrets = { available: () => true, has: scope => mockSecretValues.has(scope), get: scope => mockSecretValues.get(scope), set: (scope, value) => mockSecretValues.set(scope, value) };
let poolMembers=['fixture-bob'];
const fixturePool={read:async()=>({accountIds:[...poolMembers]}),check:async()=>({connected:true}),launch:async()=>{},change:async(action,account,_config,_root,_accounts,guard)=>{if(!guard())return;poolMembers=action==='add'?[...new Set([...poolMembers,account.id])]:poolMembers.filter(id=>id!==account.id);return {changed:true};}};
const monitor = new Monitor(store, { cockpitPool:fixturePool, notificationSecrets: mockSecrets, sendNotification: async (_settings, _password, message) => {
  await writeFile(path.join(directory, 'notification-preview.html'), message.html);
  return { messageId: 'fixture-only-no-real-email' };
}, queryQuota: async account => ({ hourlyRemaining: account.id === 'fixture-long' ? 0 : account.quota?.hourly_percentage ?? null, weeklyRemaining: account.quota?.weekly_percentage ?? null, quotaUpdatedAt: Date.now(), quotaSource: 'live', quotaError: null }), queryBalance: async () => ({ value: 11.25, unit: 'USD', updatedAt: Date.now(), error: null }), detectQuestion: async (account, _config, _prompt, _root, signal) => {
  await new Promise((resolve, reject) => { const timer = setTimeout(resolve, 1000); signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelled')); }, { once: true }); });
  const usage = account.id === 'fixture-long' ? undefined : account.id === 'fixture-alice'
    ? { input_tokens: 111, output_tokens: 331, total_tokens: 442, input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 317 } }
    : { prompt_tokens: 120, completion_tokens: 180, total_tokens: 300, prompt_tokens_details: { cached_tokens: 20 } };
  return { reply: account.answer, responseModel: 'fixture-model', responseId: `fixture-${Date.now()}`, usage };
} });
await monitor.start();
process.env.VITE_UI_FIXTURE = '1';
const vite = await createVite({ server: { middlewareMode: true }, appType: 'spa' });
const server = createServer(async (request, response) => {
  if (request.url === '/notification-preview') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(poolMail(monitor.snapshot(), 'test').html); return; }
  if (request.url !== '/api') return vite.middlewares(request, response, () => { response.statusCode = 404; response.end(); });
  try {
    if (request.method !== 'POST') throw new Error('仅允许 POST');
    let body = ''; for await (const chunk of request) { body += chunk; if (body.length > 200000) throw new Error('请求过大'); }
    const { command, args = [] } = JSON.parse(body);
    const methods = { state: () => monitor.getState(), saveConfig: config => monitor.saveConfig(config), setEnabled: value => monitor.setEnabled(value),
      runNow: ids => monitor.runNow(ids), history: (id, offset) => monitor.history(id, offset), getRun: id => monitor.getRun(id), chooseSource: () => source, openData: () => '', refreshBalances: () => monitor.refreshBalances(), testNotification: () => monitor.testNotification(),checkPool:()=>monitor.checkPool(),launchCockpit:()=>monitor.launchCockpit(),resumePool:id=>monitor.resumePool(id),chooseCockpit:()=>'' };
    if (!Object.hasOwn(methods, command)) throw new Error('未知验证命令');
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(await methods[command](...args)));
  } catch (error) { response.statusCode = 400; response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ error: error.message })); }
});
server.listen(1530, '127.0.0.1', () => console.log('Isolated UI verification: http://127.0.0.1:1530 (synthetic accounts only)'));
process.on('SIGINT', async () => { server.close(); await monitor.shutdown(); await vite.close(); process.exit(); });
