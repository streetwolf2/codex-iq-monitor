import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { requestProxy } from './proxy.mjs';
import { buildRequest } from './transport.mjs';

export function quotaBlocked(account) {
  return account.kind === 'OAuth' && (account.quotaAllowed === false || account.hourlyRemaining === 0 || account.weeklyRemaining === 0);
}
export function parseQuota(data) {
  if (!data?.rate_limit) throw new Error('额度响应缺少窗口');
  const remaining = window => {
    if (!window) return null;
    const value = window.used_percent;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) throw new Error('额度比例无效');
    return 100 - value;
  };
  return { hourlyRemaining: remaining(data.rate_limit.primary_window), weeklyRemaining: remaining(data.rate_limit.secondary_window),
    quotaAllowed: data.rate_limit.allowed !== false, quotaUpdatedAt: Date.now(), quotaSource: 'live', quotaError: null };
}
export async function queryQuota(account, root, signal, options = {}) {
  let agent;
  try {
    const proxy = await requestProxy(account, root);
    if (proxy) agent = /^socks/i.test(proxy) ? new SocksProxyAgent(proxy) : new HttpsProxyAgent(proxy);
    const { headers } = buildRequest(account, {}, ''); headers.Accept = 'application/json';
    const response = await (options.fetch || fetch)('https://chatgpt.com/backend-api/wham/usage', {
      headers, agent, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000), redirect: 'error', size: 1024 * 1024,
    });
    if (!response.ok) { response.body?.destroy(); throw new Error(`额度查询失败（HTTP ${response.status}）`); }
    return parseQuota(await response.json());
  } catch (error) { throw new Error(/^额度/.test(error.message) ? error.message : '实时额度查询失败，未发送检测题目'); }
  finally { agent?.destroy(); }
}
