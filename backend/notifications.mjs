import nodemailer from 'nodemailer';
import { quotaBlocked } from './quota.mjs';
import { evaluationKey } from './config.mjs';

export function transitionEvent(previous, run, settings) {
  if (!settings.enabled || !previous || previous.evaluationKey !== run.evaluationKey || run.error || !run.verdict) return null;
  if (settings.onDegraded && previous.verdict === 'normal' && run.verdict === 'degraded') return 'degraded';
  if (settings.onRecovered && run.verdict === 'normal' && (previous.verdict === 'degraded' || previous.error)) return 'recovered';
  return null;
}

export const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const mask = (value, privacy) => privacy ? '账号 …' + String(value).slice(-8) : value;
const tokens = usage => usage?.totalTokens == null ? '未上报' : usage.totalTokens.toLocaleString('zh-CN');
const date = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '尚未检测';

function statusText(account, state, key) {
  if (!account.available) return '授权不可用';
  if (quotaBlocked(account)) return '额度耗尽';
  if (state?.phase === 'running') return '检测中';
  if (state?.phase === 'queued') return '排队中';
  if (state?.phase === 'failed') return '检测失败';
  if (state?.verdict && state.evaluationKey !== key) return '待更新';
  return state?.verdict === 'normal' ? '正常' : state?.verdict === 'degraded' ? '降智' : '未检测';
}

