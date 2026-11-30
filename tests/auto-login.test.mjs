import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCredential, parseBatch, classifyAuthError, withPickupUrl,
  totpCode, extractEmailCode, fetchEmailCode, publicAccount, runAutoLogin,
} from '../backend/auto-login.mjs';
import { authMail } from '../backend/notifications.mjs';
import { defaultNotifications, validateNotifications } from '../backend/notification-config.mjs';

const FIRST = 'demo.user@example.com----DemoPass-123----JBSWY3DPEHPK3PXP---------------https://mail.example.com/show/demo-token/demo.pickup+tag@example.com';
const SECOND = 'demo.two@example.com----Str0ng&Pass%9----KRSXG5CTMVRXEZLU';

test('parses both seller credential shapes', () => {
  const first = parseCredential(FIRST);
  assert.equal(first.email, 'demo.user@example.com');
  assert.equal(first.password, 'DemoPass-123');
  assert.equal(first.totpSecret, 'JBSWY3DPEHPK3PXP');
  assert.equal(first.pickupUrl, 'https://mail.example.com/show/demo-token/demo.pickup+tag@example.com');
  const second = parseCredential(SECOND);
  assert.equal(second.email, 'demo.two@example.com');
  assert.equal(second.password, 'Str0ng&Pass%9');
  assert.equal(second.pickupUrl, '');
  assert.equal(second.maskedEmail, 'de***@example.com');
});

test('rejects malformed credentials with readable errors', () => {
  assert.throws(() => parseCredential(''), /请填写密钥账号串/);
  assert.throws(() => parseCredential('a@b.c----p'), /格式/);
  assert.throws(() => parseCredential('not-an-email----pass----ABCDEFGHIJKLMNOP'), /邮箱无效/);
  assert.throws(() => parseCredential('a@b.c----pass----1234'), /2FA 密钥无效/);
  assert.throws(() => parseCredential('a@b.c----pass----ABCDEFGHIJKLMNOP----ftp://x'), /http/);
});

test('totp matches the RFC 6238 SHA-1 vector', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
  assert.equal(totpCode(secret, { now: 59_000, digits: 8 }), '94287082');
  assert.equal(totpCode(secret, { now: 59_000, digits: 6 }), '287082');
});

test('extracts the verification code from the pickup page markup', () => {
  assert.equal(extractEmailCode('<meta name="verification-code" content="382910">'), '382910');
  assert.equal(extractEmailCode('<div id="verification-code" data-code="491827">-</div>'), '491827');
  assert.equal(extractEmailCode('<div id="verification-code">552211</div>'), '552211');
  assert.equal(extractEmailCode('<div id="verification-code" data-code="">-</div>'), '');
});

test('polls the pickup page until a code appears', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    const html = calls < 3 ? '<meta name="verification-code" content="">' : '<meta name="verification-code" content="204815">';
    return new Response(html, { status: 200 });
  };
  const code = await fetchEmailCode('https://mail.example/show/token/a@b.c', { fetchImpl, sleep: async () => {}, timeoutMs: 10_000 });
  assert.equal(code, '204815');
  assert.equal(calls, 3);
});

test('email code polling without a pickup URL fails clearly', async () => {
  await assert.rejects(() => fetchEmailCode(''), /没有提供接码网址/);
});

test('parses a multi-line batch and reports duplicates and bad lines', () => {
  const batch = parseBatch([
    'a@example.com----pass1----JBSWY3DPEHPK3PXP',
    '',
    'b@example.com----pass2----KRSXG5CTMVRXEZLU----https://mail.example/show/token/b@example.com',
    'a@example.com----pass1----JBSWY3DPEHPK3PXP',
    'bad line without separators',
  ].join('\n'));
  assert.equal(batch.items.length, 2);
  assert.equal(batch.items[0].parsed.email, 'a@example.com');
  assert.equal(batch.items[1].parsed.pickupUrl, 'https://mail.example/show/token/b@example.com');
  assert.equal(batch.duplicates.length, 1);
  assert.equal(batch.duplicates[0].email, 'a@example.com');
  assert.equal(batch.errors.length, 1);
  assert.match(batch.errors[0].error, /格式/);
});

