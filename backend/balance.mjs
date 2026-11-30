// Read-only provider balance endpoints, adapted from Cockpit's provider usage queries.
import fetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { requestProxy } from './proxy.mjs';
import { finiteNumber } from './account-display.mjs';

export function parseBalance(body) {
  if (!body || typeof body !== 'object' || body.success === false || body.error || body.code && ![0, 200, '0', '200'].includes(body.code)) return null;
  const info = body.balance_infos;
  if (Array.isArray(info)) {
    const record = info.find(x => x.currency === 'USD') || info[0];
    const value = finiteNumber(record?.total_balance);
    return value === null ? null : { value, unit: record.currency || '' };
  }
  const data = body.data && typeof body.data === 'object' ? body.data : body;
  const display = data.display;
  if (display && typeof display.unit === 'string' && display.unit.trim()) {
    if (['%', 'percent', 'percentage'].includes(display.unit.trim().toLowerCase())) return null;
    const remaining = finiteNumber(display.remaining);
    const total = finiteNumber(display.total), used = finiteNumber(display.used);
    const value = remaining ?? (total !== null && used !== null ? Math.max(0, total - used) : null);
    return value === null ? null : { value, unit: display.unit.trim() };
  }
  for (const field of ['balance', 'account_balance', 'wallet_balance']) {
    const value = finiteNumber(data[field]);
    const unit = String(data.unit || data.currency || '').slice(0, 16);
    if (['%', 'percent', 'percentage'].includes(unit.trim().toLowerCase())) return null;
    if (value !== null) return { value, unit };
  }
  return null;
}

export function balanceUrls(base) {
  const url = new URL(base || 'https://api.openai.com/v1');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('API 地址无效');
  url.search = ''; url.hash = '';
  if (url.hostname === 'api.deepseek.com' && url.protocol === 'https:') { url.pathname = '/user/balance'; return { urls: [url.toString()], billing: null }; }
  const original = url.pathname.replace(/\/+$/, '').replace(/\/(responses|chat\/completions)$/, '');
  const serviceRoot = original.replace(/\/v1$/, '');
  const endpoint = suffix => { const target = new URL(url); target.pathname = `${serviceRoot}/${suffix}`; return target.toString(); };
  const usage = new URL(url); usage.pathname = `${original}/usage`;
  return { urls: [...new Set([endpoint('api/usage/token/'), usage.toString(), endpoint('usage'), endpoint('v1/usage')])], billing: [endpoint('dashboard/billing/subscription'), endpoint('dashboard/billing/usage')] };
}

export async function queryBalance(account, sourceDir, options = {}) {
  if (account.auth_mode !== 'apikey' || !account.openai_api_key?.trim()) throw new Error('该账号不支持 API 余额查询');
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 15000);
  let agent; let unauthorized = false;
  const request = options.request || (async url => {
    const response = await fetch(url, { headers: { Accept: 'application/json', Authorization: `Bearer ${account.openai_api_key.trim()}` }, signal: controller.signal, redirect: 'error', agent, size: 256 * 1024 });
    if (!response.ok) { response.body?.destroy(); if ([401, 403].includes(response.status)) unauthorized = true; return null; }
    try { return await response.json(); } catch { return null; }
  });
  try {
    const proxy = await requestProxy(account, sourceDir);
    if (proxy) agent = /^socks/i.test(proxy) ? new SocksProxyAgent(proxy) : new HttpsProxyAgent(proxy);
    const endpoints = balanceUrls(account.api_base_url);
    for (const url of endpoints.urls) {
      const result = parseBalance(await request(url));
      if (result) return { ...result, updatedAt: Date.now(), error: null };
    }
    if (endpoints.billing) {
      const subscription = await request(endpoints.billing[0]);
      const usage = subscription ? await request(endpoints.billing[1]) : null;
      const limit = finiteNumber(subscription?.hard_limit_usd) ?? finiteNumber(subscription?.soft_limit_usd);
      const used = finiteNumber(usage?.total_usage);
      // Legacy billing units may not be USD. Keep the source unit unspecified.
      if (limit !== null && used !== null && limit !== 100000000) return { value: Math.max(0, limit - used / 100), unit: '', updatedAt: Date.now(), error: null };
    }
    throw new Error(unauthorized ? 'API 余额接口未授权或不可用' : '该 API 未提供可读取的余额接口');
  } catch (error) {
    if (error.message === 'API 余额接口未授权或不可用' || error.message === '该 API 未提供可读取的余额接口') throw error;
    throw new Error(controller.signal.aborted ? 'API 余额查询超时' : 'API 余额查询失败，请检查网络和接口');
  } finally { clearTimeout(timer); agent?.destroy(); }
}
