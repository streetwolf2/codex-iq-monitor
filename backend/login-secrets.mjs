// Encrypted local storage for every credential line used by auto login.
// One row per email; plaintext credentials never enter snapshots or logs.
import { parseCredential } from './auto-login.mjs';

export class LoginSecrets {
  constructor(database, encryption) {
    this.db = database; this.encryption = encryption;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auto_accounts (
        email TEXT PRIMARY KEY COLLATE NOCASE,
        value BLOB NOT NULL,
        account_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        has_pickup_url INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_login_at INTEGER,
        last_error TEXT,
        last_error_code TEXT,
        fail_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER
      );
    `);
    this.migrateLegacy();
  }
  available() { return this.encryption.isEncryptionAvailable(); }
  migrateLegacy() {
    if (!this.available()) return;
    let exists = false;
    try { exists = !!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='login_credential'").get(); } catch { return; }
    if (!exists) return;
    try {
      const row = this.db.prepare('SELECT value FROM login_credential WHERE id=1').get();
      if (row) {
        const text = this.encryption.decryptString(Buffer.from(row.value));
        this.upsert(text);
      }
      this.db.exec('ALTER TABLE login_credential RENAME TO login_credential_migrated');
    } catch { /* keep the old row for a later retry */ }
  }
  list() {
    return this.db.prepare(`SELECT email, account_id AS accountId, enabled, has_pickup_url AS hasPickupUrl,
      created_at AS createdAt, updated_at AS updatedAt, last_login_at AS lastLoginAt,
      last_error AS lastError, last_error_code AS errorCode, fail_count AS failCount, next_attempt_at AS nextAttemptAt
      FROM auto_accounts ORDER BY updated_at DESC`).all().map(row => ({ ...row, enabled: !!row.enabled, hasPickupUrl: !!row.hasPickupUrl }));
  }
  has(email) {
    const key = String(email || '').trim();
    if (!key) return false;
    return !!this.db.prepare('SELECT 1 FROM auto_accounts WHERE email=?').get(key);
  }
  get(email) {
    if (!this.available()) throw new Error('Windows 本地加密不可用，无法读取已保存的密钥账号串');
    const row = this.db.prepare('SELECT value FROM auto_accounts WHERE email=?').get(String(email || '').trim());
    if (!row) throw new Error('未找到该账号的密钥账号串');
    try { return this.encryption.decryptString(Buffer.from(row.value)); }
    catch { throw new Error('密钥账号串无法解密，请重新填写'); }
  }
  upsert(text, at = Date.now()) {
    if (!this.available()) throw new Error('Windows 本地加密不可用，不能保存密钥账号串');
    const parsed = parseCredential(text);
    const email = parsed.email;
    const existing = this.db.prepare('SELECT created_at FROM auto_accounts WHERE email=?').get(email);
    this.db.prepare(`INSERT INTO auto_accounts(email,value,enabled,has_pickup_url,created_at,updated_at,last_error,last_error_code,fail_count,next_attempt_at)
      VALUES(?,?,1,?,?,?,NULL,NULL,0,NULL)
      ON CONFLICT(email) DO UPDATE SET value=excluded.value, enabled=1, has_pickup_url=excluded.has_pickup_url,
        updated_at=excluded.updated_at, last_error=NULL, last_error_code=NULL, fail_count=0, next_attempt_at=NULL`)
      .run(email, this.encryption.encryptString(text), parsed.pickupUrl ? 1 : 0, existing?.created_at ?? at, at);
    return { email, created: !existing, hasPickupUrl: !!parsed.pickupUrl };
  }
  remove(email) {
    this.db.prepare('DELETE FROM auto_accounts WHERE email=?').run(String(email || '').trim());
  }
  setEnabled(email, enabled) {
    const key = String(email || '').trim();
    if (enabled) {
      this.db.prepare('UPDATE auto_accounts SET enabled=1, fail_count=0, last_error=NULL, last_error_code=NULL, next_attempt_at=NULL WHERE email=?').run(key);
    } else {
      this.db.prepare('UPDATE auto_accounts SET enabled=0, next_attempt_at=NULL WHERE email=?').run(key);
    }
  }
  recordSuccess(email, accountId, at = Date.now()) {
    this.db.prepare('UPDATE auto_accounts SET account_id=?, last_login_at=?, last_error=NULL, last_error_code=NULL, fail_count=0, next_attempt_at=NULL, updated_at=? WHERE email=?')
      .run(accountId || null, at, at, String(email || '').trim());
  }
  recordFailure(email, { code = 'unknown', message = '', at = Date.now(), cooldownMs = 30 * 60 * 1000 } = {}) {
    const row = this.db.prepare('SELECT fail_count FROM auto_accounts WHERE email=?').get(String(email || '').trim());
    if (!row) return;
    const failCount = Math.min(Number(row.fail_count || 0) + 1, 20);
    const banned = code === 'banned';
    const delay = Math.min(cooldownMs * 2 ** Math.min(failCount - 1, 5), 24 * 60 * 60 * 1000);
    this.db.prepare('UPDATE auto_accounts SET last_error=?, last_error_code=?, fail_count=?, next_attempt_at=?, enabled=?, updated_at=? WHERE email=?')
      .run(message.slice(0, 500), code, failCount, banned ? null : at + delay, banned ? 0 : 1, at, String(email || '').trim());
  }
  clearFailure(email) {
    this.db.prepare('UPDATE auto_accounts SET last_error=NULL, last_error_code=NULL, fail_count=0, next_attempt_at=NULL WHERE email=?').run(String(email || '').trim());
  }
}
