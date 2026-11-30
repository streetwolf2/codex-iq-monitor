import { useCallback, useEffect, useRef, useState } from 'react';
import { version } from '../package.json';
import { Bird, Settings2, LayoutGrid, History, RefreshCw, Play, Square, Check, AlertTriangle, Search, Plus, Trash2, FolderOpen, X, Eye, EyeOff, Clock3, ArrowLeft, LoaderCircle, CheckCheck, KeyRound } from 'lucide-react';
import { getBridge } from './bridge';
import type { Account, AccountStatus, Config, Question, Run, Snapshot, TokenUsage } from './types';
import { selectedAccounts, usedPercent, balanceText, canDetect, quotaExhausted } from './accountView';
import { duration, tokenAmount, tokenCount, usageNote } from './tokenView';
import { questionUsage } from '../backend/usage.mjs';
import { SELECTABLE_SCORED_BENCHMARKS } from '../backend/cockpit-benchmark-bundle.mjs';
import { NotificationSettings } from './NotificationSettings';
import { PoolSettings } from './PoolSettings';
import { AutoLoginDialog } from './AutoLoginDialog';

const bridge = getBridge();
const date = (value?: number, full = false) => value ? new Date(value).toLocaleString('zh-CN', full ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '尚未检测';
const mask = (text: string, privateMode: boolean) => privateMode ? `${text.slice(0, text.length > 3 ? 2 : 1)}***${text.includes('@') ? text.slice(text.indexOf('@')) : ''}` : text;
const key = (state: Snapshot) => JSON.stringify([state.sourceDir, state.config.model, state.config.effort, state.config.questionBank !== 'custom' ? ['cockpit-v1.4.0', state.config.questionBank, state.config.questionCount] : state.config.questions, ...(state.config.antiMatch ? ['nonce-v2'] : [])]);
const friendlyError = (error: unknown) => String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const regularPeriod = (account: Account | undefined, config: Config, members: string[]) => account?.kind === 'OAuth' && members.includes(account.id) ? config.poolIntervalSeconds : config.intervalSeconds;

function verdict(account: Account, status: AccountStatus | undefined, state: Snapshot) {
  if (!account.available) return { text: account.unavailable?.includes('过期') ? '授权已过期' : '账号不可用', tone: 'warning', icon: AlertTriangle };
  if (quotaExhausted(account)) return { text: '额度耗尽', tone: 'warning', icon: AlertTriangle };
  if (status?.phase === 'running') return { text: '检测中', tone: 'running', icon: LoaderCircle };
  if (status?.phase === 'queued') return { text: '排队中', tone: 'running', icon: Clock3 };
  if (status?.phase === 'failed') return { text: '检测失败', tone: 'warning', icon: AlertTriangle };
  if (status?.verdict && status.evaluationKey !== key(state)) return { text: '待更新', tone: 'neutral', icon: Clock3 };
  if (status?.verdict === 'normal') return { text: '正常', tone: 'normal', icon: CheckCheck };
  if (status?.verdict === 'degraded') return { text: '降智', tone: 'degraded', icon: AlertTriangle };
  return { text: '未检测', tone: 'neutral', icon: Clock3 };
}

export function App() {
  const [state, setState] = useState<Snapshot | null>(null);
  const [tab, setTab] = useState<'accounts' | 'settings' | 'history'>('accounts');
  const [error, setError] = useState(''); const [notice, setNotice] = useState(''); const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<Run | null>(null); const [historyAccount, setHistoryAccount] = useState('');
  const [autoLoginOpen, setAutoLoginOpen] = useState(false);
  const alive = useRef(true);
  const detailOrigin = useRef<HTMLElement | null>(null);
  const receive = useCallback((next: Snapshot) => setState(old => !old || next.revision >= old.revision ? next : old), []);
  useEffect(() => {
    alive.current = true;
    if (!bridge) return;
    const unsubscribe = bridge.subscribe(receive);
    const openAutoLogin = bridge.subscribeAutoLoginOpen(() => setAutoLoginOpen(true));
    const sync = () => void bridge.state().then(next => { if (alive.current) receive(next); }).catch(e => { if (alive.current) setError(friendlyError(e)); });
    sync(); const timer = setInterval(sync, 15000);
    const visible = () => { if (document.visibilityState === 'visible') sync(); };
    document.addEventListener('visibilitychange', visible);
    return () => { alive.current = false; unsubscribe(); openAutoLogin(); clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
  }, [receive]);
  const action = async (work: () => Promise<unknown>, success = '') => {
    setBusy(true); setError(''); setNotice('');
    try { await work(); if (success) setNotice(success); return true; }
    catch (cause) { setError(friendlyError(cause)); return false; }
    finally { setBusy(false); }
  };
  const showRun = (id: string) => {
    detailOrigin.current = document.activeElement as HTMLElement | null;
    void action(async () => { const run = await bridge!.getRun(id); if (!run) throw new Error('未找到该检测记录'); setDetail(run); });
  };
  const changeTab = (value: typeof tab) => { setTab(value); setNotice(''); setError(''); };
  if (!bridge) return <main className="standalone-message"><Bird size={40} /><h1>请从桌面程序打开 Codex 智测</h1><p>账号读取与检测在本机后台执行。</p></main>;
  return <div className="app-shell">
    <header className="app-header"><div className="brand"><span className="brand-icon"><Bird size={23} /></span><div><strong>Codex 智测</strong><span>鹈鹕实时检测</span></div></div>
      <nav aria-label="主导航">{([
        ['accounts', '账号', LayoutGrid], ['settings', '设置', Settings2], ['history', '历史', History],
      ] as const).map(([value, label, Icon]) => <button key={value} className={tab === value ? 'nav-active' : ''} aria-current={tab === value ? 'page' : undefined} onClick={() => changeTab(value)}><Icon size={17} />{label}</button>)}</nav>
      <span className={`header-monitor ${state?.config.enabled ? 'enabled' : ''}`}><Clock3 size={15} />{state?.config.enabled ? '自动检测已开启' : '自动检测未开启'}</span>
    </header>
    <main className="main-content">
      {error && <div className="banner error" role="alert"><AlertTriangle size={18} /><span>{error}</span><button aria-label="关闭错误提示" onClick={() => setError('')}><X size={16} /></button></div>}
      {notice && <div className="banner success" role="status"><Check size={18} /><span>{notice}</span></div>}
      {!state ? <div className="loading"><LoaderCircle className="spin" size={22} /><p>正在读取本地账号…</p><button className="button" disabled={busy} onClick={() => void action(async () => receive(await bridge.state()))}>重试读取</button></div>
      : tab === 'accounts' ? <Accounts state={state} busy={busy} onSettings={() => changeTab('settings')}
          onAutoLogin={() => setAutoLoginOpen(true)}
          onRefresh={() => void action(async () => receive(await bridge.state()), '账号信息已更新')}
          onRun={id => void action(() => bridge.runNow(id ? [id] : undefined), '检测任务已提交')}
          onStop={() => void action(async () => receive(await bridge.setEnabled(false)), '自动检测已停止')}
          onHistory={id => { setHistoryAccount(id); changeTab('history'); }} />
      : tab === 'settings' ? <Settings state={state} busy={busy} onSave={(config, enable) => action(async () => receive(await bridge.saveConfig({ ...config, enabled: enable })), enable ? '设置已保存，自动检测已开启' : '设置已保存')}
          onError={setError} onStop={() => void action(async () => receive(await bridge.setEnabled(false)), '检测已停止')} />
      : <HistoryView state={state} accountId={historyAccount} setAccountId={setHistoryAccount} onRun={showRun} onError={setError} />}
    </main>
    <footer className="app-footer"><span>使用 Cockpit 本地账号 · 关闭主窗口后在托盘继续运行</span><span>Codex 智测 {version}</span></footer>
    {detail && <Details run={detail} privateMode={state?.config.privacy || false} returnFocus={detailOrigin.current} onClose={() => setDetail(null)} />}
    {autoLoginOpen && <AutoLoginDialog onClose={() => setAutoLoginOpen(false)} onIncluded={() => void action(async () => receive(await bridge.state()))} />}
  </div>;
}

function Accounts({ state, busy, onSettings, onAutoLogin, onRefresh, onRun, onStop, onHistory }: {
  state: Snapshot; busy: boolean; onSettings(): void; onAutoLogin(): void; onRefresh(): void; onRun(id?: string): void; onStop(): void; onHistory(id: string): void;
}) {
  const [search, setSearch] = useState(''); const [filter, setFilter] = useState('all');
  const added = selectedAccounts(state.accounts, state.config.accountIds);
  const counts = added.reduce((counts, account) => { const status = verdict(account, state.statuses[account.id], state); counts[status.text] = (counts[status.text] || 0) + 1; return counts; }, {} as Record<string, number>);
  const filtered = added.filter(account => {
    const haystack = `${account.name} ${account.email} ${account.tags.join(' ')}`.toLowerCase();
    return haystack.includes(search.toLowerCase()) && (filter === 'all' || verdict(account, state.statuses[account.id], state).text === filter);
  });
  const canRun = state.config.accountIds.some(id => state.accounts.some(a => a.id === id && canDetect(a)));
  return <>
    <div className="page-heading"><div><h1>检测面板</h1><p>仅显示已添加的检测账号与 API。</p></div><div className="actions"><button className="button" onClick={onSettings}><Plus size={16} />添加检测账号</button><button id="auto-login-trigger" className="button" onClick={onAutoLogin}><KeyRound size={16} />自动登录添加</button><button className="button" onClick={onRefresh} disabled={busy}><RefreshCw size={16} />刷新账号</button><button className="button primary" onClick={() => onRun()} disabled={busy || !canRun}><Play size={16} />立即检测</button></div></div>
    <section className="monitor-strip" aria-label="检测概况"><div className="strip-counts"><strong>{added.length} <span>个已添加</span></strong><span className="count-normal">{counts['正常'] || 0} 正常</span><span className="count-degraded">{counts['降智'] || 0} 降智</span></div>
      <div className="strip-running">{state.runningCount || state.queuedCount ? `${state.runningCount} 个检测中 · ${state.queuedCount} 个排队` : state.config.enabled ? `池内 ${duration(state.config.poolIntervalSeconds)} · 池外 / API ${duration(state.config.intervalSeconds)}${state.config.staggerEnabled ? ` · 错峰 ${duration(state.config.staggerSeconds)}` : ''}` : '在设置中选择账号并开启自动检测'}
        {state.config.enabled || state.runningCount || state.queuedCount ? <button onClick={onStop} disabled={busy}><Square size={13} />停止检测</button> : <button onClick={onSettings}>检测设置<Settings2 size={14} /></button>}</div>
    </section>
    {state.sourceError && <div className="banner error"><AlertTriangle size={18} /><span>{state.sourceError}</span><button onClick={onSettings}>选择目录</button></div>}
    <div className="account-toolbar"><label className="search-box"><Search size={17} /><input aria-label="搜索账号" placeholder={state.config.privacy ? '搜索账号标签' : '搜索名称、邮箱或标签'} value={search} onChange={e => setSearch(e.target.value)} /></label><label className="status-filter"><span>智商状态</span><select value={filter} onChange={e => setFilter(e.target.value)}>{['all', '正常', '降智', '未检测', '检测中', '检测失败', '额度耗尽', '授权已过期', '待更新', '账号不可用', '排队中'].map(x => <option value={x} key={x}>{x === 'all' ? '全部状态' : x}</option>)}</select></label></div>
    {!filtered.length ? <div className="empty-state"><LayoutGrid size={30} /><h2>{added.length ? '没有符合条件的账号' : '还没有添加检测账号'}</h2><p>{added.length ? '更换搜索词或状态筛选后再试。' : '添加要检测的 Codex 账号或 API，保存后将在这里显示。'}</p><button className="button" onClick={added.length ? () => { setSearch(''); setFilter('all'); } : onSettings}>{added.length ? '清除筛选' : '添加检测账号'}</button></div>
    : <div className="account-grid">{filtered.map(account => <AccountCard key={account.id} account={account} state={state} busy={busy} onRun={() => onRun(account.id)} onSettings={onSettings} onHistory={() => onHistory(account.id)} />)}</div>}
    <div className="source-line"><FolderOpen size={14} /><span title={state.sourceDir}>{state.config.privacy ? '账号目录已隐藏' : state.sourceDir}</span><span>{state.accounts.length} 个可添加 · 额度来源见卡片</span></div>
  </>;
}

function AccountCard({ account, state, busy, onRun, onSettings, onHistory }: { account: Account; state: Snapshot; busy: boolean; onRun(): void; onSettings(): void; onHistory(): void }) {
  const [resumeError,setResumeError]=useState('');
  const status = state.statuses[account.id]; const display = verdict(account, status, state); const Icon = display.icon;
  const selected = state.config.accountIds.includes(account.id); const active = ['running', 'queued'].includes(status?.phase || '');
  const stale = !!status?.verdict && status.evaluationKey !== key(state);
  const usage = state.tokenUsage?.[account.id];
  const pool=state.poolStatus;const poolAccount=pool.states[account.id];const observing=state.config.purification.enabled&&pool.members.includes(account.id)&&!!poolAccount?.observationUntil&&poolAccount.observationUntil>Date.now();
  const effectivePeriod=observing?state.config.purification.observationIntervalSeconds:regularPeriod(account,state.config,pool.members);
  const reason = account.unavailable || (quotaExhausted(account) ? '额度已用完，恢复后自动参与' : status?.error) || (stale ? '设置已更新，等待下个检测窗口' : '');
  const next = !state.config.enabled ? '已暂停' : !canDetect(account) ? '等待可用' : active ? status?.phase === 'queued' ? '排队中' : '检测中' : status?.nextRunAt ? date(status.nextRunAt) : '即将检测';
  return <article className="account-card compact-card" aria-label={`${mask(account.name, state.config.privacy)}账号`}>
    <div className="compact-heading"><h2 title={mask(account.name, state.config.privacy)}>{mask(account.name, state.config.privacy)}</h2><span className="plan-badge">{account.planLabel.replace(' 账号', '').toUpperCase()}</span></div>
    {account.email && account.name !== account.email && <p className="compact-email">{mask(account.email, state.config.privacy)}</p>}
    <div className="compact-meta"><span>{account.kind}</span>{account.current && <span>当前账号</span>}{account.tags.slice(0, 2).map(tag => <span key={tag}>{tag}</span>)}<span className="compact-model" title={state.config.model}>{state.config.model}</span></div>
    {account.kind==='OAuth'&&<div className="pool-card-state"><strong className={pool.members.includes(account.id)?'pool-inside':''}>{pool.updatedAt?pool.members.includes(account.id)?'号池内':'号池外':'号池状态未知'}</strong><span>{!state.config.purification.enabled?'自动提纯未开启':poolAccount?.desired?poolAccount.desired==='remove'?'待移出':'待加入':observing?`观察至 ${date(poolAccount?.observationUntil||undefined)}`:poolAccount?.manualHold?'手动移出 · 暂停入池':pool.members.includes(account.id)?'稳定运行':`连续通过 ${poolAccount?.passes||0}/${state.config.purification.passCycles}`}</span></div>}
    {state.config.purification.enabled&&poolAccount?.error&&<p className="pool-card-error" role="status">{poolAccount.error}</p>}
    {state.config.purification.enabled&&poolAccount?.manualHold&&<button className="text-button pool-resume" onClick={()=>{setResumeError('');void bridge!.resumePool(account.id).catch(e=>setResumeError(friendlyError(e)));}}>恢复自动入池</button>}
    {resumeError&&<p className="pool-card-error" role="alert">{resumeError}</p>}
    <div className="compact-quotas">{account.kind === 'API Key' ? <div className="compact-balance"><span>API 余额</span><strong>{balanceText(account.balance)}</strong></div> : ([['5h 已用', usedPercent(account.hourlyRemaining)], ['每周已用', usedPercent(account.weeklyRemaining)]] as const).map(([label, value]) => <div className="compact-quota" key={label}><div><span>{label}</span><strong>{value === null ? '未知' : `${value}%`}</strong></div><progress max={100} value={value ?? 0} aria-label={label} className={value === 100 ? 'exhausted' : ''} /></div>)}</div>
    <div className="compact-quota-source" title={account.quotaError || account.balance?.error || undefined}>{account.kind === 'API Key' ? account.balance?.error || '供应商余额' : `${account.quotaSource === 'live' ? '实时额度' : '缓存额度'} · ${account.quotaUpdatedAt ? date(account.quotaUpdatedAt) : '更新时间未知'}${account.quotaError ? ' · 刷新失败' : ''}`}</div>
    <div className={`compact-iq ${display.tone}`}><strong><Icon size={15} className={display.text === '检测中' ? 'spin' : ''} />{display.text}</strong><span>{status?.verdict ? `${status.matchedCount}/${status.totalCount} ${stale || active ? '上次命中' : '题目命中'}` : '尚无结论'}</span></div>
    {reason && <p className="compact-reason" title={reason}>{reason}</p>}
    <dl className="compact-stats"><div><dt>检测周期</dt><dd>{duration(effectivePeriod)}{observing && <small> · 观察期</small>}{state.config.staggerEnabled && <small> · 错峰 {duration(state.config.staggerSeconds)}</small>}</dd></div><div><dt>下次检测</dt><dd title={status?.nextRunAt ? new Date(status.nextRunAt).toLocaleString('zh-CN') : ''}>{next}</dd></div><div><dt>上次 Token</dt><dd title={usageNote(usage?.last?.usage)}>{tokenAmount(usage?.last?.usage).replace(' Tokens', '')}</dd></div><div><dt>累计 Token</dt><dd title={`${usageNote(usage?.total)}；仅累计已上报用量`}>{tokenAmount(usage?.total).replace(' Tokens', '')}{!!usage?.total.unreportedRequests && <small>（部分未上报）</small>}</dd></div></dl>
    <div className="compact-actions"><span title={status?.lastCheckedAt ? new Date(status.lastCheckedAt).toLocaleString('zh-CN') : ''}><Clock3 size={12} />{status?.lastCheckedAt ? date(status.lastCheckedAt) : '尚未检测'}</span><button title="检测历史" aria-label={`${mask(account.name, state.config.privacy)} 检测历史`} onClick={onHistory}><History size={16} /></button><button title="检测设置" aria-label={`${mask(account.name, state.config.privacy)} 检测设置`} onClick={onSettings}><Settings2 size={16} /></button><button title={active ? '检测进行中' : !canDetect(account) ? '账号或额度不可用' : '检测此账号'} aria-label={`${mask(account.name, state.config.privacy)} 检测此账号`} onClick={onRun} disabled={busy || !canDetect(account) || active || !selected}><Play size={16} /></button></div>
  </article>;
}

function Settings({ state, busy, onSave, onError, onStop }: { state: Snapshot; busy: boolean; onSave(config: Config & { smtpPassword?: string }, enabled: boolean): Promise<boolean>; onError(value: string): void; onStop(): void }) {
  const [draft, setDraft] = useState<Config>(() => structuredClone(state.config));
  const [validation, setValidation] = useState(''); const [unit, setUnit] = useState(60); const [poolUnit, setPoolUnit] = useState(60); const [directoryChanged, setDirectoryChanged] = useState(false);
  const [balanceBusy, setBalanceBusy] = useState(false);
  const [smtpPassword, setSmtpPassword] = useState(''); const [mailBusy, setMailBusy] = useState(false); const [mailResult, setMailResult] = useState('');
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { setDirectoryChanged(draft.sourceDir !== state.config.sourceDir); }, [draft.sourceDir, state.config.sourceDir]);
  useEffect(() => { setDraft(old => ({ ...old, enabled: state.config.enabled })); }, [state.config.enabled]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(state.config) || !!smtpPassword;
  const mailScope = (config: Config['notifications']) => JSON.stringify([config.smtpHost.toLowerCase(), config.smtpPort, config.security, config.username || config.sender, config.sender]);
  const mailStatus = { ...state.notificationStatus, hasPassword: state.notificationStatus.hasPassword && mailScope(draft.notifications) === mailScope(state.config.notifications) };
  const update = (change: Partial<Config>) => { setDraft(old => ({ ...old, ...change })); setValidation(''); };
  const question = (id: string, change: Partial<Question>) => update({ questions: draft.questions.map(q => q.id === id ? { ...q, ...change } : q) });
  const bankSize = SELECTABLE_SCORED_BENCHMARKS.filter(q => draft.questionBank === 'all' || q.suite === draft.questionBank).length;
  const save = (enabled: boolean) => {
    if (!form.current?.reportValidity()) return;
    if (draft.questions.some(q => !q.prompt.trim() || !q.expectedAnswer.trim())) return setValidation('请先在自定义题目中补全题目和参考答案。');
    if (enabled && !draft.accountIds.length) return setValidation('开启前请至少选择一个目标账号。');
    setValidation(''); void onSave({ ...draft, ...(smtpPassword ? { smtpPassword } : {}) }, enabled).then(ok => {
      if (ok) { setSmtpPassword(''); setDraft({ ...draft, enabled }); }
    });
  };
  const choose = async () => { try { const directory = await bridge!.chooseSource(); if (directory) { update({ sourceDir: directory, accountIds: [] }); setDirectoryChanged(true); } } catch (e) { onError(friendlyError(e)); } };
  const refreshBalances = async () => { setBalanceBusy(true); try { await bridge!.refreshBalances(); } catch (error) { onError(friendlyError(error)); } finally { setBalanceBusy(false); } };
  const testMail = async () => { setMailBusy(true); setMailResult(''); try { await bridge!.testNotification(); setMailResult('测试邮件已发送，请检查收件箱。'); } catch (error) { setMailResult(friendlyError(error)); } finally { setMailBusy(false); } };
  return <>
    <div className="page-heading"><div><h1>检测设置</h1><p>同一账号逐题检测；全部命中为正常，任意未命中为降智。</p></div><span className="draft-hint">{dirty ? '有未保存的更改' : '设置已保存'}</span></div>
    <form ref={form} className="settings-form" onSubmit={e => { e.preventDefault(); save(state.config.enabled && draft.accountIds.length > 0); }}>
      <section className="settings-section"><div className="section-heading"><h2>账号来源</h2><span>读取本地 Cockpit 账号</span></div><label htmlFor="source-dir">Cockpit 数据目录</label><div className="directory-field"><input id="source-dir" value={draft.sourceDir} placeholder={`自动查找 · ${state.config.privacy ? '默认数据目录' : state.sourceDir}`} onChange={e => { update({ sourceDir: e.target.value, accountIds: [] }); setDirectoryChanged(true); }} /><button type="button" className="button" onClick={() => void choose()}><FolderOpen size={16} />选择目录</button></div><p className="field-help">留空自动查找。只读取现有账号，凭据过期后请在 Cockpit 中更新。</p>{directoryChanged && <p className="field-help emphasis">请先保存新目录，再选择该目录中的目标账号。</p>}</section>
      <section className="settings-section"><div className="section-heading"><div><h2>检测题目</h2><p>参考答案仅用于本地匹配，不会发送给模型。</p></div>{draft.questionBank === 'custom' && <button type="button" className="button" disabled={draft.questions.length >= 20} onClick={() => update({ questions: [...draft.questions, { id: crypto.randomUUID(), prompt: '', expectedAnswer: '', matchMode: 'exact' }] })}><Plus size={16} />添加题目</button>}</div>
        <div className="parameter-grid"><label>题库<select value={draft.questionBank} onChange={e => update({ questionBank: e.target.value as Config['questionBank'], questionCount: 1 })}><option value="custom">自定义题目</option><option value="all">Cockpit 全部内置题库</option><option value="Cockpit">Cockpit 挑战题</option><option value="IFEval">IFEval</option><option value="SimpleBench">SimpleBench</option><option value="LiveBench">LiveBench</option></select></label>{draft.questionBank !== 'custom' && <label>每轮随机抽题数<input type="number" min={1} max={bankSize} step={1} required value={draft.questionCount} onChange={e => update({ questionCount: Number(e.target.value) })} /></label>}</div>
        {draft.questionBank !== 'custom' && <p className="field-help">共 {bankSize} 题，每个账号每轮不重复随机抽取；按 Cockpit v1.4.0 的规则评分。长上下文题会消耗更多额度。</p>}
        {draft.questionBank === 'custom' && <>
        {draft.questions.map((q, index) => <div className="question-editor" key={q.id}><div className="question-number"><strong>题目 {index + 1}</strong><button type="button" className="icon-button" aria-label={`删除题目 ${index + 1}`} disabled={draft.questions.length === 1} onClick={() => update({ questions: draft.questions.filter(x => x.id !== q.id) })}><Trash2 size={16} /></button></div><div className="question-fields"><label>题目 <span className="required">必填</span><textarea required maxLength={10000} rows={3} value={q.prompt} onChange={e => question(q.id, { prompt: e.target.value })} /></label><label>参考答案 <span className="required">必填</span><textarea required maxLength={10000} rows={3} value={q.expectedAnswer} onChange={e => question(q.id, { expectedAnswer: e.target.value })} /></label></div><fieldset className="match-choice"><legend>答案匹配方式</legend><label><input type="radio" name={`match-${q.id}`} checked={q.matchMode === 'exact'} onChange={() => question(q.id, { matchMode: 'exact' })} /><span><strong>完全命中</strong><small>回复与答案一致，忽略首尾空白</small></span></label><label><input type="radio" name={`match-${q.id}`} checked={q.matchMode === 'contains'} onChange={() => question(q.id, { matchMode: 'contains' })} /><span><strong>部分命中</strong><small>回复包含完整答案，区分大小写</small></span></label></fieldset></div>)}
        </>}</section>
      <section className="settings-section">
        <div className="section-heading"><h2>运行参数</h2></div>
        <div className="parameter-grid">
          <label>检测模型 <span className="required">必填</span><input required maxLength={128} value={draft.model} onChange={e => update({ model: e.target.value })} placeholder="输入账号支持的模型名称" /></label>
          <label>推理强度<select value={draft.effort} onChange={e => update({ effort: e.target.value })}>{['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(x => <option key={x}>{x}</option>)}</select></label>
          <label>号池内检测周期 <span className="required">必填</span><div className="interval-input"><input required type="number" min={60 / poolUnit} max={86400 / poolUnit} step={1 / poolUnit} value={draft.poolIntervalSeconds / poolUnit} onChange={e => update({ poolIntervalSeconds: Math.round(Number(e.target.value) * poolUnit) })} aria-label="号池内检测周期数值" /><select value={poolUnit} onChange={e => setPoolUnit(Number(e.target.value))} aria-label="号池内检测周期单位"><option value={1}>秒</option><option value={60}>分钟</option><option value={3600}>小时</option></select></div></label>
          <label>号池外 / API 检测周期 <span className="required">必填</span><div className="interval-input"><input required type="number" min={60 / unit} max={86400 / unit} step={1 / unit} value={draft.intervalSeconds / unit} onChange={e => update({ intervalSeconds: Math.round(Number(e.target.value) * unit) })} aria-label="号池外检测周期数值" /><select value={unit} onChange={e => setUnit(Number(e.target.value))} aria-label="号池外检测周期单位"><option value={1}>秒</option><option value={60}>分钟</option><option value={3600}>小时</option></select></div></label>
          <label>并发账号数<input type="number" required min={1} max={10} step={1} value={draft.concurrency} onChange={e => update({ concurrency: Number(e.target.value) })} /></label>
          <label>单题超时（秒）<input type="number" required min={30} max={1800} step={1} value={draft.timeoutSeconds} onChange={e => update({ timeoutSeconds: Number(e.target.value) })} /></label>
        </div>
        <p className="field-help">按 Cockpit 当前号池成员使用对应周期，自动提纯关闭时仍生效；API 使用号池外周期。开启提纯且处于入池观察期时，优先使用观察期检测间隔。每次完成后等待设定间隔，保存后从上次完成时间重新安排；单账号内题目按顺序执行，请求失败显示“检测失败”。</p>
      </section>
      <section className="settings-section compact-section"><label className="privacy-toggle"><input type="checkbox" checked={draft.staggerEnabled} onChange={e => update({ staggerEnabled: e.target.checked })} />开启错峰检测</label><label className="stagger-input">账号启动间隔（秒）<input type="number" min={1} max={3600} step={1} required disabled={!draft.staggerEnabled} value={draft.staggerSeconds} onChange={e => update({ staggerSeconds: Number(e.target.value) })} /></label><p className="field-help">自动检测和批量手动检测均按顺序错开启动，两个账号至少相隔设定秒数；仍受并发上限限制。单账号每轮完成后，继续等待原检测周期。{!draft.staggerEnabled && '错峰已关闭，账号可按并发上限同时开始。'}</p></section>
      <section className="settings-section"><div className="section-heading"><div><h2>添加检测账号 <span className="section-count">{draft.accountIds.length} 个已选</span></h2><p>勾选并保存后显示在主面板；取消勾选可移出面板，历史保留。</p></div></div>
        {!state.accounts.length ? <p className="field-help">未读取到账号，请选择正确的数据目录并保存。</p> : ([false, true] as const).map(isApi => {
          const group = state.accounts.filter(account => (account.kind === 'API Key') === isApi);
          return <fieldset key={String(isApi)} className="account-choice-group"><legend>{isApi ? 'API 账号' : 'Codex 账号'} <span>{group.length} 个</span></legend><div className="choice-group-actions">{isApi && <button type="button" className="text-button" disabled={balanceBusy || directoryChanged || !group.some(a => a.available)} onClick={() => void refreshBalances()}><RefreshCw size={14} />{balanceBusy ? '查询余额中…' : '刷新 API 余额'}</button>}<button type="button" className="text-button" disabled={directoryChanged || !group.some(a => a.available)} onClick={() => update({ accountIds: [...new Set([...draft.accountIds, ...group.filter(a => a.available).map(a => a.id)])] })}>选择此组可用账号</button></div>
            {!group.length ? <p className="field-help">没有{isApi ? ' API' : ' Codex'} 账号</p> : <div className="account-choice-list">{group.map(account => <label key={account.id} className={!account.available ? 'unavailable-choice' : ''}><input type="checkbox" checked={draft.accountIds.includes(account.id)} disabled={!account.available && !draft.accountIds.includes(account.id) || directoryChanged} onChange={e => update({ accountIds: e.target.checked ? [...draft.accountIds, account.id] : draft.accountIds.filter(id => id !== account.id) })} /><span><strong>{mask(account.name, draft.privacy)}</strong><small>{isApi ? `余额 ${balanceText(account.balance)}` : `${account.planLabel} · ${account.hourlyRemaining !== null && account.hourlyRemaining <= 0 ? '5 小时额度已用完' : `5 小时已用 ${usedPercent(account.hourlyRemaining) ?? '未知'}${account.hourlyRemaining === null ? '' : '%'}`} · 每周已用 ${usedPercent(account.weeklyRemaining) ?? '未知'}${account.weeklyRemaining === null ? '' : '%'}`}</small>{(account.unavailable || account.balance?.error) && <small className="choice-warning">{account.unavailable || account.balance?.error}</small>}</span></label>)}</div>}
          </fieldset>;
        })}
      </section>
      <section className="settings-section compact-section"><label className="privacy-toggle"><input type="checkbox" checked={draft.antiMatch} onChange={e => update({ antiMatch: e.target.checked })} />防题目检测</label><p className="field-help">开启后，在题目前和末尾各添加一个独立的 5–6 位随机码，每个码包含数字和符号。每个账号、每道题、每次请求重新生成，并要求模型忽略随机码。原题和参考答案不变，历史详情可查看实际发送的题目。</p></section>
      <PoolSettings config={draft.purification} status={state.poolStatus} dirty={dirty} onChange={value=>update({purification:{...draft.purification,...value}})}/>
      <NotificationSettings config={draft.notifications} status={mailStatus} password={smtpPassword} busy={busy || mailBusy} sending={mailBusy} dirty={dirty}
        onChange={change => { update({ notifications: { ...draft.notifications, ...change } }); setMailResult(''); }} onPassword={setSmtpPassword} onTest={() => void testMail()} />
      {mailResult && <p className="field-help" role="status">{mailResult}</p>}
      <section className="settings-section compact-section"><label className="privacy-toggle"><input type="checkbox" checked={draft.privacy} onChange={e => update({ privacy: e.target.checked })} />{draft.privacy ? <EyeOff size={18} /> : <Eye size={18} />}隐藏账号名称与邮箱</label><p className="field-help">开启检测会消耗所选账号的模型额度。关闭主窗口后，程序会保留在托盘中运行。</p></section>
      <p className="field-help schedule-help">保存后立即应用设置，下次检测按“当前模型上次检测时间 + 新周期”安排。窗口已到期则立即检测，未到期继续等待；没有该模型的历史时开始首轮。也可在面板手动检测。</p>
      {validation && <p className="validation-error" role="alert">{validation}</p>}
      <div className="settings-actions"><span>{Math.ceil(draft.accountIds.reduce((total,id)=>{const account=state.accounts.find(a=>a.id===id);const period=account?.kind==='OAuth' ? Math.min(draft.intervalSeconds,draft.poolIntervalSeconds,...(draft.purification.enabled&&draft.purification.observationSeconds>0?[draft.purification.observationIntervalSeconds]:[])) : draft.intervalSeconds;return total+(draft.questionBank === 'custom' ? draft.questions.length : draft.questionCount)*86400/Math.max(60,period);},0)).toLocaleString()} 次/日上限估算 · 按最短周期估算，实际受检测耗时影响</span><div className="actions">{(state.config.enabled || state.runningCount > 0 || state.queuedCount > 0) && <button type="button" className="button" disabled={busy} onClick={onStop}><Square size={15} />停止检测</button>}<button type="submit" className="button" disabled={busy || (directoryChanged && state.config.enabled)}>{busy ? '保存中…' : '保存设置'}</button><button type="button" className="button primary" disabled={busy || directoryChanged} onClick={() => save(true)}><Play size={16} />保存并开启</button></div></div>
      {directoryChanged && state.config.enabled && <p className="field-help">切换目录前请先停止检测，然后保存新目录。</p>}
    </form>
  </>;
}

function HistoryView({ state, accountId, setAccountId, onRun, onError }: { state: Snapshot; accountId: string; setAccountId(id: string): void; onRun(id: string): void; onError(value: string): void }) {
  const [items, setItems] = useState<Run[]>([]); const [hasMore, setHasMore] = useState(false); const [loading, setLoading] = useState(true);
  const offset = useRef(0);
  const historyRevision = Object.values(state.statuses).map(status => status.lastCheckedAt || 0).join('|');
  useEffect(() => {
    let disposed = false; setLoading(true); offset.current = 0;
    void bridge!.history(accountId, 0).then(result => { if (!disposed) { setItems(result.items); setHasMore(result.hasMore); offset.current = result.items.length; } }).catch(e => { if (!disposed) onError(friendlyError(e)); }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [accountId, historyRevision]);
  const more = async () => { setLoading(true); try { const result = await bridge!.history(accountId, offset.current); setItems(old => [...old, ...result.items]); offset.current += result.items.length; setHasMore(result.hasMore); } catch (e) { onError(friendlyError(e)); } finally { setLoading(false); } };
  return <><div className="page-heading"><div><h1>检测历史</h1><p>每个账号保留最近 100 次检测，点击记录查看完整答案。</p></div><label className="history-filter"><span>账号</span><select aria-label="历史记录账号筛选" value={accountId} onChange={e => setAccountId(e.target.value)}><option value="">全部账号</option>{state.accounts.map(a => <option value={a.id} key={a.id}>{mask(a.name, state.config.privacy)}</option>)}</select></label></div>
    {!items.length ? <div className="empty-state"><History size={30} /><h2>{loading ? '正在读取记录…' : '还没有检测记录'}</h2><p>完成一次检测后，结果会保存在这里。</p></div> : <div className="history-list">{items.map(run => <button className="history-row" key={run.id} onClick={() => onRun(run.id)}><span className={`history-icon ${run.error ? 'warning' : run.verdict}`} >{run.verdict === 'normal' ? <CheckCheck size={19} /> : <AlertTriangle size={19} />}</span><span className="history-identity"><strong>{mask(run.accountName, state.config.privacy)}</strong><small>{run.model} · {date(run.finishedAt, true)}</small></span><span className="history-tokens"><strong>{tokenAmount(run.tokenUsage)}</strong><small>{usageNote(run.tokenUsage)}</small></span><span className="history-verdict">{run.error ? '检测失败' : run.verdict === 'normal' ? '正常' : '降智'}<small>{run.error ? '查看失败原因' : `${run.matchedCount} / ${run.totalCount} 题命中`}</small></span><span className="history-detail">查看详情</span></button>)}</div>}
    {hasMore && <button className="button load-more" disabled={loading} onClick={() => void more()}>{loading ? '读取中…' : '加载更早记录'}</button>}
  </>;
}

function TokenSummary({ usage, title }: { usage?: TokenUsage; title: string }) {
  return <section className="token-summary" aria-label={title}><div className="token-summary-heading"><h3>{title}</h3><strong>{tokenAmount(usage)}</strong></div><dl>{([['输入', usage?.inputTokens], ['输出', usage?.outputTokens], ['缓存输入（含在输入中）', usage?.cachedTokens], ['思考输出（含在输出中）', usage?.reasoningTokens]] as const).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{tokenCount(value)}</dd></div>)}</dl>{!!usage?.unreportedRequests && <p>{usage.unreportedRequests} 次请求未上报用量，仅统计已知消耗。</p>}</section>;
}

function DetailQuestion({ question: q, index }: { question: NonNullable<Run['questions']>[number]; index: number }) {
  const unfinished = q.matched === null;
  return <section className="detail-question">
    <div><h3>题目 {index + 1}</h3><span className={unfinished ? 'neutral' : q.matched ? 'normal' : 'degraded'}>{unfinished ? '未完成' : q.matched ? '命中' : '未命中'} · {q.matchMode === 'benchmark' ? 'Cockpit 评分规则' : q.matchMode === 'exact' ? '完全命中' : '部分命中'}</span></div>
    <h4>原题</h4><pre>{q.prompt}</pre>
    {q.nonce && <><h4>本次请求题目（含随机码）</h4><pre>{q.sentPrompt}</pre></>}
    {q.prefixNonce && q.suffixNonce && <p className="nonce-note">前置随机码：<code>{q.prefixNonce}</code> · 末尾随机码：<code>{q.suffixNonce}</code></p>}
    <h4>参考答案</h4><pre>{q.expectedAnswer}</pre>
    <h4>模型回复</h4><pre>{q.reply || '未收到完整回复'}</pre>
    <TokenSummary usage={questionUsage(q.usage)} title="本题 Token 消耗" />
    {q.responseModel && <p className="field-help">回复模型 {q.responseModel}</p>}
  </section>;
}

function Details({ run, privateMode, returnFocus, onClose }: { run: Run; privateMode: boolean; returnFocus: HTMLElement | null; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); return () => { dialog.current?.close(); queueMicrotask(() => { if (returnFocus?.isConnected) returnFocus.focus(); }); }; }, []);
  return <dialog className="details-dialog" ref={dialog} onCancel={e => { e.preventDefault(); onClose(); }} onKeyDown={e => {
    if (e.key !== 'Tab') return;
    const controls = e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    const first = controls[0], last = controls[controls.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
  }} aria-labelledby="detail-heading"><header><div><h2 id="detail-heading">检测详情</h2><p>{mask(run.accountName, privateMode)} · {date(run.finishedAt, true)}</p></div><button className="icon-button" aria-label="关闭检测详情" onClick={onClose}><X size={20} /></button></header><div className="details-body"><div className="detail-summary"><strong className={run.verdict || 'warning'}>{run.error ? '检测失败' : run.verdict === 'normal' ? '正常' : '降智'}</strong><span>{run.matchedCount} / {run.totalCount} 题命中</span><span>{run.model} · {run.effort}</span>{run.antiMatch && <span>防匹配模式已开启</span>}</div><TokenSummary usage={run.tokenUsage} title="本轮 Token 消耗" />{run.error && <div className="banner error"><AlertTriangle size={18} /><span>{run.error}</span></div>}{run.questions?.map((q, i) => <DetailQuestion key={q.id} question={q} index={i} />)}{run.error && (!run.questions || run.questions.some(q => q.matched === null) || run.questions.length !== run.totalCount) && <p className="field-help">本轮未完成全部题目，未更新正常／降智结论。</p>}</div><footer><button className="button" onClick={onClose}><ArrowLeft size={16} />返回历史</button></footer></dialog>;
}
