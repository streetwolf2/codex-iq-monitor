import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Check, KeyRound, LoaderCircle, Mail, Power, RefreshCw, ShieldCheck, Trash2, Users, X,
} from 'lucide-react';
import { getBridge } from './bridge';
import type { AutoLoginJob, AutoLoginSettings, AutoLoginState, PendingEmailRequest, SavedLoginRow } from './types';

const bridge = getBridge();
const friendly = (error: unknown) => String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const date = (value?: number | null) => value ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const percent = (value: number | null) => value === null ? '未知' : `${value}%`;
const EMPTY_SETTINGS: AutoLoginSettings = { autoReauth: true, concurrency: 2, cooldownMinutes: 30, retryLimit: 5 };
const STATUS: Record<AutoLoginJob['status'], { text: string; tone: string }> = {
  queued: { text: '排队中', tone: 'neutral' }, running: { text: '登录中', tone: 'running' },
  pending: { text: '等待验证码', tone: 'warning' }, success: { text: '成功', tone: 'normal' }, failed: { text: '失败', tone: 'warning' },
};

function JobRow({ job }: { job: AutoLoginJob }) {
  const status = STATUS[job.status];
  return <li className="login-job">
    <span className={`login-job-status ${status.tone}`}>{job.status === 'running' ? <LoaderCircle size={12} className="spin" /> : null}{status.text}</span>
    <div className="login-job-main">
      <strong>{job.email}</strong>
      <small>{job.reason === 'reauth' ? '自动重授权' : '手动补号'} · {job.error || job.message || job.phase}</small>
      {job.account && <small className="login-job-account">{job.account.plan?.toUpperCase() || '未知套餐'} · 5h 剩余 {percent(job.account.hourlyRemaining)} · 每周剩余 {percent(job.account.weeklyRemaining)}</small>}
    </div>
    {job.status === 'success' ? <Check size={16} className="normal" /> : job.status === 'failed' ? <AlertTriangle size={16} className="warning" /> : null}
  </li>;
}

function PendingPanel({ request, onSubmit, busy, error }: {
  request: PendingEmailRequest; busy: boolean; error: string;
  onSubmit(url: string, code: string): void;
}) {
  const [url, setUrl] = useState(''); const [code, setCode] = useState('');
  return <div className="email-code-request" role="alert">
    <div className="email-code-request-head"><Mail size={16} /><strong>需要邮箱验证码</strong><span>{request.email}</span></div>
    <p>{request.reason}{request.hasPickupUrl ? '；现有接码网址暂未出现验证码。' : '；该账号没有配置接码网址。'}可以补充接码网址，或直接输入收到的验证码。</p>
    <div className="email-code-fields">
      <label>接码网址<input value={url} onChange={event => setUrl(event.target.value)} placeholder="https://…（可选）" disabled={busy} /></label>
      <label>验证码<input value={code} inputMode="numeric" maxLength={8} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} placeholder="6 位数字（可选）" disabled={busy} /></label>
      <button className="button primary" disabled={busy || (!url.trim() && !code.trim())} onClick={() => { onSubmit(url.trim(), code.trim()); setUrl(''); setCode(''); }}>
        {busy ? <LoaderCircle size={15} className="spin" /> : null}提交
      </button>
    </div>
    {error && <p className="email-code-error" role="alert">{error}</p>}
  </div>;
}

function SavedRow({ row, retryLimit, busy, onReauth, onRemove, onToggle, onInclude }: {
  row: SavedLoginRow; retryLimit: number; busy: boolean; onReauth(): void; onRemove(): void; onToggle(): void; onInclude?(): void;
}) {
  const banned = row.errorCode === 'banned';
  const stopped = !banned && row.enabled && row.failCount >= retryLimit;
  const status = banned ? '已封禁/停用' : !row.enabled ? '已停用' : stopped ? '自动重试已停止' : row.lastError ? '上次失败' : row.lastLoginAt ? '可用' : '未登录';
  return <li className={`saved-login ${banned ? 'banned' : ''}`}>
    <div className="saved-login-main">
      <strong>{row.email}</strong>
      <small>{status}{row.hasPickupUrl ? ' · 有接码网址' : ' · 无接码网址'}{row.lastLoginAt ? ` · 最近成功 ${date(row.lastLoginAt)}` : ''}{row.failCount ? ` · 连续失败 ${row.failCount}` : ''}</small>
      {row.lastError && <small className="saved-login-error">{row.lastError}</small>}
      {row.nextAttemptAt && <small>下次自动重试 {date(row.nextAttemptAt)}</small>}
    </div>
    <div className="saved-login-actions">
      {onInclude && row.accountId && <button className="text-button" disabled={busy} onClick={onInclude}>加入面板</button>}
      <button className="text-button" disabled={busy} onClick={onReauth}><RefreshCw size={13} />重新授权</button>
      <button className="text-button" disabled={busy} onClick={onToggle}><Power size={13} />{row.enabled ? '停用' : '启用'}</button>
      <button className="text-button danger" disabled={busy} onClick={onRemove}><Trash2 size={13} />删除</button>
    </div>
  </li>;
}

