// Automated Codex OAuth login from a single credential line:
//   email----password----totp-secret[----email-code-pickup-url]
// The browser automation lives in the Electron main process; this module keeps
// parsing, TOTP and the Cockpit OAuth orchestration testable in plain Node.
import { createHmac } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_CREDENTIAL_LENGTH = 4096;
const CODE_PATTERNS = [
  /<meta[^>]+name=["']verification-code["'][^>]*content=["'](\d{4,8})["']/i,
  /<meta[^>]+content=["'](\d{4,8})["'][^>]*name=["']verification-code["']/i,
  /data-code=["'](\d{4,8})["']/i,
  /id=["']verification-code["'][^>]*>[\s\S]{0,80}?(\d{4,8})[\s\S]{0,20}?<\//i,
];

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消'));
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('已取消')); }, { once: true });
  });
}

export function normalizeCredentialText(value) {
  return String(value ?? '').replace(/[\uFF0D\u2014\u2013\u2212]/g, '-').trim();
}

/** Parses a multi-line batch, one credential per line. */
export function parseBatch(value) {
  const lines = String(value ?? '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean);
  const items = []; const errors = []; const duplicates = [];
  const seen = new Set();
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('#')) continue;
    try {
      const parsed = parseCredential(line);
      const key = parsed.email.toLowerCase();
      if (seen.has(key)) { duplicates.push({ index, email: parsed.email }); continue; }
      seen.add(key);
      items.push({ index, text: line, parsed });
    } catch (error) {
      errors.push({ index, line: line.length > 120 ? `${line.slice(0, 120)}…` : line, error: error.message });
    }
  }
  return { items, errors, duplicates, total: lines.length };
}

/** Maps login failures to stable codes used by retry policy and mail alerts. */
export function classifyAuthError(error) {
  const message = String(error?.message || error || '');
  if (/deactivated|disabled|banned|suspended|account\s+(has\s+been\s+)?closed|封禁|停用|禁用|账号已(被)?(停用|封禁|禁用)/i.test(message)) {
    return { code: 'banned', label: '账号被封禁或停用' };
  }
  if (/incorrect email address or password|邮箱或密码错误|密码错误|invalid.*password/i.test(message)) {
    return { code: 'auth_failed', label: '账号或密码错误' };
  }
  if (/2fa|totp|mfa|authenticator|验证码.{0,4}无效|身份验证/i.test(message)) {
    return { code: 'two_factor', label: '2FA 验证失败' };
  }
  if (/邮箱验证码|接码|email code|verification code/i.test(message)) {
    return { code: 'email_code', label: '需要邮箱验证码' };
  }
  if (/Cockpit|调试端口|后台连接|bridge/i.test(message)) {
    return { code: 'cockpit', label: 'Cockpit 暂不可用' };
  }
  if (/fetch failed|network|timeout|ECONN|ENOTFOUND|ETIMEDOUT|网络|超时/i.test(message)) {
    return { code: 'network', label: '网络或超时' };
  }
  return { code: 'unknown', label: '登录失败' };
}

/** Replaces or appends the pickup URL while keeping the other fields intact. */
export function withPickupUrl(value, url) {
  const parsed = parseCredential(value);
  let next = '';
  if (url) {
    let candidate;
    try { candidate = new URL(url); } catch { throw new Error('接码网址无效'); }
    if (!['http:', 'https:'].includes(candidate.protocol)) throw new Error('接码网址必须以 http(s) 开头');
    next = candidate.href;
  }
  return `${parsed.email}----${parsed.password}----${parsed.totpSecret}${next ? `----${next}` : ''}`;
}

/** Accepts the exact 4-segment line used by account sellers. */
export function parseCredential(value) {
  const raw = normalizeCredentialText(value);
  if (!raw) throw new Error('请填写密钥账号串');
  if (raw.length > MAX_CREDENTIAL_LENGTH) throw new Error('密钥账号串过长');
  let parts = raw.split(/-{4,}/).map(part => part.trim()).filter(Boolean);
  if (parts.length < 3) parts = raw.split(/-{3,}/).map(part => part.trim()).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) {
    throw new Error('密钥账号串格式应为：邮箱----密码----2FA密钥[----接码网址]');
  }
  const [email, password, secret, url] = parts;
  if (!EMAIL.test(email) || email.length > 320) throw new Error('密钥账号串中的邮箱无效');
  if (!password || password.length > 256) throw new Error('密钥账号串中的密码无效');
  const totpSecret = secret.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z2-7]{16,64}$/.test(totpSecret)) throw new Error('2FA 密钥无效（应为 16–64 位 Base32）');
  let pickupUrl = '';
  if (url) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('接码网址无效'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('接码网址必须以 http(s) 开头');
    pickupUrl = parsed.href;
  }
  return { email, password, totpSecret, pickupUrl, maskedEmail: `${email.slice(0, 2)}***${email.slice(email.indexOf('@'))}` };
}