test('classifies banned, password, 2FA, email and network failures', () => {
  assert.equal(classifyAuthError(new Error('Your account has been deactivated')).code, 'banned');
  assert.equal(classifyAuthError(new Error('账号已被封禁')).code, 'banned');
  assert.equal(classifyAuthError(new Error('Incorrect email address or password')).code, 'auth_failed');
  assert.equal(classifyAuthError(new Error('2FA 验证码无效')).code, 'two_factor');
  assert.equal(classifyAuthError(new Error('等待邮箱验证码超时')).code, 'email_code');
  assert.equal(classifyAuthError(new Error('fetch failed')).code, 'network');
  assert.equal(classifyAuthError(new Error('Cockpit 后台连接不可用')).code, 'cockpit');
});

test('withPickupUrl replaces or appends the pickup URL', () => {
  const base = 'a@example.com----pass----JBSWY3DPEHPK3PXP';
  assert.equal(withPickupUrl(base, 'https://mail.example/show/token/a@example.com'),
    `${base}----https://mail.example/show/token/a@example.com`);
  assert.equal(withPickupUrl(`${base}----https://old.example/x`, 'https://new.example/y'),
    `${base}----https://new.example/y`);
  assert.throws(() => withPickupUrl(base, 'ftp://bad'), /http/);
});

test('auth notification mail distinguishes failure and ban', () => {
  const failed = authMail({}, { email: 'a@example.com', errorCode: 'network', error: 'fetch failed' });
  assert.match(failed.subject, /自动重授权失败/);
  assert.match(failed.text, /a@example\.com/);
  assert.match(failed.text, /fetch failed/);
  const banned = authMail({}, { email: 'b@example.com', errorCode: 'banned', error: '账号已被停用' });
  assert.match(banned.subject, /封禁/);
  assert.match(banned.html, /b@example\.com/);
});

test('notification config keeps the reauth event enabled by default', () => {
  const base = defaultNotifications();
  assert.equal(base.onReauthFailed, true);
  const enabled = validateNotifications({ ...base, enabled: true, smtpHost: 'smtp.qq.com', sender: 'sender@qq.com', recipient: 'receiver@qq.com' });
  assert.equal(enabled.onReauthFailed, true);
  const disabled = validateNotifications({ ...enabled, onReauthFailed: false });
  assert.equal(disabled.onReauthFailed, false);
});

test('publicAccount keeps bounded quota and milliseconds timestamp', () => {
  const value = publicAccount({ id: 'codex_1', email: 'a@b.c', plan_type: 'plus', usage_updated_at: 100,
    quota: { hourly_percentage: 100, weekly_percentage: 69, hourly_window_present: true } });
  assert.deepEqual(value, { accountId: 'codex_1', email: 'a@b.c', plan: 'plus', hourlyRemaining: 100,
    weeklyRemaining: 69, quotaUpdatedAt: 100_000, subscriptionActiveUntil: null });
});

test('runAutoLogin sequences cockpit start, browser login and cockpit completion', async () => {
  const calls = [];
  const cockpit = {
    async connect() { calls.push('connect'); },
    async startLogin() { calls.push('start'); return { loginId: 'login-1', authUrl: 'https://chatgpt.com/codex/desktop-auth?x=1' }; },
    async completeLogin(id) { calls.push(`complete:${id}`); return { id: 'codex_1', email: 'a@b.c', plan_type: 'plus', quota: { hourly_percentage: 100, weekly_percentage: 69 } }; },
  };
  const browser = { async run(options) { calls.push(`browser:${options.email}:${options.totpSecret}`); options.onProgress({ phase: 'totp', message: '已填写 2FA' }); } };
  const progress = [];
  const result = await runAutoLogin({ credential: SECOND, cockpit, browser, onProgress: event => progress.push(event.phase) });
  assert.deepEqual(calls, ['connect', 'start', 'browser:demo.two@example.com:KRSXG5CTMVRXEZLU', 'complete:login-1']);
  assert.equal(result.email, 'a@b.c');
  assert.equal(result.account.hourlyRemaining, 100);
  assert.deepEqual(progress, ['parse', 'connect', 'start', 'browser', 'totp', 'complete', 'done']);
});
