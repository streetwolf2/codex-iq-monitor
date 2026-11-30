// Only encrypted SMTP authorization is persisted. Never included in snapshots.
export class NotificationSecrets {
  constructor(database, encryption) {
    this.db = database; this.encryption = encryption;
    this.db.exec('CREATE TABLE IF NOT EXISTS notification_secret (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, value BLOB NOT NULL)');
  }
  available() { return this.encryption.isEncryptionAvailable(); }
  has(scope) { return this.available() && !!this.db.prepare('SELECT id FROM notification_secret WHERE id=1 AND scope=?').get(scope); }
  get(scope) {
    if (!this.available()) throw new Error('Windows 本地加密不可用，无法读取 SMTP 授权码');
    const row = this.db.prepare('SELECT value FROM notification_secret WHERE id=1 AND scope=?').get(scope);
    if (!row) throw new Error('请先保存当前 SMTP 账号的授权码');
    try { return this.encryption.decryptString(Buffer.from(row.value)); }
    catch { throw new Error('SMTP 授权码无法解密，请重新填写'); }
  }
  set(scope, value) {
    if (!this.available()) throw new Error('Windows 本地加密不可用，不能保存 SMTP 授权码');
    this.db.prepare('INSERT OR REPLACE INTO notification_secret(id,scope,value) VALUES(1,?,?)').run(scope, this.encryption.encryptString(value));
  }
}
