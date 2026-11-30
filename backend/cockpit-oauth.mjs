// Minimal CDP client for Cockpit's local WebView2 debug target.
// Every invoke opens a short-lived socket so a Cockpit restart never leaves a
// stale connection behind. Credentials never leave the app: only the OAuth
// commands and their results cross this bridge.
const COCKPIT_ORIGINS = ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'];

function poolError(code, message) {
  return Object.assign(new Error(message), { code });
}

function normalizePort(port) {
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) throw new Error('Cockpit 调试端口无效，请在号池设置中填写 1024–65535');
  return value;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export class CockpitOAuth {
  constructor(port) { this.port = normalizePort(port); }

  async target() {
    let response;
    try { response = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(3000) }); }
    catch { throw poolError('debug_unreachable', `Cockpit 后台连接不可用（端口 ${this.port} 未响应），请先在设置中连接 Cockpit`); }
    if (!response.ok) throw poolError('debug_unreachable', '无法读取 Cockpit 调试页面');
    const targets = await response.json().catch(() => null);
    if (!Array.isArray(targets)) throw poolError('debug_foreign', '指定端口未返回 Cockpit 调试信息，请检查端口是否被其他程序占用');
    const pages = targets.filter(target => target?.type === 'page' && target.title === 'Cockpit Tools' &&
      COCKPIT_ORIGINS.some(origin => target.url === origin || target.url?.startsWith(origin + '/')));
    if (pages.length === 0) {
      if (targets.length === 0) throw poolError('debug_starting', '等待 Cockpit 窗口载入');
      const loading = targets.some(target => target?.type === 'page' &&
        (COCKPIT_ORIGINS.some(origin => target.url === origin || target.url?.startsWith(origin + '/')) || /Cockpit Tools/i.test(target.title || '')));
      if (loading) throw poolError('debug_starting', '等待 Cockpit 窗口载入');
      throw poolError('debug_foreign', '指定端口未返回 Cockpit 调试信息，请检查端口是否被其他程序占用');
    }
    if (pages.length !== 1) throw poolError('debug_foreign', '指定端口未找到唯一的 Cockpit 窗口，请检查端口是否被其他程序占用');
    const address = new URL(pages[0].webSocketDebuggerUrl);
    if (address.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(address.hostname) || Number(address.port) !== this.port) {
      throw poolError('debug_foreign', 'Cockpit 调试连接必须为指定的本机端口');
    }
    return pages[0];
  }

  async invoke(command, args = {}, timeout = 30000) {
    let page = null; let lastError = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      try { page = await this.target(); break; }
      catch (error) {
        lastError = error;
        if (error.code !== 'debug_starting') throw error;
        await delay(1000);
      }
    }
    if (!page) throw lastError || poolError('debug_starting', 'Cockpit 后台尚未就绪');
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error('Cockpit 调试连接超时')); }, 3000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Cockpit 调试连接失败')); }, { once: true });
    });
    try {
      return await new Promise((resolve, reject) => {
        const id = 1;
        const timer = setTimeout(() => reject(new Error('Cockpit 命令执行超时，请检查 Cockpit 是否在后台运行')), timeout);
        socket.addEventListener('message', event => {
          let reply;
          try { reply = JSON.parse(event.data); } catch { return; }
          if (reply.id !== id) return;
          clearTimeout(timer);
          if (reply.error) return reject(new Error('Cockpit 调试命令失败'));
          if (reply.result?.exceptionDetails || reply.result?.result?.subtype === 'error') return reject(new Error('Cockpit 无法执行该命令，请确认 Cockpit 版本'));
          resolve(reply.result?.result?.value);
        });
        socket.addEventListener('close', () => { clearTimeout(timer); reject(new Error('Cockpit 调试连接已关闭')); });
        const expression = `(async () => {
          if (!${JSON.stringify(COCKPIT_ORIGINS)}.includes(location.origin) || typeof window.__TAURI_INTERNALS__?.invoke !== 'function') return { __bridge: 'missing' };
          try {
            const invoke = (name, params) => window.__TAURI_INTERNALS__.invoke(name, params);
            return { __bridge: 'ok', value: await invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}) };
          } catch (error) { return { __bridge: 'error', error: String(error) }; }
        })()`;
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
      }).then(value => {
        if (value?.__bridge === 'missing') throw poolError('bridge', 'Cockpit 调试页面未暴露后台接口，请重启 Cockpit 后重试');
        if (value?.__bridge === 'error') throw new Error(String(value.error || 'Cockpit 命令执行失败'));
        if (value?.__bridge !== 'ok') throw new Error('Cockpit 命令返回格式无效');
        return value.value;
      });
    } finally {
      try { socket.close(); } catch { /* already closed */ }
    }
  }

  async connect() {
    let lastError = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      try { await this.target(); return true; }
      catch (error) {
        lastError = error;
        if (error.code !== 'debug_starting') throw error;
        await delay(1000);
      }
    }
    throw lastError || poolError('debug_starting', 'Cockpit 后台尚未就绪');
  }

  startLogin() {
    return this.invoke('codex_oauth_login_start', { proxyUrl: null, reauthAccountId: null }, 45000);
  }

  addAccountWithToken(tokens = {}) {
    const idToken = tokens.idToken ?? tokens.id_token;
    const accessToken = tokens.accessToken ?? tokens.access_token;
    const refreshToken = tokens.refreshToken ?? tokens.refresh_token ?? null;
    if (typeof idToken !== 'string' || !idToken || typeof accessToken !== 'string' || !accessToken) throw new Error('令牌无效');
    return this.invoke('add_codex_account_with_token', { idToken, accessToken, refreshToken }, 120000);
  }

  completeLogin(loginId) {
    if (typeof loginId !== 'string' || !loginId) throw new Error('Cockpit 登录会话标识无效');
    return this.invoke('codex_oauth_login_completed', { loginId, reauthAccountId: null }, 120000);
  }

  cancelLogin(loginId) {
    return this.invoke('codex_oauth_login_cancel', { loginId: loginId ?? null }, 15000).catch(() => {});
  }

  listAccounts() {
    return this.invoke('list_codex_accounts', {}, 30000);
  }
}
