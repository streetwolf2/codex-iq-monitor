// Read-only adapter for Cockpit's Codex account index and AES-GCM detail files.
// Never call Cockpit's loaders: they may migrate, rotate, or rewrite credentials.
import { readFile, stat, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createDecipheriv } from 'node:crypto';
import { cachedBalance, planLabel } from './account-display.mjs';

async function jsonFile(file, optional = false) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error('文件格式或大小无效');
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function resolveSource(configured = '', env = process.env, home = os.homedir()) {
  if (configured.trim()) return path.resolve(configured.trim());
  if (env.COCKPIT_TOOLS_DATA_DIR?.trim()) return path.resolve(env.COCKPIT_TOOLS_DATA_DIR.trim());
  const dev = env.COCKPIT_TOOLS_PROFILE?.toLowerCase() === 'dev';
  const legacy = path.join(home, dev ? '.antigravity_cockpit_dev' : '.antigravity_cockpit');
  try { if ((await stat(legacy)).isDirectory()) return legacy; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return path.join(home, dev ? '.cockpit_tools_dev' : '.cockpit_tools');
}

export function validateAccountId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) throw new Error('账号标识无效');
  return id;
}

export async function readCredential(root, id) {
  validateAccountId(id);
  const tombstone = await jsonFile(path.join(root, 'codex_account_tombstones', `${id}.json`), true);
  if (tombstone?.deleted) throw new Error('账号已在 Cockpit 中删除');
  const data = await jsonFile(path.join(root, 'codex_accounts', `${id}.json`));
  if (!data || typeof data !== 'object') throw new Error('账号详情格式无效');
  if ('ciphertext' in data) {
    if (data.version !== 1 || data.algorithm !== 'AES-256-GCM' || data.kind !== 'codex') throw new Error('账号加密格式不受支持');
    const keyText = await readFile(path.join(root, 'secure-account-storage.key'), 'utf8');
    const key = Buffer.from(keyText.trim(), 'base64');
    const nonce = Buffer.from(data.nonce, 'base64');
    const ciphertext = Buffer.from(data.ciphertext, 'base64');
    if (key.length !== 32 || nonce.length !== 12 || ciphertext.length < 16) throw new Error('账号加密数据无效');
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAuthTag(ciphertext.subarray(-16));
      return validateDetail(JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8')), id);
    } finally { key.fill(0); }
  }
  return validateDetail(data, id);
}

function validateDetail(detail, id) {
  if (!detail || typeof detail !== 'object' || (detail.id && detail.id !== id)) throw new Error('账号详情与索引不一致');
  return detail;
}

export function jwtPayload(token = '') {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); } catch { return {}; }
}

export function credentialAvailability(detail, now = Date.now()) {
  if (detail.token_source_mode === 'chatgpt_web_session') return 'Web Session 账号不支持此检测接口';
  if (detail.upstream_grok_account_id) return 'Grok 账号不属于 Codex 检测范围';
  if (detail.agent_identity) return null;
  if (detail.auth_mode === 'apikey') return detail.openai_api_key?.trim() ? null : '账号缺少 API Key';
  const token = detail.tokens?.access_token;
  if (!token?.trim()) return '账号缺少访问凭据，请在 Cockpit 中重新登录';
  const payload = jwtPayload(token);
  if (typeof payload.exp === 'number' && payload.exp * 1000 <= now) return '授权已过期，请在 Cockpit 中更新授权后刷新账号';
  return null;
}

export async function listAccounts(configured = '') {
  const root = await resolveSource(configured);
  let index;
  try { index = await jsonFile(path.join(root, 'codex_accounts.json')); }
  catch (error) {
    return { sourceDir: root, accounts: [], sourceError: error.code === 'ENOENT' ? '未找到 Codex 账号索引，请在设置中选择 Cockpit 数据目录' : '账号索引无法读取，请检查目录权限及文件格式' };
  }
  if (!Array.isArray(index?.accounts)) return { sourceDir: root, accounts: [], sourceError: 'Codex 账号索引格式不受支持' };
  const seen = new Set();
  const accounts = [];
  // Summaries only leave this adapter. Tokens, passwords, keys and proxy secrets never enter IPC.
  for (const entry of index.accounts) {
    if (!entry || typeof entry.id !== 'string' || seen.has(entry.id)) continue;
    seen.add(entry.id);
    try {
      validateAccountId(entry.id);
      const tombstone = await jsonFile(path.join(root, 'codex_account_tombstones', `${entry.id}.json`), true);
      if (tombstone?.deleted) continue;
      const detail = await readCredential(root, entry.id);
      const unavailable = credentialAvailability(detail);
      accounts.push(publicAccount(entry, detail, index.current_account_id, unavailable));
    } catch {
      accounts.push(publicAccount(entry, {}, index.current_account_id, '账号详情无法读取，请检查密钥与账号文件'));
    }
  }
  // Cockpit reconciles detail files that have not yet made it into its index.
  // Only accept independently readable details and honor deletion tombstones.
  let files = [];
  try { files = await readdir(path.join(root, 'codex_accounts'), { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') return { sourceDir: root, accounts, sourceError: '账号详情目录无法读取，请检查目录权限' }; }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    const id = file.name.slice(0, -5);
    if (seen.has(id)) continue;
    try {
      const detail = await readCredential(root, id);
      if (detail.id !== id) continue;
      accounts.push(publicAccount({ id }, detail, index.current_account_id, credentialAvailability(detail)));
    } catch { /* Deleted, invalid, or unreadable orphan files are not accounts. */ }
  }
  return { sourceDir: root, accounts, sourceError: null };
}

function publicAccount(entry, detail, currentId, unavailable) {
  const quota = detail.quota;
  const bounded = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
  const isApi = (detail.auth_mode || entry.auth_mode) === 'apikey';
  const plan = entry.plan_type || detail.plan_type || detail.auth_file_plan_type || jwtPayload(detail.tokens?.access_token)['https://api.openai.com/auth']?.chatgpt_plan_type || '未知套餐';
  return {
    id: entry.id,
    name: entry.account_name || detail.account_name || entry.email || detail.email || entry.id,
    email: entry.email || detail.email || '',
    plan, planLabel: isApi ? 'API' : planLabel(plan),
    kind: isApi ? 'API Key' : detail.agent_identity ? 'Agent Identity' : 'OAuth',
    balance: isApi ? cachedBalance(detail) : null,
    tags: Array.isArray(entry.tags || detail.tags) ? (entry.tags || detail.tags).filter(x => typeof x === 'string').slice(0, 8) : [],
    current: currentId === entry.id,
    hourlyRemaining: quota?.hourly_window_present === false ? null : bounded(quota?.hourly_percentage),
    weeklyRemaining: quota?.weekly_window_present === false ? null : bounded(quota?.weekly_percentage),
    quotaUpdatedAt: detail.usage_updated_at ? detail.usage_updated_at * 1000 : null,
    available: !unavailable,
    unavailable,
  };
}

export async function readGlobalProxy(root) {
  const config = await jsonFile(path.join(root, 'config.json'), true);
  return config?.global_proxy_enabled ? String(config.global_proxy_url || '').trim() : '';
}
