import { useState } from 'react';
import { getBridge } from './bridge';
import type { PurificationConfig, Snapshot } from './types';
export function PoolSettings({config,status,dirty,onChange}:{config:PurificationConfig;status:Snapshot['poolStatus'];dirty:boolean;onChange:(value:Partial<PurificationConfig>)=>void}) {
  const [busy,setBusy]=useState(false),[result,setResult]=useState('');
  const command=async(launch:boolean)=>{setBusy(true);setResult('');try{const bridge=getBridge()!;const state=await (launch?bridge.launchCockpit():bridge.checkPool());setResult(state.poolStatus.error || '后台连接已就绪');}catch(e){setResult(String(e instanceof Error?e.message:e));}finally{setBusy(false);}};
  return <section className="settings-section" aria-label="号池提纯设置">
    <div className="section-heading"><div><h2>Cockpit 号池提纯</h2><p>自动管理所选 Codex OAuth 账号的 API 聚合号池成员资格。</p></div></div>
    <label className="privacy-toggle"><input type="checkbox" checked={config.enabled} onChange={e=>onChange({enabled:e.target.checked})}/>开启自动号池提纯</label>
    <label className="privacy-toggle"><input type="checkbox" checked={config.autoReconnect} onChange={e=>onChange({autoReconnect:e.target.checked})}/>断联后自动重启 Cockpit 并恢复连接</label>
    <p className="field-help">开启后，连续三次未连上时自动尝试恢复。两次自动重启至少间隔 5 分钟。</p>
    <div className="parameter-grid pool-parameters">
      <label>入池连续通过次数<input type="number" min={1} max={100} required value={config.passCycles} onChange={e=>onChange({passCycles:Number(e.target.value)})}/></label>
      <label>入池观察期（分钟）<input type="number" min={0} max={10080} required value={config.observationSeconds/60} onChange={e=>onChange({observationSeconds:Math.round(Number(e.target.value)*60)})}/></label>
      <label>观察期检测间隔（秒）<input type="number" min={60} max={86400} required value={config.observationIntervalSeconds} onChange={e=>onChange({observationIntervalSeconds:Number(e.target.value)})}/></label>
    </div>
    <p className="field-help">从开启后的新检测累计，手动和自动检测每次完整通过均计数一次。任一完整检测降智立即请求移出，检测失败会中断连续通过计数。观察期填 0 可关闭，结束后使用号池内检测周期；号池外使用独立周期，均在运行参数中设置。观察期也受额度和错峰设置限制。</p>
    <div className="mail-grid"><label>Cockpit 程序路径<input value={config.executable} onChange={e=>onChange({executable:e.target.value})} placeholder="留空识别正在运行的 Cockpit"/></label><label>本机调试端口<input type="number" min={1024} max={65535} required value={config.debugPort} onChange={e=>onChange({debugPort:Number(e.target.value)})}/></label></div>
    <div className="pool-controls"><button className="button" type="button" onClick={()=>void getBridge()!.chooseCockpit().then(value=>{if(value)onChange({executable:value});}).catch(e=>setResult(String(e)))}>选择程序</button><button className="button" type="button" disabled={dirty||busy} onClick={()=>void command(false)}>检查连接</button><button className="button primary" type="button" disabled={dirty||busy} onClick={()=>void command(true)}>{busy?'连接中…':'连接 Cockpit'}</button></div>
    <p className="field-help">保存设置后可连接。首次连接可能重启 Cockpit，API 服务会短暂中断。连接后可留在任意页面，待同步操作会自动继续。</p>
    <p className="field-help">如果移出会清理该账号的绑定、路由规则或专用 Key 范围，智测会保留该账号并在卡片上说明原因。</p>
    <div className="mail-status" role="status">{busy ? (status.error?.startsWith('正在') ? status.error : '正在连接 Cockpit…') : (status.error || (status.connected ? '后台连接已就绪' : result || '尚未连接 Cockpit'))}{dirty&&' · 有未保存的设置'}</div>
  </section>;
}
