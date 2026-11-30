// Incognito (in-memory partition) login window for the Cockpit OAuth flow.
// Copies a normal Chrome user agent and drives the page through DOM events so
// the flow stays completely local; no cookies are ever persisted.
import { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { fetchEmailCode, totpCode, totpRemainingMs } from '../backend/auto-login.mjs';

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const CALLBACK_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):(?:1455|1457)\/auth\/callback(?:\?|$)/i;
const STEP_TIMEOUT_MS = 12 * 60 * 1000;

const OBSERVE = `(() => {
  const visible = el => { try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.15; } catch { return false; } };
  const field = name => document.querySelector('input[name="' + name + '"]');
  const bodyText = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').slice(0, 3000);
  const buttons = [...document.querySelectorAll('button, [role="button"], a')].filter(visible)
    .map(el => (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 40);
  const cf = document.querySelector('iframe[src*="challenges.cloudflare.com"]');
  let cfRect = null;
  if (cf) { const r = cf.getBoundingClientRect(); cfRect = { x: r.x, y: r.y, width: r.width, height: r.height }; }
  return { url: location.href, title: document.title, text: bodyText, buttons, cf: cfRect,
    fields: { email: !!field('email'), current: !!field('current-password'), next: !!field('new-password'), code: !!field('code') } };
})()`;

function fillScript(name, value) {
  return `(() => {
    const el = document.querySelector('input[name=${JSON.stringify(name)}]');
    if (!el) return false;
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    return true;
  })()`;
}

function clickScript(texts, { preferName = '' } = {}) {
  return `(() => {
    const normalize = value => (value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const wanted = ${JSON.stringify(texts.map(text => text.toLowerCase()))};
    const preferName = ${JSON.stringify(preferName)};
    const visible = el => { try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; } catch { return false; } };
    const nodes = [...document.querySelectorAll('button, [role="button"], a')].filter(visible);
    if (preferName) { const named = nodes.find(el => el.getAttribute('name') === preferName); if (named) { named.click(); return preferName; } }
    for (const text of wanted) {
      const exact = nodes.find(el => normalize(el.innerText || el.getAttribute('aria-label')) === text);
      if (exact) { exact.click(); return text; }
    }
    for (const text of wanted) {
      const partial = nodes.find(el => normalize(el.innerText || el.getAttribute('aria-label')).startsWith(text));
      if (partial) { partial.click(); return text; }
    }
    return '';
  })()`;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error('已取消'));
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('已取消')); }, { once: true });
});

