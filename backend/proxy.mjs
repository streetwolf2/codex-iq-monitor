import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readGlobalProxy } from './accounts.mjs';

const execute = promisify(execFile);
let cached = null;
export function windowsProxy(settings) {
  if (settings?.enabled !== 1 || typeof settings.server !== 'string') return '';
  const server = settings.server.trim();
  const entries = Object.fromEntries(server.split(';').filter(x => x.includes('=')).map(x => {
    const at = x.indexOf('='); return [x.slice(0, at).trim().toLowerCase(), x.slice(at + 1).trim()];
  }));
  const address = server.includes('=') ? entries.https || entries.http || entries.socks : server;
  if (!address) return '';
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `${!entries.https && !entries.http && entries.socks ? 'socks5' : 'http'}://${address}`;
}
export async function systemProxy() {
  if (process.platform !== 'win32') return '';
  if (cached && Date.now() - cached.at < 15000) return cached.value;
  let value = '';
  try {
    const command = "$p=Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; @{enabled=$p.ProxyEnable;server=$p.ProxyServer} | ConvertTo-Json -Compress";
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 5000, maxBuffer: 65536 });
    value = windowsProxy(JSON.parse(stdout.trim()));
  } catch { /* No enabled manual proxy found: retain direct connection behavior. */ }
  cached = { at: Date.now(), value }; return value;
}
export async function requestProxy(account, root) {
  if (account.egress_proxy_disabled) return '';
  return account.egress_proxy_url || await readGlobalProxy(root) || process.env.HTTPS_PROXY || process.env.ALL_PROXY || await systemProxy();
}
