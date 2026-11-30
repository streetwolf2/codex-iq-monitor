import { mkdirSync } from 'node:fs';
import { defaultConfig } from './config.mjs';
import { emptyUsage, mergeUsage, runUsage } from './usage.mjs';
import { openMonitorDatabase } from './storage-startup.mjs';

export class MonitorStore {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    this.db = openMonitorDatabase(directory);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS statuses (account_id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS balances (scope TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, finished_at INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS runs_account_time ON runs(account_id, finished_at DESC);
      CREATE TABLE IF NOT EXISTS token_totals (scope TEXT PRIMARY KEY, source_dir TEXT NOT NULL, account_id TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS token_totals_source ON token_totals(source_dir);
      CREATE TABLE IF NOT EXISTS token_accounted_runs (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS detection_latest (scope TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS evaluation_latest (scope TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, state TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_meta (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version=3;`);
    // Backfill retained old records once; dedup survives history pruning/restarts.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of this.db.prepare('SELECT value FROM runs ORDER BY finished_at').all()) {
        const run = JSON.parse(row.value); this.accountUsage(run); this.trackDetection(run);
      }
      const interrupted = this.db.prepare("UPDATE notifications SET state='failed' WHERE state='sending'").run();
      if (interrupted.changes) this.setMeta('notification-status', { ...(this.getMeta('notification-status') || {}), error: '上次邮件发送被中断，发送结果未知，请检查收件箱' });
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); this.db.close(); throw error; }
  }
  loadConfig() {
    const row = this.db.prepare('SELECT value FROM settings WHERE id=1').get();
    return row ? JSON.parse(row.value) : defaultConfig();
  }
  saveConfig(config) { this.db.prepare('INSERT OR REPLACE INTO settings(id,value) VALUES(1,?)').run(JSON.stringify(config)); }
  statuses() { return Object.fromEntries(this.db.prepare('SELECT account_id,value FROM statuses').all().map(row => [row.account_id, JSON.parse(row.value)])); }
  saveStatus(status) { this.db.prepare('INSERT OR REPLACE INTO statuses(account_id,value) VALUES(?,?)').run(status.accountId, JSON.stringify(status)); }
  getBalance(scope) { const row = this.db.prepare('SELECT value FROM balances WHERE scope=?').get(scope); return row ? JSON.parse(row.value) : null; }
  saveBalance(scope, balance) { this.db.prepare('INSERT OR REPLACE INTO balances(scope,value) VALUES(?,?)').run(scope, JSON.stringify(balance)); }
  getMeta(id) { const row = this.db.prepare('SELECT value FROM runtime_meta WHERE id=?').get(id); return row ? JSON.parse(row.value) : null; }
  setMeta(id, value) { this.db.prepare('INSERT OR REPLACE INTO runtime_meta(id,value) VALUES(?,?)').run(id, JSON.stringify(value)); }
  trackDetection(run) {
    const summary = { id: run.id, accountId: run.accountId, sourceDir: run.sourceDir || '', model: run.model, effort: run.effort,
      finishedAt: run.finishedAt, evaluationKey: run.evaluationKey, verdict: run.verdict, error: run.error };
    const modelScope = JSON.stringify([run.sourceDir || '', run.accountId, run.model, run.effort]);
    const evaluationScope = JSON.stringify([run.sourceDir || '', run.accountId, run.evaluationKey]);
    for (const [table, scope] of [['detection_latest', modelScope], ['evaluation_latest', evaluationScope]]) {
      const row = this.db.prepare(`SELECT value FROM ${table} WHERE scope=?`).get(scope);
      if (!row || JSON.parse(row.value).finishedAt <= run.finishedAt) {
        const value = table === 'evaluation_latest' && !run.verdict && row ? { ...summary, verdict: JSON.parse(row.value).verdict } : summary;
        this.db.prepare(`INSERT OR REPLACE INTO ${table}(scope,value) VALUES(?,?)`).run(scope, JSON.stringify(value));
      }
    }
  }
  latestDetection(source, id, model, effort) {
    const row = this.db.prepare('SELECT value FROM detection_latest WHERE scope=?').get(JSON.stringify([source, id, model, effort]));
    return row ? JSON.parse(row.value) : null;
  }
  latestEvaluation(source, id, key) {
    const row = this.db.prepare('SELECT value FROM evaluation_latest WHERE scope=?').get(JSON.stringify([source, id, key]));
    return row ? JSON.parse(row.value) : null;
  }
  enqueueNotification(notice) {
    this.db.prepare('INSERT OR IGNORE INTO notifications(id,created_at,state,value) VALUES(?,?,?,?)').run(notice.id, notice.createdAt, 'pending', JSON.stringify(notice));
  }
  nextNotification() { const row = this.db.prepare("SELECT value FROM notifications WHERE state='pending' ORDER BY created_at LIMIT 1").get(); return row ? JSON.parse(row.value) : null; }
  finishNotification(id, state) {
    this.db.prepare('UPDATE notifications SET state=? WHERE id=?').run(state, id);
    this.db.prepare("DELETE FROM notifications WHERE state IN ('sent','failed','cancelled') AND id NOT IN (SELECT id FROM notifications ORDER BY created_at DESC LIMIT 100)").run();
  }
  accountUsage(run) {
    const added = this.db.prepare('INSERT OR IGNORE INTO token_accounted_runs(id) VALUES(?)').run(run.id);
    if (!added.changes) return;
    const source = run.sourceDir || ''; const scope = JSON.stringify([source, run.accountId]);
    const row = this.db.prepare('SELECT value FROM token_totals WHERE scope=?').get(scope);
    const previous = row ? JSON.parse(row.value) : { total: emptyUsage(), last: null };
    const usage = runUsage(run);
    const value = { total: mergeUsage(previous.total, usage), last: previous.last };
    if (!value.last || run.finishedAt >= value.last.finishedAt) value.last = { runId: run.id, finishedAt: run.finishedAt, usage };
    this.db.prepare('INSERT OR REPLACE INTO token_totals(scope,source_dir,account_id,value) VALUES(?,?,?,?)').run(scope, source, run.accountId, JSON.stringify(value));
  }
  saveUsage(run) {
    this.db.exec('BEGIN IMMEDIATE');
    try { this.accountUsage(run); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  usageForSource(source) {
    return Object.fromEntries(this.db.prepare('SELECT account_id,value FROM token_totals WHERE source_dir=?').all(source).map(row => [row.account_id, JSON.parse(row.value)]));
  }
  saveRun(run, status, notice = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run.tokenUsage = runUsage(run);
      this.db.prepare('INSERT INTO runs(id,account_id,finished_at,value) VALUES(?,?,?,?)').run(run.id, run.accountId, run.finishedAt, JSON.stringify(run));
      this.accountUsage(run);
      this.trackDetection(run);
      if (notice) this.enqueueNotification(notice);
      this.saveStatus(status);
      this.db.prepare('DELETE FROM runs WHERE account_id=? AND id NOT IN (SELECT id FROM runs WHERE account_id=? ORDER BY finished_at DESC LIMIT 100)').run(run.accountId, run.accountId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  history(accountId = '', offset = 0, limit = 20) {
    const rows = accountId
      ? this.db.prepare('SELECT value FROM runs WHERE account_id=? ORDER BY finished_at DESC LIMIT ? OFFSET ?').all(accountId, limit + 1, offset)
      : this.db.prepare('SELECT value FROM runs ORDER BY finished_at DESC LIMIT ? OFFSET ?').all(limit + 1, offset);
    return { items: rows.slice(0, limit).map(row => {
      const run = JSON.parse(row.value); const { questions, ...summary } = run;
      return { ...summary, tokenUsage: runUsage(run) };
    }), hasMore: rows.length > limit };
  }
  getRun(id) { const row = this.db.prepare('SELECT value FROM runs WHERE id=?').get(id); if (!row) return null; const run = JSON.parse(row.value); return { ...run, tokenUsage: runUsage(run) }; }
  close() { this.db.close(); }
}
