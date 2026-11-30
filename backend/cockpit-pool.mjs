import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const cockpitOrigins = ['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'];
const associationError = 'Cockpit 移出此账号会清理关联配置，已保留在号池中';

function associatedAccounts(value) {
  const ids = new Set([value.boundOauthAccountId, ...(value.accountModelRules || []).map(rule => rule.accountId),
    ...(value.customRoutingRules || []).map(rule => rule.accountId), ...(value.imageGenerationAccountIds || []),
    ...Object.keys(value.imageGenerationAccountModels || {}), ...Object.keys(value.imageGenerationAccountPolicies || {})]);
  for (const key of value.apiKeys || []) {
    for (const id of [...(key.accountIds || []), ...(key.priorityAccountIds || []), key.preferredAccountId]) ids.add(id);
  }
  return [...ids].filter(Boolean);
}

function poolError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function invokePool(connection, command, args = {}, expectedMembers, timeout) {
  const result = await connection.evaluate(`(async () => {
    if (!${JSON.stringify(cockpitOrigins)}.includes(location.origin) || typeof window.__TAURI_INTERNALS__?.invoke !== 'function') return { error: 'bridge' };
    try {
      const invoke = (name, params) => window.__TAURI_INTERNALS__.invoke(name, params);
      const command = ${JSON.stringify(command)};
      const args = ${JSON.stringify(args)};
      const expected = ${JSON.stringify(expectedMembers ?? null)};
      const current = await invoke('codex_local_access_get_state');
      if (!current || !('collection' in current)) return { error: 'bridge' };
      const collection = current.collection;
      const ids = collection?.accountIds ?? [];
      if (!Array.isArray(ids)) return { error: 'bridge' };
      if (expected && (ids.length !== expected.length || expected.some(id => !ids.includes(id)))) return { error: 'different_pool' };
      if (command === 'codex_local_access_get_state') return { accountIds: ids };
      if (args.accountId && (${associatedAccounts.toString()})(collection).includes(args.accountId)) return { error: 'pool_association' };
      const response = await invoke(command, args);
      const updated = response?.state ?? response;
      return { accountIds: updated?.collection?.accountIds ?? [] };
    } catch { return { error: 'command' }; }
  })()`, timeout);
  if (result?.error === 'pool_association') throw poolError('pool_association', associationError);
  if (result?.error === 'different_pool') throw poolError('pool_mismatch', 'Cockpit 当前号池与本地数据不一致，等待同步后重试');
  if (result?.error === 'command') throw poolError('pool_command', command.endsWith('get_state') ? 'Cockpit 无法读取 API 号池状态' : 'Cockpit 未完成号池变动，请检查 API 服务和账号是否符合入池条件');
  if (!Array.isArray(result?.accountIds)) throw poolError('debug_starting', 'Cockpit 号池命令尚未就绪，请等待 Cockpit 启动完成');
  return result.accountIds;
}

export async function readCockpitPool(root) {
  const file = path.join(root, 'codex_local_access.json');
  const value = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(value.accountIds) || value.accountIds.some(id => typeof id !== 'string')) throw new Error('Cockpit 号池格式无效');
  return { source: await realpath(root), accountIds: value.accountIds, protectedIds: associatedAccounts(value), enabled: value.enabled === true };
}

