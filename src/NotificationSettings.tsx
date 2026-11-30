import { Mail, Send } from 'lucide-react';
import type { NotificationConfig, Snapshot } from './types';

export function NotificationSettings({ config, status, password, busy, sending, dirty, onChange, onPassword, onTest }: {
  config: NotificationConfig; status: Snapshot['notificationStatus']; password: string; busy: boolean; sending: boolean; dirty: boolean;
  onChange(value: Partial<NotificationConfig>): void; onPassword(value: string): void; onTest(): void;
}) {
  const providers: Record<string, { smtpHost: string; smtpPort: number; security: 'tls' | 'starttls' }> = {
    qq: { smtpHost: 'smtp.qq.com', smtpPort: 465, security: 'tls' },
    '163': { smtpHost: 'smtp.163.com', smtpPort: 465, security: 'tls' },
    gmail: { smtpHost: 'smtp.gmail.com', smtpPort: 465, security: 'tls' },
    outlook: { smtpHost: 'smtp.office365.com', smtpPort: 587, security: 'starttls' },
  };
  return <section className="settings-section notification-settings" aria-label="邮件通知设置">
    <div className="section-heading"><div><h2><Mail size={18} />邮件通知</h2><p>账号状态发生变化时，将当前账号池状态发送到你的邮箱。</p></div></div>
    <label className="privacy-toggle"><input type="checkbox" checked={config.enabled} onChange={e => onChange({ enabled: e.target.checked })} />开启邮件通知</label>
    <div className="notification-events"><label><input type="checkbox" checked={config.onDegraded} onChange={e => onChange({ onDegraded: e.target.checked })} />正常 → 降智</label><label><input type="checkbox" checked={config.onRecovered} onChange={e => onChange({ onRecovered: e.target.checked })} />降智或检测失败 → 正常</label></div>
    <div className="notification-events"><label><input type="checkbox" checked={config.onPoolAdded} onChange={e=>onChange({onPoolAdded:e.target.checked})}/>账号加入号池</label><label><input type="checkbox" checked={config.onPoolRemoved} onChange={e=>onChange({onPoolRemoved:e.target.checked})}/>账号移出号池</label></div>
    <div className="notification-events"><label><input type="checkbox" checked={config.onReauthFailed !== false} onChange={e=>onChange({onReauthFailed:e.target.checked})}/>自动重授权失败或账号封禁</label></div>
    <p className="field-help">号池通知覆盖自动提纯及程序运行期间观察到的手动变动；自动重授权通知会在使用已存密钥串补号失败、或登录页提示账号被封禁/停用时发送，邮件包含账号、失败原因、套餐和额度。</p>
    <div className="mail-grid">
      <label>发件邮箱<input type="email" autoComplete="off" required={config.enabled} value={config.sender} onChange={e => onChange({ sender: e.target.value })} placeholder="sender@qq.com" /></label>
      <label>收件邮箱<input type="email" autoComplete="off" required={config.enabled} value={config.recipient} onChange={e => onChange({ recipient: e.target.value })} placeholder="接收通知的邮箱，可与发件邮箱相同" /></label>
      <label>常用 SMTP 配置<select aria-label="常用 SMTP 配置" value={Object.keys(providers).find(key => providers[key].smtpHost === config.smtpHost) || ''} onChange={e => { const provider = providers[e.target.value]; if (provider) onChange(provider); }}><option value="">自定义服务器</option><option value="qq">QQ 邮箱</option><option value="163">网易 163</option><option value="gmail">Gmail</option><option value="outlook">Outlook / Microsoft 365</option></select></label>
      <label>SMTP 服务器<input autoComplete="off" required={config.enabled} value={config.smtpHost} onChange={e => onChange({ smtpHost: e.target.value })} placeholder="smtp.qq.com" /></label>
      <label>SMTP 端口<input type="number" min={1} max={65535} required value={config.smtpPort} onChange={e => onChange({ smtpPort: Number(e.target.value) })} /></label>
      <label>连接加密<select value={config.security} onChange={e => onChange({ security: e.target.value as NotificationConfig['security'] })}><option value="tls">SSL / TLS</option><option value="starttls">STARTTLS</option></select></label>
      <label>SMTP 用户名<input autoComplete="off" value={config.username} onChange={e => onChange({ username: e.target.value })} placeholder="留空使用发件邮箱" /></label>
      <label>SMTP 授权码<input type="password" autoComplete="new-password" disabled={!status.secretAvailable} value={password} onChange={e => onPassword(e.target.value)} placeholder={status.hasPassword ? '已保存，留空保留；输入新码可替换' : '邮箱提供的 SMTP 授权码 / 应用专用密码'} /></label>
    </div>
    <p className="field-help">授权码通过 Windows 本地加密保存。邮件以 HTML 显示所选账号的状态、额度、上次检测及 Token 消耗。首次检测不通知；通知比较同一模型、题目和答案，不把额度耗尽或网络失败判为降智。部分邮箱需要先开通 SMTP 或使用应用专用密码。</p>
    {!status.secretAvailable && <p className="field-help emphasis">本地安全存储不可用，无法保存授权码或开启通知。</p>}
    <div className="mail-status"><span role="status">{sending ? '正在发送测试邮件…' : !status.hasPassword ? '当前 SMTP 账号尚未配置授权码' : status.error ? status.error : status.lastSentAt ? `上次发送成功：${new Date(status.lastSentAt).toLocaleString('zh-CN')}` : '授权码已保存'}</span><button type="button" className="button" disabled={busy || dirty || !status.hasPassword} onClick={onTest}><Send size={14} />发送测试邮件</button></div>
    {dirty && <p className="field-help">先保存设置，再发送测试邮件；保存本身不会发送测试邮件。</p>}
  </section>;
}