export function AutoLoginDialog({ onClose, onIncluded }: { onClose(): void; onIncluded(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState('');
  const [save, setSave] = useState(true);
  const [login, setLogin] = useState<AutoLoginState>({ running: false, settings: EMPTY_SETTINGS, jobs: [], pending: [] });
  const [saved, setSaved] = useState<SavedLoginRow[]>([]);
  const [settings, setSettings] = useState<AutoLoginSettings>(EMPTY_SETTINGS);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pendingErrors, setPendingErrors] = useState<Record<string, string>>({});
  const [pendingBusy, setPendingBusy] = useState('');
  const [jobsSeen, setJobsSeen] = useState(0);

  useEffect(() => {
    dialog.current?.showModal();
    return () => { dialog.current?.close(); document.getElementById('auto-login-trigger')?.focus(); };
  }, []);
  const refreshSaved = () => bridge!.autoLoginSavedList().then(setSaved).catch(() => {});
  useEffect(() => {
    if (!bridge) return;
    let disposed = false;
    void bridge.autoLoginState().then(state => { if (!disposed) { setLogin(state); setSettings(state.settings); } }).catch(() => {});
    void refreshSaved();
    const unsubscribe = bridge.subscribeAutoLogin(state => { if (!disposed) setLogin(state); });
    return () => { disposed = true; unsubscribe(); };
  }, []);
  const successCount = login.jobs.filter(job => job.status === 'success').length;
  useEffect(() => {
    if (successCount && successCount !== jobsSeen) { setJobsSeen(successCount); void refreshSaved(); onIncluded(); }
  }, [successCount]);

  const start = async () => {
    const value = text.trim();
    if (!value) return setError('请粘贴至少一行密钥账号串');
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await bridge!.autoLoginBatch(value, save);
      const parts = [`已加入 ${result.queued} 个账号`];
      if (result.duplicates.length) parts.push(`跳过重复 ${result.duplicates.length} 个`);
      if (result.errors.length) parts.push(`无法识别 ${result.errors.length} 行`);
      setNotice(parts.join('，'));
      if (result.errors.length) setError(result.errors.slice(0, 3).map(item => `第 ${item.index + 1} 行：${item.error}`).join('；'));
      if (result.queued && !result.errors.length) setText('');
    } catch (cause) { setError(friendly(cause)); }
    finally { setBusy(false); }
  };
  const saveSettings = async () => {
    setBusy(true); setError('');
    try {
      const state = await bridge!.autoLoginSaveSettings(settings);
      setLogin(state); setSettings(state.settings); setSettingsDirty(false); setNotice('自动登录设置已保存');
    } catch (cause) { setError(friendly(cause)); }
    finally { setBusy(false); }
  };
  const reauth = async (email: string) => {
    setError(''); setNotice('');
    try { setLogin(await bridge!.autoLoginReauth(email)); } catch (cause) { setError(friendly(cause)); }
  };
  const startSaved = async (email: string) => {
    setError(''); setNotice('');
    try { setLogin(await bridge!.autoLoginStartSaved(email)); } catch (cause) { setError(friendly(cause)); }
  };
  const remove = async (email: string) => {
    if (!window.confirm(`删除 ${email} 的本地密钥串？之后无法自动重授权。`)) return;
    setError(''); setNotice('');
    try { setSaved(await bridge!.autoLoginRemove(email)); setNotice('已删除本地密钥串'); } catch (cause) { setError(friendly(cause)); }
  };
  const toggle = async (row: SavedLoginRow) => {
    setError('');
    try { setSaved(await bridge!.autoLoginSetEnabled(row.email, !row.enabled)); } catch (cause) { setError(friendly(cause)); }
  };
  const include = async (row: SavedLoginRow) => {
    if (!row.accountId) return;
    setError('');
    try { await bridge!.includeAccount(row.accountId); setNotice('已加入检测面板'); onIncluded(); } catch (cause) { setError(friendly(cause)); }
  };
  const provideCode = async (request: PendingEmailRequest, url: string, code: string) => {
    setPendingBusy(request.jobId); setPendingErrors(old => ({ ...old, [request.jobId]: '' }));
    try { setLogin(await bridge!.autoLoginProvideCode({ email: request.email, url: url || undefined, code: code || undefined })); }
    catch (cause) { setPendingErrors(old => ({ ...old, [request.jobId]: friendly(cause) })); }
    finally { setPendingBusy(''); }
  };
  const cancelAll = async () => {
    try { setLogin(await bridge!.autoLoginCancel()); setNotice('已取消排队和进行中的登录'); } catch (cause) { setError(friendly(cause)); }
  };
  const running = login.running;
  const close = () => { if (running && window.confirm('自动登录仍在进行，关闭窗口不会取消后台任务。确定关闭？')) onClose(); else if (!running) onClose(); };

  return <dialog className="auto-login-dialog" ref={dialog} onCancel={event => { event.preventDefault(); close(); }} aria-labelledby="auto-login-heading">
    <header>
      <div><h2 id="auto-login-heading"><KeyRound size={19} />自动登录与批量补号</h2><p>Cockpit 只负责接收令牌；无痕浏览器、并发登录和自动重授权由智测完成。</p></div>
      <button className="icon-button" aria-label="关闭自动登录" onClick={close}><X size={20} /></button>
    </header>
    <div className="auto-login-body">
      <section className="login-section">
        <div className="section-heading"><div><h3>批量密钥账号串</h3><p>每行一个：邮箱----密码----2FA密钥----接码网址（网址可省略）。</p></div><span className="section-count">{saved.length} 个已存</span></div>
        <textarea className="batch-input" rows={5} spellCheck={false} maxLength={20000} value={text} disabled={running}
          placeholder={'user1@example.com----password----JBSWY3DPEHPK3PXP----https://mail.example/show/token/user1@example.com\nuser2@example.com----password----KRSXG5CTMVRXEZLU'} onChange={event => { setText(event.target.value); setError(''); }} />
        <div className="batch-options">
          <label className="privacy-toggle"><input type="checkbox" checked={save} disabled={running} onChange={event => setSave(event.target.checked)} />加密保存到本机，供自动重授权使用</label>
          <button className="button primary" disabled={busy || running || !text.trim()} onClick={() => void start()}>{busy ? '提交中…' : '开始批量登录'}</button>
        </div>
      </section>

      <section className="login-section">
        <div className="section-heading"><div><h3>自动重授权</h3><p>检测到授权过期时使用已存密钥串自动重新登录；失败或封禁按邮件通知设置发送提醒（需在设置页开启邮件通知）。</p></div></div>
        <div className="login-settings">
          <label>并发数<input type="number" min={1} max={5} value={settings.concurrency} disabled={running}
            onChange={event => { setSettings({ ...settings, concurrency: Number(event.target.value) }); setSettingsDirty(true); }} /></label>
          <label>失败重试间隔（分钟）<input type="number" min={5} max={1440} value={settings.cooldownMinutes} disabled={running}
            onChange={event => { setSettings({ ...settings, cooldownMinutes: Number(event.target.value) }); setSettingsDirty(true); }} /></label>
          <label>最大连续失败次数<input type="number" min={1} max={10} value={settings.retryLimit} disabled={running}
            onChange={event => { setSettings({ ...settings, retryLimit: Number(event.target.value) }); setSettingsDirty(true); }} /></label>
          <label className="privacy-toggle"><input type="checkbox" checked={settings.autoReauth} disabled={running}
            onChange={event => { setSettings({ ...settings, autoReauth: event.target.checked }); setSettingsDirty(true); }} />开启自动重授权</label>
          <button className="button" disabled={busy || running || !settingsDirty} onClick={() => void saveSettings()}>保存设置</button>
        </div>
      </section>

      {login.pending.map(request => <PendingPanel key={request.jobId} request={request} busy={pendingBusy === request.jobId}
        error={pendingErrors[request.jobId] || ''} onSubmit={(url, code) => void provideCode(request, url, code)} />)}

      {(error || notice) && <div className={`banner ${error ? 'error' : 'success'}`} role="status"><AlertTriangle size={17} /><span>{error || notice}</span><button aria-label="关闭提示" onClick={() => { setError(''); setNotice(''); }}><X size={15} /></button></div>}

      {login.jobs.length > 0 && <section className="login-section">
        <div className="section-heading"><div><h3>本次登录队列 <span className="section-count">{login.jobs.filter(job => job.status === 'running' || job.status === 'queued' || job.status === 'pending').length} 个进行中</span></h3><p>并发执行；成功账号会写入 Cockpit 并刷新额度。</p></div>
          {running && <button className="text-button danger" onClick={() => void cancelAll()}>取消全部</button>}</div>
        <ul className="login-jobs">{login.jobs.slice(-20).reverse().map(job => <JobRow key={job.id} job={job} />)}</ul>
      </section>}

      <section className="login-section">
        <div className="section-heading"><div><h3><Users size={16} /> 已存密钥串</h3><p>只保存加密后的密钥串；检测到授权失效时按上面的并发和间隔自动补号。</p></div><button className="text-button" disabled={busy} onClick={() => void refreshSaved()}><RefreshCw size={13} />刷新</button></div>
        {!saved.length ? <p className="field-help">还没有保存的密钥串。粘贴并登录成功后会自动加密保存。</p>
          : <ul className="saved-logins">{saved.map(row => <SavedRow key={row.email} row={row} retryLimit={login.settings.retryLimit} busy={running}
              onReauth={() => void reauth(row.email)} onRemove={() => void remove(row.email)} onToggle={() => void toggle(row)} onInclude={() => void include(row)} />)}</ul>}
      </section>
    </div>
    <footer>
      <span className="auto-login-hint">{running ? '后台登录进行中；等待验证码时请在上方补充链接或验证码。' : '账号密码只在本机加密存储；Cockpit 只接收交换后的令牌。'}</span>
      <button className="button" onClick={close}>{running ? '关闭窗口' : '完成'}</button>
    </footer>
  </dialog>;
}