export class LoginBrowser {
  async run({ authUrl, email, password, totpSecret, pickupUrl: initialPickupUrl = '', onProgress = () => {}, debug = () => {}, requestEmailCode = null, onCredentialUpdate = () => {}, signal }) {
    if (typeof authUrl !== 'string' || !/^https:\/\//.test(authUrl)) throw new Error('Cockpit 登录链接无效');
    let pickupUrl = initialPickupUrl;
    debug({ event: 'browser-run-start', authUrl: authUrl.slice(0, 120) });
    const report = (phase, message) => onProgress({ phase, message, at: Date.now() });
    const partition = `auto-login-${randomUUID()}`;
    const win = new BrowserWindow({
      width: 1000, height: 780, minWidth: 760, minHeight: 560, show: true,
      title: 'Codex 自动登录（无痕）', backgroundColor: '#ffffff',
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
    });
    debug({ event: 'window-created', id: win.id });
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    try { win.webContents.session.setUserAgent(CHROME_UA); } catch { /* older Electron */ }
    win.webContents.setUserAgent(CHROME_UA);

    let callbackUrl = '';
    const capture = url => { if (CALLBACK_RE.test(url) && !callbackUrl) callbackUrl = url; };
    win.webContents.on('will-redirect', (_event, url) => capture(url));
    win.webContents.on('will-navigate', (_event, url) => capture(url));
    win.webContents.on('did-navigate', (_event, url) => capture(url));

    const deadline = Date.now() + STEP_TIMEOUT_MS;
    const attempts = new Map();
    let cfAttempts = 0;
    let totpTries = 0;
    let mailTries = 0;
    let timeoutRetries = 0;

    const execute = async code => {
      try { return await win.webContents.executeJavaScript(code, true); }
      catch { return null; }
    };
    const click = async (texts, options) => execute(clickScript(texts, options));

    const clickCloudflare = async rect => {
      if (!rect || rect.width < 60) return;
      const positions = [[36, rect.height / 2], [rect.width / 2, rect.height / 2], [36, rect.height - 24]];
      const [dx, dy] = positions[Math.min(cfAttempts, positions.length - 1)];
      const x = Math.round(rect.x + dx); const y = Math.round(rect.y + dy);
      win.webContents.sendInputEvent({ type: 'mouseMove', x, y });
      win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      cfAttempts++;
      report('cloudflare', '正在通过 Cloudflare 人机验证');
      debug({ event: 'action', action: 'cloudflare', x, y, rect });
    };

    try {
      report('page', '正在打开 Cockpit 登录链接');
      try { await win.loadURL(authUrl); }
      catch { /* redirects can reject loadURL; the loop observes the real page */ }
      report('page', '无痕浏览器已打开，开始自动登录');
      let lastDebug = '';

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error('已取消');
        if (win.isDestroyed()) throw new Error('登录窗口已被关闭');
        if (callbackUrl) {
          report('authorized', '浏览器授权成功');
          return { callbackUrl };
        }
        const state = await execute(OBSERVE);
        if (!state) { await sleep(700, signal); continue; }
        const text = `${state.title} ${state.text}`;
        const signature = `${state.url}|${state.fields.email}|${state.fields.current}|${state.fields.next}|${state.fields.code}|${state.title}`;
        if (signature !== lastDebug) {
          lastDebug = signature;
          debug({ event: 'observe', url: state.url, title: state.title, text: state.text.slice(0, 260), fields: state.fields, cf: !!state.cf, buttons: state.buttons.slice(0, 8) });
        }
        if (/授权成功|authorization successful|you can close this window/i.test(text)) {
          report('authorized', '浏览器授权成功');
          return { callbackUrl: state.url };
        }
        if (/incorrect email address or password|邮箱或密码错误|密码错误/.test(text)) {
          debug({ event: 'error', url: state.url, title: state.title, text: state.text.slice(0, 500) });
          throw new Error('邮箱或密码错误，请检查密钥账号串');
        }
        if (/account\s+(has\s+been\s+)?(deactivated|disabled|banned|suspended)|账号.{0,6}(停用|封禁|禁用|被停用|被封禁)/i.test(text)) {
          debug({ event: 'error', url: state.url, title: state.title, text: state.text.slice(0, 500) });
          throw new Error(`账号被封禁或停用：${state.title || 'OpenAI 提示'}（${state.url}）`);
        }
        if (/Operation timed out|操作超时/i.test(text)) {
          if (timeoutRetries < 4 && (state.buttons || []).some(label => /重试|retry/i.test(label))) {
            timeoutRetries++;
            report('retry', `登录请求超时，正在第 ${timeoutRetries} 次重试`);
            debug({ event: 'retry', reason: 'operation-timeout', attempt: timeoutRetries });
            await click(['重试', 'Retry']);
            await sleep(2500 + Math.floor(Math.random() * 3000), signal);
            continue;
          }
          throw new Error('登录请求多次超时，请降低并发、检查代理，或稍后重试');
        }
        if (/糟糕，出错了|something went wrong|an error occurred|error occurred while/i.test(text)) {
          debug({ event: 'error', url: state.url, title: state.title, text: state.text.slice(0, 500) });
          throw new Error(`登录页面报错：${state.title || 'OpenAI 错误页'}（${state.url}）`);
        }
        if (!state.fields.email && !state.fields.current && !state.fields.next && !state.fields.code && state.cf) {
          await clickCloudflare(state.cf);
          await sleep(1500, signal);
          continue;
        }
        const now = Date.now();
        const act = async (key, run) => {
          const last = attempts.get(key) || 0;
          if (now - last < 6000) return false;
          attempts.set(key, now);
          await run();
          return true;
        };

        if (state.fields.email) {
          const filled = await act(`email:${state.url}`, async () => {
            await execute(fillScript('email', email));
            await click(['继续', 'Continue', 'Next', '下一步']);
            report('email', `已填写邮箱 ${email}`);
            debug({ event: 'action', action: 'email', url: state.url });
          });
          if (filled) await sleep(1200, signal);
          continue;
        }
        if (state.fields.next || state.fields.current) {
          const field = state.fields.next ? 'new-password' : 'current-password';
          const filled = await act(`password:${state.url}`, async () => {
            await execute(fillScript(field, password));
            await click(['继续', 'Continue', 'Next', '下一步']);
            report('password', '已填写密码');
            debug({ event: 'action', action: 'password', field, url: state.url });
          });
          if (filled) await sleep(1500, signal);
          continue;
        }
        if (state.fields.code) {
          const isTotp = /mfa-challenge|身份验证应用|身份验证器|验证器|authenticator|two-factor|2fa/i.test(text) || /mfa-challenge/i.test(state.url);
          if (isTotp) {
            if (totpTries >= 5) throw new Error('2FA 验证码多次无效，请检查密钥账号串中的 2FA 密钥');
            // A code generated near the 30-second boundary expires in flight.
            const remaining = totpRemainingMs();
            if (remaining < 6000) await sleep(remaining + 600, signal);
            const code = totpCode(totpSecret);
            const filled = await act(`totp:${state.url}:${code}`, async () => {
              await execute(fillScript('code', code));
              await click(['继续', 'Continue', 'Verify', '验证'], { preferName: 'intent' });
              report('totp', `已填写 2FA 验证码 ${code.slice(0, 2)}****`);
              debug({ event: 'action', action: 'totp', url: state.url });
            });
            if (filled) { totpTries++; await sleep(3000, signal); }
            else await sleep(800, signal);
            continue;
          }
          if (mailTries >= 4) throw new Error('邮箱验证码多次无效，请在接码网址确认最新验证码');
          const askForCode = async reason => {
            if (typeof requestEmailCode !== 'function') throw new Error(`${reason}，请在密钥账号串末尾追加接码网址`);
            const answer = await requestEmailCode({ email, hasPickupUrl: !!pickupUrl, reason });
            if (answer?.url) {
              pickupUrl = answer.url;
              onCredentialUpdate({ pickupUrl });
            }
            if (answer?.code) return answer.code;
            if (answer?.url) {
              report('email-code', '正在等待补充的接码网址出现验证码');
              return fetchEmailCode(pickupUrl, { signal, timeoutMs: 180000, intervalMs: 4000, onWait: () => report('email-code', '补充的接码网址暂未出现验证码，持续刷新中') });
            }
            throw new Error('未提供邮箱验证码');
          };
          let code;
          if (pickupUrl) {
            try {
              code = await fetchEmailCode(pickupUrl, { signal, timeoutMs: 20000, intervalMs: 3000, onWait: () => report('email-code', '接码网址暂未出现验证码，等待补充') });
            } catch (error) {
              if (signal?.aborted) throw error;
              report('email-code', '接码网址没有验证码，等待用户补充链接或验证码');
              code = await askForCode('接码网址未出现验证码');
            }
          } else {
            code = await askForCode('需要邮箱验证码');
          }
          await execute(fillScript('code', code));
          await click(['继续', 'Continue', 'Next', '下一步']);
          mailTries++;
          report('email-code', `已填写邮箱验证码 ${code.slice(0, 2)}****`);
          debug({ event: 'action', action: 'email-code', url: state.url });
          await sleep(2500, signal);
          continue;
        }
        if (state.cf) {
          await clickCloudflare(state.cf);
          await sleep(1800, signal);
          continue;
        }
        const consent = await act(`consent:${state.url}`, async () => {
          const clicked = await click(['允许', '授权', '同意', 'Allow', 'Authorize', 'Approve', 'Continue', '继续']);
          if (clicked) report('consent', `已确认授权（${clicked}）`);
        });
        if (consent) await sleep(1500, signal);
        else await sleep(800, signal);
      }
      throw new Error('登录超时：请检查网络、Cockpit 登录链接，或 Cloudflare 是否需要人工确认');
    } finally {
      if (!win.isDestroyed()) {
        setTimeout(() => { try { if (!win.isDestroyed()) win.destroy(); } catch { /* closed */ } }, 1200).unref?.();
      }
    }
  }
}