export class CockpitPool {
  async read(root) { return readCockpitPool(root); }
  async connect(port) {
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
    } catch {
      throw poolError('debug_unreachable', `Cockpit 后台连接不可用（端口 ${port} 未响应），请在号池设置中点击“连接 Cockpit”`);
    }
    if (!response.ok) throw new Error('无法读取 Cockpit 调试页面');
    const targets = await response.json().catch(() => null);
    if (!Array.isArray(targets)) throw poolError('debug_foreign', '指定端口未返回 Cockpit 调试信息，请检查端口是否被其他程序占用');
    const pages = targets.filter(target => target?.type === 'page' && target.title === 'Cockpit Tools' &&
      cockpitOrigins.some(origin => target.url === origin || target.url?.startsWith(origin + '/')));
    if (pages.length === 0 && targets.length === 0) throw poolError('debug_starting', '等待 Cockpit 窗口载入');
    if (pages.length !== 1) throw poolError('debug_foreign', '指定端口未找到唯一的 Cockpit 窗口，请检查端口是否被其他程序占用');
    const address = new URL(pages[0].webSocketDebuggerUrl);
    if (address.protocol !== 'ws:' || !['127.0.0.1','localhost'].includes(address.hostname) || Number(address.port) !== port) throw new Error('调试连接必须为指定的本机端口');
    const socket = new WebSocket(address.href);
    await new Promise((resolve, reject) => { const timer=setTimeout(()=>{socket.close();reject(new Error('Cockpit 调试连接超时'));},3000); socket.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});socket.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('Cockpit 调试连接失败'));},{once:true}); });
    let serial=0;const pending=new Map();
    socket.addEventListener('message',event=>{const reply=JSON.parse(event.data);const job=pending.get(reply.id);if(job){pending.delete(reply.id);clearTimeout(job.timer);reply.error?job.reject(new Error('Cockpit 页面操作失败')):job.resolve(reply.result);}});
    socket.addEventListener('close',()=>{for(const job of pending.values()){clearTimeout(job.timer);job.reject(new Error('Cockpit 调试连接已关闭'));}pending.clear();});
    return { close:()=>socket.close(), evaluate:(expression, timeout=10000)=>new Promise((resolve,reject)=>{const id=++serial;const timer=setTimeout(()=>{pending.delete(id);reject(new Error('Cockpit 操作超时，等待重新核对号池状态'));},timeout);pending.set(id,{timer,reject,resolve:result=>result?.exceptionDetails||!result?.result?reject(new Error('Cockpit 后台命令无法执行')):resolve(result.result.value)});socket.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,returnByValue:true,awaitPromise:true}}));}) };
  }
  async check(config, root) {
    const connection=await this.connect(config.debugPort);
    try {
      const before = await this.read(root);
      await invokePool(connection, 'codex_local_access_get_state', {}, before.accountIds);
      return { connected: true, ready: true };
    } finally {connection.close();}
  }
  async change(action, account, config, root, _accounts, guard=()=>true) {
    if (!['add', 'remove'].includes(action)) throw new Error('号池操作无效');
    const before=await this.read(root);
    const wanted=action==='add';
    if(before.accountIds.includes(account.id)===wanted)return {changed:false};
    if (!wanted && before.protectedIds.includes(account.id)) throw poolError('pool_association', associationError);
    const connection=await this.connect(config.debugPort);
    try {
      if(!guard())return {changed:false};
      const ids = await invokePool(connection, wanted ? 'codex_local_access_append_accounts' : 'codex_local_access_remove_account',
        wanted ? { accountIds: [account.id] } : { accountId: account.id }, before.accountIds, 20000);
      if (ids.includes(account.id) !== wanted) throw poolError('pool_command', 'Cockpit 未接受此账号的号池变动，请检查 API 服务的账号限制');
      const deadline=Date.now()+5000;
      while(Date.now()<deadline){const after=await this.read(root);if(after.accountIds.includes(account.id)===wanted)return {changed:true};await delay(200);}
      throw new Error('号池变动未确认，请检查 Cockpit；将重新读取实际状态');
    } finally {connection.close();}
  }
  async launch(config) {
    if(process.platform!=='win32')throw new Error('后台号池联动目前仅支持 Windows');
    const script=await readFile(fileURLToPath(new URL('./cockpit-start.ps1',import.meta.url)),'utf8');
    await new Promise((resolve,reject)=>{const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,stdio:['pipe','pipe','pipe']});let errors='';const timer=setTimeout(()=>{child.kill();reject(new Error('启动 Cockpit 超时'));},20000);child.stdout.resume();child.stderr.on('data',b=>errors+=b);child.on('error',()=>{clearTimeout(timer);reject(new Error('无法运行 Cockpit 启动器'));});child.stdin.on('error',()=>{});child.on('exit',code=>{clearTimeout(timer);code===0?resolve():reject(new Error(errors.includes('占用')?'调试端口被占用，请更换端口':errors.includes('不一致')?'程序路径与运行中的 Cockpit 不一致':'无法启动 Cockpit，请确认程序路径和运行权限'));});child.stdin.end(JSON.stringify(config));});
  }
}
