export const defaultNotifications = () => ({ enabled: false, smtpHost: '', smtpPort: 465, security: 'tls',
  sender: '', recipient: '', username: '', onDegraded: true, onRecovered: true, onPoolAdded: true, onPoolRemoved: true, onReauthFailed: true });

export function validateNotifications(input) {
  if (input === undefined) return defaultNotifications();
  if (!input || typeof input !== 'object') throw new Error('通知设置格式无效');
  const optional = (value, field, max = 254) => {
    if (typeof value !== 'string' || value.length > max || /[\r\n]/.test(value)) throw new Error(`${field}格式无效`);
    return value.trim();
  };
  for (const flag of ['enabled', 'onDegraded', 'onRecovered']) if (typeof input[flag] !== 'boolean') throw new Error('通知开关无效');
  for (const flag of ['onPoolAdded','onPoolRemoved','onReauthFailed']) if (input[flag] !== undefined && typeof input[flag] !== 'boolean') throw new Error('通知事件开关无效');
  const smtpHost = optional(input.smtpHost, 'SMTP 服务器');
  if (smtpHost && !/^[a-zA-Z0-9.-]+$/.test(smtpHost)) throw new Error('SMTP 服务器填写主机名，不含协议或路径');
  const sender = optional(input.sender, '发件邮箱'), recipient = optional(input.recipient, '收件邮箱'), username = optional(input.username, 'SMTP 用户名');
  for (const email of [sender, recipient]) if (email && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) throw new Error('请填写完整的单个邮箱地址');
  if (!Number.isSafeInteger(input.smtpPort) || input.smtpPort < 1 || input.smtpPort > 65535) throw new Error('SMTP 端口范围为 1–65535');
  if (!['tls', 'starttls'].includes(input.security)) throw new Error('请选择 SSL/TLS 或 STARTTLS');
  if (input.enabled && (!smtpHost || !sender || !recipient)) throw new Error('开启邮件通知前请填写 SMTP 服务器、发件及收件邮箱');
  if (input.enabled && !input.onDegraded && !input.onRecovered && input.onPoolAdded === false && input.onPoolRemoved === false && input.onReauthFailed === false) throw new Error('请至少选择一种通知事件');
  return { enabled: input.enabled, smtpHost, smtpPort: input.smtpPort, security: input.security,
    sender, recipient, username, onDegraded: input.onDegraded, onRecovered: input.onRecovered, onPoolAdded: input.onPoolAdded !== false, onPoolRemoved: input.onPoolRemoved !== false, onReauthFailed: input.onReauthFailed !== false };
}

export const smtpScope = config => JSON.stringify([config.smtpHost.toLowerCase(), config.smtpPort, config.security, config.username || config.sender, config.sender]);
