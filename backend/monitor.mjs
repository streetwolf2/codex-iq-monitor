import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { listAccounts, readCredential } from './accounts.mjs';
import { defaultConfig, validateConfig, matchesAnswer, evaluationKey, preparePrompt, selectQuestions } from './config.mjs';
import { gradePelicanReply } from './cockpit-benchmark-bundle.mjs';
import { detectQuestion } from './transport.mjs';
import { queryBalance } from './balance.mjs';
import { queryQuota, quotaBlocked } from './quota.mjs';
import { smtpScope } from './notification-config.mjs';
import { poolMail, transitionEvent, sendNotification, authMail } from './notifications.mjs';
import { runUsage, mergeUsage, emptyUsage } from './usage.mjs';
import { Purification } from './purification.mjs';

function quotaAvailable(account) {
  return !quotaBlocked(account);
}

export class Monitor extends EventEmitter {
  constructor(store, dependencies = {}) {
    super(); this.store = store;
    this.list = dependencies.listAccounts || listAccounts;
    this.read = dependencies.readCredential || readCredential;
    this.detect = dependencies.detectQuestion || detectQuestion;
    this.queryQuota = dependencies.queryQuota || queryQuota; this.quotas = new Map(); this.quotaRefresh = null;
    this.queryBalance = dependencies.queryBalance || queryBalance; this.balanceRefresh = null;
    this.now = dependencies.now || Date.now;
    this.secrets = dependencies.notificationSecrets || { available: () => false, has: () => false, get: () => { throw new Error('SMTP 授权码未配置'); } };
    this.sendMail = dependencies.sendNotification || sendNotification; this.mailDrain = null;
    this.notificationStatus = store.getMeta('notification-status') || { lastSentAt: null, lastAttemptAt: null, error: null };
    this.config = validateConfig(store.loadConfig() || defaultConfig());
    this.statuses = store.statuses(); this.accounts = []; this.sourceDir = ''; this.sourceError = null;
    this.epoch = 0; this.revision = 0; this.queue = []; this.running = new Map(); this.refreshing = null; this.closed = false;
    this.lastStartedAt = null; this.pumpTimer = null;
    this.purifier=new Purification(store,{ pool:dependencies.cockpitPool, now:this.now, onChange:()=>{this.updatePoolSchedules();this.broadcast();}, onEvent:(event,id,reason,eventId)=>this.poolEvent(event,id,reason,eventId) });
    for (const state of Object.values(this.statuses)) {
      if (['running', 'queued'].includes(state.phase)) { state.phase = 'interrupted'; state.error = '上次检测被中断'; state.nextRunAt = this.now(); this.store.saveStatus(state); }
    }
  }
  async start() {
    await this.refreshAccounts(); await this.purifier.refresh(true); this.alignSchedules(); await this.refreshQuotas(); await this.tick(); void this.drainNotifications().catch(e => this.problem(e));
    this.timer = setInterval(() => void this.tick().catch(e => this.problem(e)), 2000);
    this.accountTimer = setInterval(() => void this.refreshAccounts().catch(e => this.problem(e)), 15000);
    this.quotaTimer = setInterval(() => void this.refreshQuotas().catch(e => this.problem(e)), 120000);
  }
  problem(error) { this.sourceError = `本地状态无法更新：${error.message}`; this.broadcast(); }
  key() { return evaluationKey({ ...this.config, sourceDir: this.sourceDir }); }
  snapshot() {
    return structuredClone({ config: this.config, accounts: this.accounts, sourceDir: this.sourceDir, sourceError: this.sourceError,
      statuses: this.statuses, tokenUsage: this.store.usageForSource(this.sourceDir),
      poolStatus:this.purifier.snapshot(),
      notificationStatus: { ...this.notificationStatus, secretAvailable: this.secrets.available(), hasPassword: this.secrets.has(smtpScope(this.config.notifications)) },
      revision: this.revision, runningCount: this.running.size, queuedCount: this.queue.length });
  }
  broadcast() { this.revision++; this.emit('state', this.snapshot()); }
  async refreshAccounts() {
    if (this.refreshing) return this.refreshing;
    const epoch = this.epoch;
    this.refreshing = (async () => {
      const source = await this.list(this.config.sourceDir);
      if (this.closed || epoch !== this.epoch) return;
      const sourceChanged = this.sourceDir && this.sourceDir !== source.sourceDir;
      if (sourceChanged) this.cancelAll();
      this.accounts = this.withBalances(source.accounts, source.sourceDir); this.sourceDir = source.sourceDir; this.sourceError = source.sourceError;
      this.purifier.configure(this.config,this.sourceDir,this.accounts,this.key());
      const existing = new Set(this.accounts.filter(x => x.available).map(x => x.id));
      this.queue = this.queue.filter(id => existing.has(id));
      for (const [id, job] of this.running) if (!existing.has(id)) job.controller.abort();
      this.broadcast();
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
  async getState() { await this.refreshAccounts(); await this.purifier.refresh(); return this.snapshot(); }
  async refreshQuotas() {
    if (this.quotaRefresh) return this.quotaRefresh;
    const root = this.sourceDir; const epoch = this.epoch;
    const ids = this.accounts.filter(a => a.kind === 'OAuth' && a.available && this.config.accountIds.includes(a.id)).map(a => a.id);
    let next = 0;
    this.quotaRefresh = (async () => {
      const worker = async () => {
        while (next < ids.length && !this.closed && epoch === this.epoch) {
          const id = ids[next++];
          try { this.applyQuota(id, root, await this.queryQuota(await this.read(root, id), root), epoch); }
          catch (error) { this.applyQuota(id, root, { quotaError: error.message }, epoch); }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    })().finally(() => { this.quotaRefresh = null; });
    return this.quotaRefresh;
  }
  applyQuota(id, root, value, epoch) {
    if (this.closed || epoch !== this.epoch || root !== this.sourceDir) return;
    const scope = JSON.stringify([root, id]); this.quotas.set(scope, { ...this.quotas.get(scope), ...value });
    this.accounts = this.accounts.map(a => a.id === id ? { ...a, ...this.quotas.get(scope) } : a);
    this.broadcast();
  }
  clearQuotaError(id) {
    if (typeof id !== 'string' || !id) return;
    for (const [scope, value] of this.quotas) if (scope.includes(id)) this.quotas.set(scope, { ...value, quotaError: null });
    this.accounts = this.accounts.map(account => account.id === id ? { ...account, quotaError: null } : account);
    this.broadcast();
  }
  withBalances(accounts, root) {
    return accounts.map(account => {
      if (account.kind !== 'API Key') return { ...account, ...this.quotas.get(JSON.stringify([root, account.id])) };
      const cached = this.store.getBalance(JSON.stringify([root, account.id]));
      return cached && (!account.balance || (cached.updatedAt || 0) >= (account.balance.updatedAt || 0)) ? { ...account, balance: cached } : account;
    });
  }
  async refreshBalances() {
    if (this.balanceRefresh) return this.balanceRefresh;
    const root = this.sourceDir; const epoch = this.epoch;
    this.balanceRefresh = (async () => {
      const ids = this.accounts.filter(account => account.kind === 'API Key' && account.available).map(account => account.id);
      let next = 0;
      const worker = async () => {
        while (next < ids.length && !this.closed && root === this.sourceDir && epoch === this.epoch) {
          const id = ids[next++]; const scope = JSON.stringify([root, id]); let balance;
          try { balance = await this.queryBalance(await this.read(root, id), root); }
          catch (error) { balance = { ...(this.store.getBalance(scope) || this.accounts.find(account => account.id === id)?.balance), error: error.message || '余额查询失败', updatedAt: this.now() }; }
          if (this.closed || root !== this.sourceDir || epoch !== this.epoch) return;
          this.store.saveBalance(scope, balance);
          this.accounts = this.accounts.map(account => account.id === id ? { ...account, balance } : account); this.broadcast();
        }
      };
      await Promise.all([worker(), worker(), worker()]); return this.snapshot();
    })().finally(() => { this.balanceRefresh = null; });
    return this.balanceRefresh;
  }
  async saveConfig(input) {
    const next = validateConfig(input);
    const secretInput = input.smtpPassword;
    if (secretInput !== undefined && (typeof secretInput !== 'string' || secretInput.length > 1024 || /[\r\n]/.test(secretInput))) throw new Error('SMTP 授权码格式无效');
    // Validate the source and selected account availability before enabling.
    const source = await this.list(next.sourceDir);
    if (next.enabled && source.sourceError) throw new Error(source.sourceError);
    const ids = new Set(source.accounts.filter(a => a.available).map(a => a.id));
    if (next.enabled && !next.accountIds.some(id => ids.has(id))) throw new Error('所选账号没有可用凭据，请在 Cockpit 中更新后刷新');
    const scope = smtpScope(next.notifications);
    if (next.notifications.enabled && !secretInput && !this.secrets.has(scope)) throw new Error('开启邮件通知前请填写当前 SMTP 账号的授权码');
    if (secretInput) this.secrets.set(scope, secretInput);
    this.store.saveConfig(next); // write must succeed before activation
    const nextKey = evaluationKey({ ...next, sourceDir: source.sourceDir });
    const changed = nextKey !== this.key() || JSON.stringify(next.accountIds) !== JSON.stringify(this.config.accountIds);
    if (changed || !next.enabled) this.cancelAll();
    this.config = next;
    this.accounts = this.withBalances(source.accounts, source.sourceDir); this.sourceDir = source.sourceDir; this.sourceError = source.sourceError;
    this.purifier.configure(this.config,this.sourceDir,this.accounts,this.key());
    this.alignSchedules();
    this.broadcast(); await this.tick(); return this.snapshot();
  }
  alignSchedules() {
    for (const id of this.config.accountIds) {
      const latest = this.store.latestDetection(this.sourceDir, id, this.config.model, this.config.effort);
      const state = this.statuses[id] || { accountId: id, phase: 'idle' };
      state.nextRunAt = latest ? this.purifier.next(id,latest.finishedAt) : this.now();
      state.scheduleModel = this.config.model; state.scheduleEffort = this.config.effort;
      if (latest) state.scheduleLastCheckedAt = latest.finishedAt;
      else state.scheduleLastCheckedAt = null;
      this.statuses[id] = state; this.store.saveStatus(state);
    }
  }
  notificationUpdate(change) {
    this.notificationStatus = { ...this.notificationStatus, ...change }; this.store.setMeta('notification-status', this.notificationStatus); this.broadcast();
  }
  updatePoolSchedules(){if(!this.purifier?.config)return;for(const id of this.config.accountIds){const state=this.statuses[id];if(state?.scheduleLastCheckedAt&&state.scheduleModel===this.config.model&&state.scheduleEffort===this.config.effort&&!['running','queued'].includes(state.phase)){state.nextRunAt=this.purifier.next(id,state.scheduleLastCheckedAt);this.store.saveStatus(state);}}}
  poolEvent(event,id,reason,eventId){const settings=this.config.notifications;if(!settings.enabled||event==='pool_added'&&!settings.onPoolAdded||event==='pool_removed'&&!settings.onPoolRemoved)return;const account=this.accounts.find(a=>a.id===id);const run={accountId:id,accountName:account?.name||id,poolReason:reason};this.store.enqueueNotification({id:eventId||randomUUID(),event,createdAt:this.now(),smtp:settings,...poolMail(this.snapshot(),event,run)});queueMicrotask(()=>{if(!this.closed)void this.drainNotifications().catch(e=>this.problem(e));});}
  notifyReauthFailure({ email, errorCode = 'unknown', error = '' } = {}) {
    const settings = this.config.notifications;
    if (!settings.enabled || !settings.onReauthFailed) return false;
    const account = this.accounts.find(candidate => candidate.email && candidate.email.toLowerCase() === String(email).toLowerCase());
    const notice = { id: randomUUID(), event: errorCode === 'banned' ? 'auth_banned' : 'reauth_failed', createdAt: this.now(), smtp: settings,
      ...authMail(this.snapshot(), { email, account, errorCode, error }) };
    this.store.enqueueNotification(notice);
    queueMicrotask(() => { if (!this.closed) void this.drainNotifications().catch(cause => this.problem(cause)); });
    return true;
  }
  async checkPool(){await this.purifier.check();return this.snapshot();}
  async launchCockpit(){await this.purifier.launch();await this.purifier.refresh(true);return this.snapshot();}
  async resumePool(id){await this.purifier.resume(id);return this.snapshot();}
  async includeAccount(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id) || this.config.accountIds.includes(id)) return this.snapshot();
    const next = { ...this.config, accountIds: [...this.config.accountIds, id] };
    this.store.saveConfig(next); this.config = next; this.alignSchedules(); this.broadcast();
    return this.snapshot();
  }
  async testNotification() {
    const settings = this.config.notifications;
    if (!settings.smtpHost || !settings.sender || !settings.recipient) throw new Error('请先填写并保存邮件通知设置');
    if (!this.secrets.has(smtpScope(settings))) throw new Error('请先保存 SMTP 授权码');
    const notice = { id: randomUUID(), event: 'test', createdAt: this.now(), smtp: settings, ...poolMail(this.snapshot(), 'test') };
    this.store.enqueueNotification(notice); await this.drainNotifications();
    if (this.notificationStatus.error) throw new Error(this.notificationStatus.error);
    return this.snapshot();
  }
  async drainNotifications() {
    if (this.mailDrain) return this.mailDrain;
    this.mailDrain = (async () => {
      while (!this.closed) {
        const notice = this.store.nextNotification(); if (!notice) break;
        const current = this.config.notifications;
        if (smtpScope(current) !== smtpScope(notice.smtp) || current.recipient !== notice.smtp.recipient || !current.enabled && notice.event !== 'test' || notice.event==='pool_added'&&!current.onPoolAdded || notice.event==='pool_removed'&&!current.onPoolRemoved || ['reauth_failed','auth_banned'].includes(notice.event)&&!current.onReauthFailed) {
          this.store.finishNotification(notice.id, 'cancelled'); continue;
        }
        this.store.finishNotification(notice.id, 'sending'); this.notificationUpdate({ lastAttemptAt: this.now(), error: null });
        try {
          await this.sendMail(notice.smtp, this.secrets.get(smtpScope(notice.smtp)), notice);
          this.store.finishNotification(notice.id, 'sent'); this.notificationUpdate({ lastSentAt: this.now(), error: null });
        } catch (error) {
          this.store.finishNotification(notice.id, 'failed');
          const message = ['SMTP 认证失败，请检查发件邮箱、用户名及授权码', 'SMTP 连接失败，请检查服务器、端口和加密方式', '邮件发送失败，请检查 SMTP 配置及收件邮箱', '请先保存当前 SMTP 账号的授权码', 'SMTP 授权码无法解密，请重新填写'].includes(error.message) ? error.message : '邮件发送失败，请检查 SMTP 设置';
          this.notificationUpdate({ error: message });
        }
      }
    })().finally(() => { this.mailDrain = null; });
    return this.mailDrain;
  }
  cancelAll() {
    clearTimeout(this.pumpTimer); this.pumpTimer = null;
    this.epoch++; this.queue = [];
    for (const job of this.running.values()) job.controller.abort();
    // Keep jobs in the running map until their finally blocks release the slot.
    for (const state of Object.values(this.statuses)) if (['queued', 'running'].includes(state.phase)) {
      state.phase = 'cancelled'; state.error = null; state.scheduledAt = null; this.store.saveStatus(state);
    }
  }
  async setEnabled(enabled) { return this.saveConfig({ ...this.config, enabled: !!enabled }); }
  async runNow(ids = this.config.accountIds) {
    if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => !this.config.accountIds.includes(id))) throw new Error('请先在设置中保存要检测的账号');
    if (this.sourceError) throw new Error(this.sourceError);
    const available = new Set(this.accounts.filter(x => x.available && quotaAvailable(x)).map(x => x.id));
    let count = 0;
    for (const id of ids) if (available.has(id) && !this.running.has(id) && !this.queue.includes(id)) { this.enqueue(id); count++; }
    if (!count && !ids.some(id => this.running.has(id) || this.queue.includes(id))) throw new Error('没有可检测的账号，请检查选择和授权状态');
    this.pump(); this.broadcast(); return { queued: count };
  }
  enqueue(id,trigger='manual') {
    this.queue.push(id);
    const base = this.config.staggerEnabled && this.lastStartedAt !== null ? Math.max(this.now(), this.lastStartedAt + this.config.staggerSeconds * 1000) : this.now();
    const scheduledAt = base + (this.config.staggerEnabled ? (this.queue.length - 1) * this.config.staggerSeconds * 1000 : 0);
    this.statuses[id] = { ...this.statuses[id], accountId: id, phase: 'queued', error: null, scheduledAt,trigger };
    this.store.saveStatus(this.statuses[id]);
  }
  async tick() {
    if (this.closed) return;
    await this.purifier.refresh();
    if (this.config.enabled && !this.sourceError) {
      for (const account of this.accounts) {
        if (!this.config.accountIds.includes(account.id) || !account.available || !quotaAvailable(account) || this.running.has(account.id) || this.queue.includes(account.id)) continue;
        const state = this.statuses[account.id];
        if (!state || !state.nextRunAt || state.nextRunAt <= this.now()) this.enqueue(account.id,'automatic');
      }
    }
    this.pump();
  }
  pump() {
    if (this.closed) return;
    clearTimeout(this.pumpTimer); this.pumpTimer = null;
    while (this.running.size < this.config.concurrency && this.queue.length) {
      const wait = this.config.staggerEnabled && this.lastStartedAt !== null ? this.lastStartedAt + this.config.staggerSeconds * 1000 - this.now() : 0;
      if (wait > 0) {
        this.pumpTimer = setTimeout(() => { this.pumpTimer = null; this.pump(); }, wait);
        this.pumpTimer.unref?.(); break;
      }
      const id = this.queue.shift();
      if (this.running.has(id)) continue;
      if (!quotaAvailable(this.accounts.find(a => a.id === id) || {})) { this.statuses[id].phase = 'quota_exhausted'; this.store.saveStatus(this.statuses[id]); continue; }
      this.lastStartedAt = this.now();
      const controller = new AbortController(); const epoch = this.epoch;
      const job = { controller, epoch, promise: null }; this.running.set(id, job);
      job.promise = this.run(id, controller, epoch).catch(e => this.problem(e)).finally(() => {
        if (this.running.get(id) === job) this.running.delete(id);
        if (!this.closed) { this.pump(); this.broadcast(); }
      });
    }
    this.broadcast();
  }
  async run(id, controller, epoch) {
    const config = structuredClone(this.config); const sourceDir = this.sourceDir; const key = this.key();
    const questions = selectQuestions(config);
    const account = this.accounts.find(a => a.id === id);
    const startedAt = this.now(); const run = { id: randomUUID(), accountId: id, accountName: account?.name || id, sourceDir,
      startedAt, model: config.model, effort: config.effort, antiMatch: config.antiMatch, questions: [], totalCount: questions.length, matchedCount: 0, verdict: null, error: null, evaluationKey: key };
    run.trigger=this.statuses[id]?.trigger || 'manual';
    this.statuses[id] = { ...this.statuses[id], accountId: id, phase: 'running', error: null, runId: run.id, startedAt, scheduledAt: null };
    this.store.saveStatus(this.statuses[id]); this.broadcast();
    let quotaUnavailable = false;
    try {
      for (const question of questions) {
        if (controller.signal.aborted) throw new Error('cancelled');
        // Re-read each time. No credential is cached, migrated, refreshed or persisted.
        const credentials = await this.read(sourceDir, id);
        if (account?.kind === 'OAuth' && !quotaUnavailable) {
          let quota = null;
          try { quota = await this.queryQuota(credentials, sourceDir, controller.signal); }
          catch (error) {
            // A 401 from the quota endpoint can mean the subscription/usage API is
            // unavailable while the account's Codex requests still work. Do not
            // treat that as lost authorization or block the actual detection.
            if (!/HTTP\s*401/i.test(String(error.message))) throw error;
            quotaUnavailable = true;
            this.applyQuota(id, sourceDir, { quotaError: error.message }, epoch);
          }
          if (quota) {
            this.applyQuota(id, sourceDir, quota, epoch);
            if (quotaBlocked({ ...account, ...quota })) { run.errorCode = 'quota_exhausted'; throw new Error('额度已耗尽，已跳过检测'); }
          }
        }
        const prepared = preparePrompt(question.prompt, config.antiMatch);
        const result = { ...question, ...prepared, reply: '', matched: null };
        run.questions.push(result);
        const output = await this.detect(credentials, config, prepared.sentPrompt, sourceDir, controller.signal);
        const grade = question.matchMode === 'benchmark' ? gradePelicanReply(question.prompt, output.reply) : null;
        if (question.matchMode === 'benchmark' && (!grade || grade.status === 'tooLong')) throw new Error('题目评分失败或回复过长');
        const matched = grade ? grade.status === 'passed' : matchesAnswer(output.reply, question.expectedAnswer, question.matchMode);
        const { reply, responseModel, responseId, usage } = output;
        Object.assign(result, { reply, responseModel, responseId, usage, matched });
        if (matched) run.matchedCount++;
      }
      run.verdict = run.matchedCount === run.totalCount ? 'normal' : 'degraded';
    } catch (error) {
      run.error = controller.signal.aborted ? '检测已停止' : error.message || '检测失败';
      run.errorCode = controller.signal.aborted ? 'cancelled' : run.errorCode || error.code || 'account_read_failed';
    }
    run.finishedAt = this.now();
    // Old config replies and removed accounts never overwrite current statuses.
    if (this.closed || epoch !== this.epoch || key !== this.key()) { this.store.saveUsage(run); return; }
    const status = { ...this.statuses[id], accountId: id, runId: run.id, phase: run.errorCode === 'cancelled' ? 'cancelled' : run.error ? 'failed' : 'idle',
      lastCheckedAt: run.finishedAt, error: run.error, errorCode: run.errorCode || null,
      scheduleModel: config.model, scheduleEffort: config.effort, scheduleLastCheckedAt: run.finishedAt,
      nextRunAt: this.purifier.next(id,run.finishedAt) };
    if (run.verdict) Object.assign(status, { verdict: run.verdict, matchedCount: run.matchedCount, totalCount: run.totalCount, evaluationKey: key, lastSuccessfulAt: run.finishedAt });
    const previous = this.store.latestEvaluation(sourceDir, id, key);
    const event = transitionEvent(previous, run, this.config.notifications);
    const snap = this.snapshot(); snap.statuses[id] = status;
    const currentUsage = runUsage(run);
    snap.tokenUsage[id] = { total: mergeUsage(snap.tokenUsage[id]?.total || emptyUsage(), currentUsage), last: { runId: run.id, finishedAt: run.finishedAt, usage: currentUsage } };
    let notice = null;
    if (event) notice = { id: run.id, event, createdAt: this.now(), smtp: this.config.notifications, ...poolMail(snap, event, run) };
    this.store.saveRun(run, status, notice); this.statuses[id] = status; this.broadcast();
    void this.purifier.observe(run).catch(()=>{});
    if (notice) void this.drainNotifications().catch(e => this.problem(e));
  }
  history(accountId, offset = 0) {
    if (typeof accountId !== 'string' || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000) throw new Error('历史查询参数无效');
    return this.store.history(accountId, offset);
  }
  getRun(id) { if (typeof id !== 'string' || id.length > 160) throw new Error('记录标识无效'); return this.store.getRun(id); }
  async shutdown() {
    this.closed = true; clearInterval(this.timer); clearInterval(this.accountTimer); clearInterval(this.quotaTimer); this.cancelAll();
    await this.purifier.shutdown();
    await Promise.allSettled([...this.running.values()].map(job => job.promise).concat(this.balanceRefresh || [], this.quotaRefresh || [], this.mailDrain || [])); this.store.close();
  }
}
