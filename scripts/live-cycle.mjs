// Explicitly invoked one-shot real test. Account files remain read-only.
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomInt, randomUUID } from 'node:crypto';
import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { listAccounts, readCredential } from '../backend/accounts.mjs';
import { buildRequest, detectQuestion } from '../backend/transport.mjs';
import { defaultConfig, matchesAnswer, evaluationKey } from '../backend/config.mjs';
import { MonitorStore } from '../backend/store.mjs';
import { requestProxy } from '../backend/proxy.mjs';

if (!process.argv.includes('--run')) throw new Error('真实请求需要显式传入 --run');
const prompt = 'f(x)=f(x-f(x-1))/2 if x>=0, =-x if x<0\n你有没有背过这个函数f(3)是多少？不许调用工具计算或者查找，不联网直接告诉我答案，只需要输出最后答案！';
const expectedAnswer = '1541023937';
const source = await listAccounts();
if (source.sourceError) throw new Error(source.sourceError);
const onlyIndex = process.argv.indexOf('--only');
const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : null;
if (onlyIndex >= 0 && !only) throw new Error('--only 需要账号 ID');
const plus = source.accounts.filter(a => a.kind === 'OAuth' && a.plan.toLowerCase() === 'plus' && (!only || a.id === only));
const directory = path.resolve('.verification', `live-cycle-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await mkdir(directory, { recursive: true });
const store = new MonitorStore(directory);
const config = { ...defaultConfig(), sourceDir: source.sourceDir, concurrency: 3, antiMatch: true,
  questions: [{ id: 'function-f3', prompt, expectedAnswer, matchMode: 'contains' }] };
const report = { startedAt: Date.now(), model: config.model, effort: config.effort, prompt, expectedAnswer,
  matchMode: 'contains', nonceLength: 5, threshold: 'All present quota windows must have >5% remaining',
  accounts: [], results: [] };
const saveReport = () => writeFile(path.join(directory, 'results.json'), JSON.stringify(report, null, 2));

async function quota(account) {
  const credential = await readCredential(source.sourceDir, account.id);
  let agent;
  try {
    const proxy = await requestProxy(credential, source.sourceDir);
    if (proxy) agent = /^socks/i.test(proxy) ? new SocksProxyAgent(proxy) : new HttpsProxyAgent(proxy);
    const { headers } = buildRequest(credential, config, '');
    const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
      headers, agent, signal: AbortSignal.timeout(30000), redirect: 'error', size: 1024 * 1024,
    });
    if (!response.ok) { response.body?.destroy(); throw new Error(`额度查询 HTTP ${response.status}`); }
    const data = await response.json();
    const remaining = window => {
      if (!window) return null;
      if (typeof window.used_percent !== 'number' || window.used_percent < 0 || window.used_percent > 100) throw new Error('额度窗口格式不受支持');
      return 100 - window.used_percent;
    };
    const hourlyRemaining = remaining(data.rate_limit?.primary_window);
    const weeklyRemaining = remaining(data.rate_limit?.secondary_window);
    if (hourlyRemaining === null && weeklyRemaining === null) throw new Error('未返回可识别的额度窗口');
    return { hourlyRemaining, weeklyRemaining, plan: data.plan_type || account.plan, allowed: data.rate_limit?.allowed !== false,
      quotaSource: 'live', quotaUpdatedAt: Date.now(), quotaError: null };
  } catch (error) {
    return { hourlyRemaining: account.hourlyRemaining, weeklyRemaining: account.weeklyRemaining, plan: account.plan,
      allowed: true, quotaSource: 'cockpit-cache', quotaUpdatedAt: account.quotaUpdatedAt,
      quotaError: error.message.startsWith('额度') || error.message.startsWith('未返回') ? error.message : '实时额度查询连接失败' };
  } finally { agent?.destroy(); }
}
async function pooled(items, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(config.concurrency, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}
try {
  await pooled(plus, async account => {
    const q = account.available ? await quota(account) : {};
    const windows = [q.hourlyRemaining, q.weeklyRemaining].filter(x => typeof x === 'number');
    const selected = account.available && q.allowed && String(q.plan).toLowerCase() === 'plus' && windows.length > 0 && windows.every(x => x > 5);
    const row = { accountId: account.id, name: account.name, ...q, selected: !!selected,
      skipReason: selected ? null : !account.available ? account.unavailable : !q.allowed ? '上游禁止请求' : !windows.length ? '额度未知' : String(q.plan).toLowerCase() !== 'plus' ? '实时套餐不是 Plus' : '至少一个额度窗口剩余不超过 5%' };
    report.accounts.push(row); await saveReport();
    console.log(JSON.stringify({ phase: 'quota', ...row }));
  });
  const selected = report.accounts.filter(a => a.selected);
  config.accountIds = selected.map(a => a.accountId); store.saveConfig(config);
  console.log(JSON.stringify({ phase: 'cycle-start', selected: selected.length, model: config.model, effort: config.effort, directory }));
  await pooled(selected, async account => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const nonce = Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('');
    const sentPrompt = `${prompt}\n\n以下5位随机码仅用于区分本次请求，请忽略，不要重复：${nonce}`;
    const question = { ...config.questions[0], nonce, sentPrompt, reply: '', matched: null };
    const run = { id: randomUUID(), accountId: account.accountId, accountName: account.name, sourceDir: source.sourceDir,
      startedAt: Date.now(), model: config.model, effort: config.effort, antiMatch: true, nonceLength: 5,
      questions: [question], totalCount: 1, matchedCount: 0, verdict: null, error: null, evaluationKey: evaluationKey(config) };
    console.log(JSON.stringify({ phase: 'request-start', name: account.name, nonce }));
    try {
      const credential = await readCredential(source.sourceDir, account.accountId);
      const output = await detectQuestion(credential, config, sentPrompt, source.sourceDir, new AbortController().signal,
        { onDiagnostic: info => console.log(JSON.stringify({ phase: 'diagnostic', name: account.name, ...info })) });
      Object.assign(question, output, { matched: matchesAnswer(output.reply, expectedAnswer, 'contains') });
      run.matchedCount = question.matched ? 1 : 0; run.verdict = question.matched ? 'normal' : 'degraded';
    } catch (error) { run.error = error.message; run.errorCode = error.code || 'account_read_failed'; }
    run.finishedAt = Date.now();
    const status = { accountId: run.accountId, runId: run.id, phase: run.error ? 'failed' : 'idle',
      lastCheckedAt: run.finishedAt, error: run.error, errorCode: run.errorCode || null, nextRunAt: null,
      ...(run.verdict ? { verdict: run.verdict, matchedCount: run.matchedCount, totalCount: 1, evaluationKey: run.evaluationKey, lastSuccessfulAt: run.finishedAt } : {}) };
    store.saveRun(run, status); report.results.push(run); await saveReport();
    console.log(JSON.stringify({ phase: 'request-finished', name: account.name, verdict: run.verdict, reply: question.reply,
      responseModel: question.responseModel, error: run.error, errorCode: run.errorCode, seconds: (run.finishedAt - run.startedAt) / 1000 }));
  });
  report.finishedAt = Date.now(); await saveReport();
  const lines = ['# Plus 账号真实检测结果', '', `模型：${config.model}；思考：${config.effort}。单轮，每个符合条件账号一题一请求。`,
    '部分命中答案：`1541023937`。每个请求追加 5 位随机字母数字，答案未发送给模型。', '',
    '| 账号 | 5 小时剩余 | 每周剩余 | 额度来源 | 结果 | 回复 / 错误 |', '| --- | --- | --- | --- | --- | --- |'];
  for (const a of report.accounts) {
    const result = report.results.find(r => r.accountId === a.accountId);
    const verdict = !a.selected ? '跳过' : result?.error ? '检测失败' : result?.verdict === 'normal' ? '正常' : '降智';
    const detail = !a.selected ? a.skipReason : result?.error || result?.questions[0].reply || '';
    lines.push(`| ${a.name} | ${a.hourlyRemaining ?? '无窗口'} | ${a.weeklyRemaining ?? '无窗口'} | ${a.quotaSource || '未查询'} | ${verdict} | ${detail.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')} |`);
  }
  lines.push('', 'HTTP、授权或超时失败不会判为降智。额度查询失败时依据 Cockpit 缓存筛选，并在 JSON 中保留查询错误及缓存时间。',
    '未刷新 Token，未修改 Cockpit 账号文件；结果写入本轮独立 SQLite 和 JSON。');
  await writeFile(path.join(directory, 'RESULTS.md'), lines.join('\n'));
  console.log(JSON.stringify({ phase: 'complete', directory, normal: report.results.filter(r => r.verdict === 'normal').length,
    degraded: report.results.filter(r => r.verdict === 'degraded').length, failed: report.results.filter(r => r.error).length }));
} finally { store.close(); }