export function base32Decode(value) {
  const clean = String(value).toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0; let buffer = 0; const bytes = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error('2FA 密钥包含无效字符');
    buffer = (buffer << 5) | index; bits += 5;
    if (bits >= 8) { bytes.push((buffer >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(bytes);
}

export function totpCode(secret, { now = Date.now(), digits = 6, period = 30 } = {}) {
  const key = base32Decode(secret);
  if (!key.length) throw new Error('2FA 密钥为空');
  const counter = Math.floor(now / 1000 / period);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | ((digest[offset + 1] & 0xff) << 16) | ((digest[offset + 2] & 0xff) << 8) | (digest[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totpRemainingMs(now = Date.now(), period = 30) {
  return period * 1000 - (now % (period * 1000));
}

export function extractEmailCode(html) {
  const text = String(html ?? '');
  for (const pattern of CODE_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[1];
  }
  return '';
}

/** Polls the shop's public pickup page until a numeric code appears. */
export async function fetchEmailCode(url, {
  fetchImpl = fetch, timeoutMs = 180000, intervalMs = 4000, signal, onWait, now = Date.now, sleep = delay,
} = {}) {
  if (!url) throw new Error('需要邮箱验证码，但密钥账号串没有提供接码网址');
  const deadline = now() + timeoutMs;
  let lastError = null;
  while (now() < deadline) {
    if (signal?.aborted) throw new Error('已取消');
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(15000),
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
          'cache-control': 'no-cache', pragma: 'no-cache',
        },
      });
      if (response.ok) {
        const code = extractEmailCode(await response.text());
        if (code) return code;
      } else {
        lastError = new Error(`接码网址返回 HTTP ${response.status}`);
      }
    } catch (error) {
      if (signal?.aborted) throw new Error('已取消');
      lastError = error;
    }
    onWait?.();
    try { await sleep(intervalMs, signal); }
    catch { throw new Error('已取消'); }
  }
  throw new Error(lastError ? `接码网址读取失败：${lastError.message}` : '等待邮箱验证码超时，请确认接码网址能显示最新验证码');
}

export function publicAccount(account = {}) {
  const quota = account.quota || {};
  const bounded = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
  return {
    accountId: typeof account.id === 'string' ? account.id : '',
    email: typeof account.email === 'string' ? account.email : '',
    plan: typeof account.plan_type === 'string' ? account.plan_type : '',
    hourlyRemaining: quota.hourly_window_present === false ? null : bounded(quota.hourly_percentage),
    weeklyRemaining: quota.weekly_window_present === false ? null : bounded(quota.weekly_percentage),
    quotaUpdatedAt: typeof account.usage_updated_at === 'number' ? account.usage_updated_at * 1000 : null,
    subscriptionActiveUntil: typeof account.subscription_active_until === 'string' ? account.subscription_active_until : null,
  };
}

/**
 * Full flow: cockpit starts the OAuth session, the caller automates the
 * incognito browser, then cockpit exchanges the code and saves the account.
 */
export async function runAutoLogin({ credential, cockpit, browser, onProgress = () => {}, debug = () => {}, signal } = {}) {
  const parsed = parseCredential(credential);
  const report = (phase, message) => onProgress({ phase, message, at: Date.now() });
  report('parse', `已识别账号 ${parsed.email}`);
  report('connect', '正在连接 Cockpit 后台');
  await cockpit.connect();
  report('start', '正在生成 Cockpit 登录链接');
  const session = await cockpit.startLogin();
  if (!session?.loginId || !session?.authUrl) throw new Error('Cockpit 未返回登录链接，请确认版本支持无痕浏览器登录');
  report('browser', '正在启动无痕浏览器');
  await browser.run({
    authUrl: session.authUrl, email: parsed.email, password: parsed.password,
    totpSecret: parsed.totpSecret, pickupUrl: parsed.pickupUrl, onProgress, debug, signal,
  });
  report('complete', '登录完成，正在交换令牌并写入 Cockpit');
  const account = await cockpit.completeLogin(session.loginId);
  if (!account || typeof account.id !== 'string') throw new Error('Cockpit 未返回已保存账号');
  const result = publicAccount(account);
  report('done', `已导入 Cockpit：${result.email || parsed.email}${result.plan ? ` · ${result.plan.toUpperCase()}` : ''}`);
  return { account: result, email: result.email || parsed.email };
}
