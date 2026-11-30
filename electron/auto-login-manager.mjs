// Batch, concurrent re-authorization queue for the Codex OAuth flow.
// Browser automation stays in this app; Cockpit only receives the resulting
// tokens through add_codex_account_with_token.
import { randomUUID } from 'node:crypto';
import { parseBatch, parseCredential, classifyAuthError, withPickupUrl, publicAccount } from '../backend/auto-login.mjs';
import { OAuthBroker, exchangeCode } from '../backend/oauth-self.mjs';

const DEFAULT_SETTINGS = { autoReauth: true, concurrency: 2, cooldownMinutes: 30, retryLimit: 5 };
const PENDING_TIMEOUT_MS = 10 * 60 * 1000;
const SUCCESS_GRACE_MS = 60 * 60 * 1000;

export function validateLoginSettings(input = {}) {
  const value = { ...DEFAULT_SETTINGS, ...input };
  const integer = (number, name, min, max) => {
    if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${name}必须为 ${min}–${max} 的整数`);
    return number;
  };
  if (typeof value.autoReauth !== 'boolean') throw new Error('自动重授权开关无效');
  return {
    autoReauth: value.autoReauth,
    concurrency: integer(value.concurrency, '并发数', 1, 5),
    cooldownMinutes: integer(value.cooldownMinutes, '失败重试间隔（分钟）', 5, 1440),
    retryLimit: integer(value.retryLimit, '最大连续失败次数', 1, 10),
  };
}

export class AutoLoginManager {
  constructor({ store, monitor, settings, saveSettings, onState, onPending, cockpitPort, netFetch, stableId = '', now = Date.now, createCockpit, createBrowser, exchange = exchangeCode, reconnectCockpit, brokerFactory }) {
    this.store = store; this.monitor = monitor; this.onState = onState || (() => {}); this.onPending = onPending || (() => {});
    this.cockpitPort = typeof cockpitPort === 'function' ? cockpitPort : () => cockpitPort;
    this.createCockpit = createCockpit; this.createBrowser = createBrowser; this.exchange = exchange;
    this.brokerFactory = brokerFactory || (options => new OAuthBroker(options));
    this.reconnectCockpit = reconnectCockpit || null;
    this.netFetch = netFetch; this.stableId = stableId; this.now = now;
    this.settings = validateLoginSettings(settings);
    this.saveSettingsCallback = saveSettings || (() => {});
    this.jobs = []; this.queue = []; this.active = 0; this.pending = []; this.waiters = new Map();
    this.controllers = new Map(); this.broker = null; this.brokerPromise = null; this.cancelled = false;
  }
  snapshot() {
    return structuredClone({ running: this.active > 0 || this.queue.length > 0 || this.pending.length > 0,
      settings: this.settings, jobs: this.jobs.slice(-40), pending: this.pending });
  }
  publish() { this.onState(this.snapshot()); }
  state() { return this.snapshot(); }
  setSettings(patch) {
    this.settings = validateLoginSettings({ ...this.settings, ...patch });
    this.saveSettingsCallback(this.settings);
    this.publish();
    return this.snapshot();
  }
  hasActive(email) {
    const key = String(email).toLowerCase();
    return this.jobs.some(job => job.email.toLowerCase() === key && ['queued', 'running', 'pending'].includes(job.status));
  }
  enqueue({ email, credential = '', reason = 'manual' }) {
    if (this.hasActive(email)) return false;
    const job = { id: randomUUID(), email, credential, reason, status: 'queued', phase: 'queued', message: '排队中', error: null, errorCode: null, account: null, startedAt: null, finishedAt: null };
    this.jobs.push(job); this.queue.push(job);
    if (this.jobs.length > 200) this.jobs = this.jobs.slice(-200);
    this.publish(); this.pump();
    return true;
  }
  startBatch(text, save = true) {
    const batch = parseBatch(text);
    if (!batch.items.length) {
      const detail = batch.errors.length ? `：${batch.errors[0].error}` : '';
      throw new Error(`没有可用的密钥账号串${detail}`);
    }
    const duplicates = [...batch.duplicates];
    let queued = 0;
    for (const item of batch.items) {
      if (save) this.store.upsert(item.text);
      if (this.enqueue({ email: item.parsed.email, credential: item.text, reason: 'manual' })) queued++;
      else duplicates.push({ index: item.index, email: item.parsed.email });
    }
    return { queued, errors: batch.errors, duplicates };
  }
  startSaved(email) {
    const text = this.store.get(email);
    if (!this.enqueue({ email, credential: text, reason: 'manual' })) throw new Error('该账号已在队列中');
    return this.snapshot();
  }
  reauth(email) {
    const text = this.store.get(email);
    if (!this.enqueue({ email, credential: text, reason: 'reauth' })) throw new Error('该账号已在队列中');
    return this.snapshot();
  }
  scan(accounts = []) {
    if (!this.settings.autoReauth) return 0;
    const now = this.now();
    const stored = new Map(this.store.list().map(row => [row.email.toLowerCase(), row]));
    let queued = 0;
    for (const account of accounts) {
      if (!account) continue;
      const unavailable = String(account.unavailable || '');
      // Only a real authorization loss may trigger auto reauth. A quota endpoint
      // 401 or an unconfirmed subscription expiry does not mean the account is
      // unusable, and must never cause a reauth loop.
      const authLost = account.available === false && /授权|凭据|过期|token|登录/i.test(unavailable);
      if (!authLost) continue;
      const row = stored.get(String(account.email || '').toLowerCase());
      if (!row || !row.enabled) continue;
      if (row.failCount >= this.settings.retryLimit) continue;
      if (row.nextAttemptAt && row.nextAttemptAt > now) continue;
      // Even if a stale account snapshot still says "expired", do not reauth
      // again shortly after a successful login.
      const grace = Math.max(SUCCESS_GRACE_MS, this.settings.cooldownMinutes * 60000);
      if (row.lastLoginAt && now - row.lastLoginAt < grace) continue;
      if (this.hasActive(row.email)) continue;
      try {
        if (this.enqueue({ email: row.email, credential: this.store.get(row.email), reason: 'reauth' })) queued++;
      } catch { /* unreadable credential stays for manual repair */ }
    }
    return queued;
  }
  async ensureBroker() {
    if (this.broker?.server) return this.broker;
    if (!this.brokerPromise) {
      this.brokerPromise = (async () => {
        let lastError = null;
        for (const port of [1455, 1457]) {
          const broker = this.brokerFactory({ port, exchange: this.exchange, fetchImpl: this.netFetch });
          try { await broker.start(); this.broker = broker; return broker; }
          catch (error) { lastError = error; if (error.code !== 'oauth_port_in_use') throw error; }
        }
        throw new Error(`OAuth 回调端口 1455/1457 被占用，请先取消 Cockpit 正在进行的登录（${lastError?.message || '端口占用'}）`);
      })().finally(() => { this.brokerPromise = null; });
    }
    return this.brokerPromise;
  }
  pump() {
    if (this.cancelled || this.active >= this.settings.concurrency) return;
    while (this.active < this.settings.concurrency && this.queue.length) {
      const job = this.queue.shift();
      if (!job || job.status !== 'queued') continue;
      this.active++;
      this.execute(job).catch(() => {}).finally(() => {
        this.active--;
        if (!this.cancelled) this.pump();
        this.publish();
      });
    }
  }
  async execute(job) {
    job.status = 'running'; job.phase = 'parse'; job.message = '开始登录'; job.startedAt = this.now();
    this.publish();
    const controller = new AbortController(); this.controllers.set(job.id, controller);
    let session = null;
    try {
      const text = job.reason === 'reauth' || !job.credential ? this.store.get(job.email) : job.credential;
      const parsed = parseCredential(text);
      if (typeof this.createCockpit !== 'function' || typeof this.createBrowser !== 'function') throw new Error('自动登录组件未初始化');
      const cockpit = this.createCockpit(this.cockpitPort());
      this.phase(job, 'cockpit', '正在连接 Cockpit');
      try { await cockpit.connect(); }
      catch (error) {
        if (!this.reconnectCockpit || !['debug_unreachable', 'debug_starting'].includes(error.code)) throw error;
        this.phase(job, 'cockpit', 'Cockpit 后台未就绪，正在以调试端口启动');
        await this.reconnectCockpit();
        await cockpit.connect();
      }
      const broker = await this.ensureBroker();
      session = broker.createSession();
      const verifier = session.verifier; const redirectUri = session.redirectUri;
      const browser = this.createBrowser();
      this.phase(job, 'browser', '正在启动无痕浏览器');
      await browser.run({
        authUrl: session.authUrl, email: parsed.email, password: parsed.password,
        totpSecret: parsed.totpSecret, pickupUrl: parsed.pickupUrl,
        onProgress: event => this.phase(job, event.phase, event.message),
        requestEmailCode: info => this.askEmailCode(job, info),
        onCredentialUpdate: ({ pickupUrl }) => this.updatePickup(job.email, pickupUrl),
        signal: controller.signal,
      });
      this.phase(job, 'callback', '等待 OAuth 回调');
      const { code } = await session.waitForCode(controller.signal);
      session = null;
      this.phase(job, 'exchange', '正在交换令牌');
      const tokens = await this.exchange({ code, verifier, redirectUri, fetchImpl: this.netFetch });
      this.phase(job, 'import', '正在写入 Cockpit');
      const account = await cockpit.addAccountWithToken(tokens);
      this.store.recordSuccess(job.email, account.id, this.now());
      try { this.monitor.clearQuotaError?.(account.id); } catch { /* stale display only */ }
      job.account = publicAccount(account); job.status = 'success'; job.phase = 'done'; job.message = `已导入 Cockpit：${account.email || job.email}`; job.finishedAt = this.now();
      this.monitor.refreshAccounts().catch(() => {});
    } catch (error) {
      const classification = classifyAuthError(error);
      job.status = 'failed'; job.phase = 'failed'; job.error = String(error?.message || error); job.errorCode = classification.code; job.message = classification.label; job.finishedAt = this.now();
      try { this.store.recordFailure(job.email, { code: classification.code, message: job.error, at: this.now(), cooldownMs: this.settings.cooldownMinutes * 60000 }); } catch { /* ignore */ }
      if (job.reason === 'reauth') {
        try { this.monitor.notifyReauthFailure({ email: job.email, errorCode: classification.code, error: job.error }); } catch { /* ignore */ }
      }
    } finally {
      if (session) { try { session.cancel(); } catch { /* ignore */ } }
      this.controllers.delete(job.id);
      this.publish();
    }
  }
  phase(job, phase, message) {
    job.phase = phase; job.message = message; this.publish();
  }
  updatePickup(email, pickupUrl) {
    try {
      const text = this.store.get(email);
      this.store.upsert(withPickupUrl(text, pickupUrl));
      this.publish();
    } catch { /* keep the login running even if persistence fails */ }
  }
  askEmailCode(job, { email, hasPickupUrl, reason }) {
    job.status = 'pending';
    const request = { jobId: job.id, email, hasPickupUrl: !!hasPickupUrl, reason: String(reason || '需要邮箱验证码'), requestedAt: this.now() };
    this.pending.push(request);
    this.publish();
    this.onPending(request);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(job.id);
        this.pending = this.pending.filter(item => item.jobId !== job.id);
        job.status = 'running';
        this.publish();
        reject(new Error('等待邮箱验证码超时，请补充接码链接或验证码后重试'));
      }, PENDING_TIMEOUT_MS);
      timer.unref?.();
      this.waiters.set(job.id, {
        resolve: answer => {
          clearTimeout(timer);
          this.pending = this.pending.filter(item => item.jobId !== job.id);
          job.status = 'running';
          this.publish();
          resolve(answer);
        },
        reject: error => { clearTimeout(timer); this.waiters.delete(job.id); reject(error); },
      });
    });
  }
  provideEmailCode({ email, url = '', code = '' }) {
    const key = String(email || '').toLowerCase();
    const request = this.pending.find(item => item.email.toLowerCase() === key);
    if (!request) throw new Error('没有等待验证码的账号');
    const cleanCode = String(code || '').trim();
    let cleanUrl = '';
    if (url) {
      let parsed;
      try { parsed = new URL(String(url).trim()); } catch { throw new Error('接码网址无效'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('接码网址必须以 http(s) 开头');
      cleanUrl = parsed.href;
    }
    if (!cleanCode && !cleanUrl) throw new Error('请填写接码网址或验证码');
    if (cleanCode && !/^\d{4,8}$/.test(cleanCode)) throw new Error('验证码应为 4–8 位数字');
    const waiter = this.waiters.get(request.jobId);
    if (!waiter) throw new Error('该验证码请求已失效');
    waiter.resolve({ code: cleanCode, url: cleanUrl });
    this.waiters.delete(request.jobId);
    return this.snapshot();
  }
  cancelAll() {
    this.cancelled = true;
    this.queue = []; this.queue.length = 0;
    for (const controller of this.controllers.values()) controller.abort();
    for (const waiter of this.waiters.values()) waiter.reject(new Error('已取消'));
    this.waiters.clear(); this.pending = [];
    for (const job of this.jobs) if (job.status === 'queued') { job.status = 'failed'; job.error = '已取消'; job.errorCode = 'cancelled'; }
    this.publish();
    this.cancelled = false;
  }
  async shutdown() { this.cancelAll(); if (this.broker) await this.broker.stop(); }
}