export function poolMail(snapshot, event, run) {
  const title = event === 'test' ? '通知测试' : event === 'pool_added' ? '账号加入号池' : event === 'pool_removed' ? '账号移出号池' : event === 'recovered' ? '智商恢复正常' : '检测到降智';
  const currentKey = evaluationKey({ ...snapshot.config, sourceDir: snapshot.sourceDir });
  const selected = snapshot.accounts.filter(a => snapshot.config.accountIds.includes(a.id) || snapshot.poolStatus?.members.includes(a.id) || run?.accountId===a.id);
  const rows = selected.map(account => {
    const state = snapshot.statuses[account.id];
    const quota = account.kind === 'API Key'
      ? (account.balance?.value == null ? '余额未知' : `${account.balance.value} ${account.balance.unit || ''}`)
      : `5h 剩余 ${account.hourlyRemaining == null ? '未知' : `${account.hourlyRemaining}%`} / 每周剩余 ${account.weeklyRemaining == null ? '未知' : `${account.weeklyRemaining}%`}`;
    return { name: mask(account.name, snapshot.config.privacy), plan: account.planLabel || account.plan,
      status: statusText(account, state, currentKey), quota, checked: date(state?.lastCheckedAt),
      pool: snapshot.poolStatus?.updatedAt ? snapshot.poolStatus.members.includes(account.id) ? '号池内' : '号池外' : '未知',
      last: tokens(snapshot.tokenUsage?.[account.id]?.last?.usage), total: tokens(snapshot.tokenUsage?.[account.id]?.total) };
  });
  const summary = `账号池 ${rows.length} 个 · 正常 ${rows.filter(r => r.status === '正常').length} · 降智 ${rows.filter(r => r.status === '降智').length} · 额度耗尽 ${rows.filter(r => r.status === '额度耗尽').length}`;
  const change = run ? `${mask(run.accountName, snapshot.config.privacy)}：${title}${run.poolReason ? `（${run.poolReason}）` : `（${run.matchedCount}/${run.totalCount} 题命中）`}` : '这是一封测试邮件，用于确认 SMTP 配置及账号池报告。';
  const subject = `Codex 智测 · ${title}`;
  const rowHtml = rows.map(row => `<tr>${[row.name, row.plan, row.status, row.pool, row.quota, row.checked, row.last, row.total].map(value => `<td style="padding:11px 10px;border-bottom:1px solid #e5e9e6;word-break:break-word">${escapeHtml(value)}</td>`).join('')}</tr>`).join('');
  return { subject,
    text: `${subject}\n${change}\n模型 ${snapshot.config.model} / ${snapshot.config.effort}\n${summary}\n${rows.map(r => `${r.name} | ${r.status} | ${r.pool} | ${r.quota} | 上次 ${r.last} Tokens | 累计 ${r.total} Tokens`).join('\n')}`,
    html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body style="margin:0;background:#f3f5f3;font:14px Arial,sans-serif;color:#263b30"><div style="max-width:980px;margin:24px auto;padding:24px;background:#fff;border-radius:12px"><h1 style="font-size:22px;color:#267254">${escapeHtml(subject)}</h1><p>${escapeHtml(change)}</p><p style="color:#52665a">模型 ${escapeHtml(snapshot.config.model)} / ${escapeHtml(snapshot.config.effort)} · ${escapeHtml(date(Date.now()))}（北京时间）</p><p style="padding:12px;background:#eef5ef;border-radius:6px">${escapeHtml(summary)}</p><table role="table" style="width:100%;border-collapse:collapse;text-align:left;font-size:12px"><thead><tr>${['账号', '套餐', '状态', '号池', '剩余额度 / 余额', '上次检测', '上次 Token', '累计 Token'].map(x => `<th style="padding:10px;background:#f6f8f6">${x}</th>`).join('')}</tr></thead><tbody>${rowHtml || '<tr><td colspan="8">尚未添加检测账号</td></tr>'}</tbody></table><p style="font-size:12px;color:#65766b;margin-top:20px">状态基于用户设置的题目与答案。仅完整回复参与正常/降智判定；未上报的 Token 不估算。报告为事件发生时的账号池快照。</p></div></body></html>` };
}

export function authMail(snapshot, { email, account, errorCode, error }) {
  const banned = errorCode === 'banned';
  const title = banned ? '账号可能被封禁或停用' : '自动重授权失败';
  const subject = `Codex 智测 · ${title}`;
  const plan = account ? `${account.planLabel || account.plan}` : '未知套餐';
  const quota = account
    ? (account.kind === 'API Key' ? 'API Key 账号' : `5h 剩余 ${account.hourlyRemaining == null ? '未知' : `${account.hourlyRemaining}%`} / 每周剩余 ${account.weeklyRemaining == null ? '未知' : `${account.weeklyRemaining}%`}`)
    : '未在 Cockpit 账号列表中找到';
  const action = banned
    ? '已停止对该账号的自动重授权，请人工确认账号状态。'
    : '稍后会按退避间隔自动重试；也可以打开智测补充接码链接或手动重新授权。';
  const lines = [
    subject,
    `账号：${email}`,
    `套餐：${plan}`,
    `额度：${quota}`,
    `原因：${error}`,
    `处理：${action}`,
    `时间：${date(Date.now())}（北京时间）`,
  ];
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body style="margin:0;background:#f3f5f3;font:14px Arial,sans-serif;color:#263b30"><div style="max-width:720px;margin:24px auto;padding:24px;background:#fff;border-radius:12px"><h1 style="font-size:21px;color:${banned ? '#a33a37' : '#267254'}">${escapeHtml(title)}</h1><p style="padding:12px;background:${banned ? '#fbf0ed' : '#eef5ef'};border-radius:6px">${escapeHtml(error)}</p><table role="table" style="width:100%;border-collapse:collapse;text-align:left;font-size:13px">${[['账号', email], ['套餐', plan], ['额度', quota], ['处理', action], ['时间', `${date(Date.now())}（北京时间）`]].map(([key, value]) => `<tr><th style="padding:9px;background:#f6f8f6;width:90px">${escapeHtml(key)}</th><td style="padding:9px;border-bottom:1px solid #e5e9e6;word-break:break-word">${escapeHtml(value)}</td></tr>`).join('')}</table><p style="font-size:12px;color:#65766b;margin-top:18px">自动重授权由 Codex 智测在检测到账号授权失效时触发；账号密码与 2FA 只保存在本机加密存储中。</p></div></body></html>`;
  return { subject, text: lines.join('\n'), html };
}

export async function sendNotification(config, password, message, options = {}) {
  const transport = (options.createTransport || nodemailer.createTransport)({ host: config.smtpHost, port: config.smtpPort,
    secure: config.security === 'tls', requireTLS: config.security === 'starttls',
    auth: { user: config.username || config.sender, pass: password }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
    disableFileAccess: true, disableUrlAccess: true });
  try {
    const result = await transport.sendMail({ from: { name: 'Codex 智测', address: config.sender }, to: config.recipient,
      subject: message.subject, text: message.text, html: message.html, messageId: message.id ? `<${message.id}@codex-iq.local>` : undefined });
    if (result.rejected?.length) throw new Error('recipient_rejected');
    return { messageId: result.messageId || null };
  } catch (error) {
    if (error.code === 'EAUTH') throw new Error('SMTP 认证失败，请检查发件邮箱、用户名及授权码');
    if (['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'EDNS'].includes(error.code)) throw new Error('SMTP 连接失败，请检查服务器、端口和加密方式');
    throw new Error('邮件发送失败，请检查 SMTP 配置及收件邮箱');
  } finally { transport.close(); }
}
