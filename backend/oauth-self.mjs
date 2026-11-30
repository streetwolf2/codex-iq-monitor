// Self-hosted Codex OAuth sessions. A single loopback callback server routes
// concurrent logins by OAuth `state`, so batch re-authorization can run in
// parallel instead of sharing Cockpit's single pending login slot.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export const OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const AUTH_ENDPOINT = 'https://auth.openai.com/oauth/authorize';
const TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';
const SCOPES = 'openid profile email offline_access api.connectors.read api.connectors.invoke';
const HOSTED_AUTH = 'https://chatgpt.com/codex/desktop-auth';
const base64url = buffer => buffer.toString('base64url');

export function createPkce() {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const state = base64url(randomBytes(32));
  return { verifier, challenge, state };
}

export function buildAuthUrl({ redirectUri, challenge, state, stableId = '', appVersion = '26.820.60940' }) {
  if (!/^http:\/\/localhost:\d+\/auth\/callback$/.test(redirectUri)) throw new Error('OAuth 回调地址无效');
  const params = new URLSearchParams({
    response_type: 'code', client_id: OAUTH_CLIENT_ID, redirect_uri: redirectUri, scope: SCOPES,
    code_challenge: challenge, code_challenge_method: 'S256',
    id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', codex_streamlined_login: 'true',
    state, originator: 'Codex Desktop', codex_app_version: appVersion,
  });
  if (stableId) { params.set('source_surface_stable_id', stableId); params.set('codex_origin_stable_id', stableId); }
  const authorize = `${AUTH_ENDPOINT}?${params}`;
  return `${HOSTED_AUTH}?authorize_url=${encodeURIComponent(authorize)}&codex_streamlined_login=true&no_universal_links=1`;
}

export function jwtPayload(token = '') {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); }
  catch { return {}; }
}

export async function exchangeCode({ code, verifier, redirectUri, fetchImpl = fetch, timeoutMs = 30000 }) {
  if (!code) throw new Error('缺少授权码');
  const response = await fetchImpl(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Codex Desktop/0.49.0' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: OAUTH_CLIENT_ID, code, code_verifier: verifier, redirect_uri: redirectUri,
    }).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-JSON error */ }
  if (!response.ok) {
    const detail = body?.error?.message || body?.error_description || body?.error || text.slice(0, 200) || `HTTP ${response.status}`;
    const error = new Error(`交换令牌失败：${detail}`);
    error.code = body?.error?.code || body?.error || `http_${response.status}`;
    throw error;
  }
  if (typeof body?.id_token !== 'string' || typeof body?.access_token !== 'string') throw new Error('令牌响应格式无效');
  const payload = jwtPayload(body.id_token);
  if (!payload.email) throw new Error('令牌缺少账号邮箱');
  return { ...body, email: String(payload.email), expiresAt: typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : null };
}

export class OAuthBroker {
  constructor({ port = 1455, exchange, sessionTimeoutMs = 10 * 60 * 1000, fetchImpl = fetch, appVersion = '26.820.60940', stableId = '' } = {}) {
    this.port = port; this.exchange = exchange; this.sessionTimeoutMs = sessionTimeoutMs;
    this.fetchImpl = fetchImpl; this.appVersion = appVersion; this.stableId = stableId;
    this.server = null; this.sessions = new Map();
  }
  async start() {
    if (this.server) return this.port;
    const server = createServer((request, response) => this.handle(request, response));
    await new Promise((resolve, reject) => {
      const onError = error => { server.off('listening', onListening); reject(Object.assign(error, { code: error.code === 'EADDRINUSE' ? 'oauth_port_in_use' : error.code })); };
      const onListening = () => { server.off('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, '127.0.0.1');
    });
    server.unref?.();
    this.server = server;
    this.port = server.address().port;
    return this.port;
  }
  handle(request, response) {
    let url;
    try { url = new URL(request.url, `http://localhost:${this.port}`); } catch { response.writeHead(400).end('Bad request'); return; }
    if (url.pathname !== '/auth/callback') { response.writeHead(404).end('Not found'); return; }
    const state = url.searchParams.get('state') || '';
    const session = this.sessions.get(state);
    if (!session) { response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end('<h2>登录会话已失效，请回到智测重新授权</h2>'); return; }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (error) {
      response.end('<h2>授权未完成</h2><p>可以关闭此窗口并回到智测查看原因。</p>');
      session.settle(new Error(`授权被拒绝：${url.searchParams.get('error_description') || error}`));
      return;
    }
    if (!code) { response.end('<h2>未收到授权码</h2><p>可以关闭此窗口并回到智测重试。</p>'); return; }
    response.end('<h2>授权成功</h2><p>可以关闭此窗口并回到智测。</p>');
    session.settle(null, { code, state });
  }
  createSession() {
    if (!this.server) throw new Error('OAuth 回调服务尚未启动');
    const { verifier, challenge, state } = createPkce();
    const redirectUri = `http://localhost:${this.port}/auth/callback`;
    const authUrl = buildAuthUrl({ redirectUri, challenge, state, stableId: this.stableId, appVersion: this.appVersion });
    let resolveCode; let rejectCode; let timer = null; let settled = false;
    const promise = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
    promise.catch(() => {});
    const finish = (error, value) => {
      if (settled) return;
      settled = true; if (timer) clearTimeout(timer);
      this.sessions.delete(state);
      if (error) rejectCode(error); else resolveCode(value);
    };
    const session = {
      state, verifier, redirectUri, authUrl,
      settle: (error, value) => finish(error, value),
      waitForCode: signal => new Promise((resolve, reject) => {
        if (signal?.aborted) { finish(new Error('已取消')); return reject(new Error('已取消')); }
        if (settled) { promise.then(resolve, reject); return; }
        timer = setTimeout(() => finish(new Error('等待 OAuth 回调超时')), this.sessionTimeoutMs);
        timer.unref?.();
        signal?.addEventListener('abort', () => finish(new Error('已取消')), { once: true });
        promise.then(resolve, reject);
      }),
      cancel: () => finish(new Error('已取消')),
    };
    this.sessions.set(state, session);
    return session;
  }
  async stop() {
    for (const session of this.sessions.values()) session.settle?.(new Error('OAuth 回调服务已关闭'));
    this.sessions.clear();
    if (this.server) { await new Promise(resolve => this.server.close(resolve)); this.server = null; }
  }
}

