import { CockpitPool } from './cockpit-pool.mjs';
import { setTimeout as delay } from 'node:timers/promises';

export class Purification {
  constructor(store, options={}) {
    this.store=store;this.pool=options.pool || new CockpitPool();this.now=options.now || Date.now;
    this.onChange=options.onChange || (()=>{});this.onEvent=options.onEvent || (()=>{});
    this.members=[];this.states={};this.error=null;this.connected=false;this.tail=Promise.resolve();this.closed=false;this.lastRefresh=0;
  }
  configure(config,root,accounts,key) {
    const old=this.config;const oldRoot=this.root;
    this.config=config;this.root=root;this.accounts=accounts;this.key=key;
    if(oldRoot!==root){this.members=[];this.initialized=false;this.states=this.store.getMeta(`purification:${root}`)||{};}
    if(old && (!old.purification.enabled && config.purification.enabled || old.model!==config.model || old.effort!==config.effort || this.lastKey!==key)) {
      for(const state of Object.values(this.states)){state.passes=0;state.lastRunId=null;state.desired=null;state.pendingRun=null;state.observationUntil=null;}
      this.persist();
    }
    if(old && old.purification.observationSeconds!==config.purification.observationSeconds){for(const state of Object.values(this.states))if(state.enteredAt)state.observationUntil=config.purification.observationSeconds?state.enteredAt+config.purification.observationSeconds*1000:null;this.persist();}
    if(old)for(const id of config.accountIds)if(!old.accountIds.includes(id)&&this.states[id]){this.states[id].passes=0;this.states[id].desired=null;this.states[id].pendingRun=null;this.persist();}
    this.lastKey=key;
  }
  snapshot() {return {members:this.members,states:this.states,error:this.error,connected:this.connected,updatedAt:this.updatedAt || null};}
  persist(){this.store.setMeta(`purification:${this.root}`,this.states);}
  serial(work){const promise=this.tail.then(work);this.tail=promise.catch(error=>{this.error=error.message;this.onChange();});return promise;}
  async maintainConnection() {
    try {
      await this.pool.check(this.config.purification,this.root,this.accounts);
      this.connectionReady();
      this.error=null;
    } catch(error) {
      this.connected=false;this.error=error.message;
      this.unreachableChecks=error.code==='debug_unreachable'?(this.unreachableChecks||0)+1:0;
      const enabled=()=>!this.closed && this.config.purification.enabled && this.config.purification.autoReconnect;
      if(enabled() && this.pool.launch && this.unreachableChecks>=3 && (this.lastReconnectAttempt===undefined || this.now()-this.lastReconnectAttempt>=300000)) {
        this.lastReconnectAttempt=this.now();this.error='正在重启 Cockpit 以恢复后台连接';this.onChange();
        try {
          await this.pool.launch(this.config.purification);
          await this.waitForConnection(enabled);
        } catch(e) { this.error=`自动恢复失败：${e.message}`; }
      }
    }
    this.onChange();
  }
  connectionReady() {
    if (!this.connected) {
      for (const state of Object.values(this.states)) {
        if (state.errorCode === 'debug_unreachable' || state.errorCode === 'debug_starting') {
          state.retryAfter = null;
          state.retryCount = 0;
          state.error = null;
          state.errorCode = null;
        }
      }
    }
    this.connectionRetryAt = null;
    this.connected = true;
    this.unreachableChecks = 0;
    this.lastConnectionCheck = this.now();
  }
  async waitForConnection(shouldContinue) {
    const deadline = Date.now() + 25000;
    let lastError;
    while (shouldContinue() && Date.now() < deadline) {
      try { return await this.check(); }
      catch (error) {
        if (!['debug_unreachable', 'debug_starting'].includes(error.code)) throw error;
        lastError = error;
        await delay(500);
      }
    }
    throw lastError || new Error('Cockpit 后台连接已取消');
  }
  interval(id,time=this.now()) {
    const inside=this.members.includes(id)&&this.accounts.some(account=>account.id===id&&account.kind==='OAuth');
    if(!inside)return this.config.intervalSeconds;
    const state=this.states[id];
    return this.config.purification.enabled&&state?.observationUntil>time ? this.config.purification.observationIntervalSeconds : this.config.poolIntervalSeconds;
  }
  next(id,finished){
    const state=this.states[id],period=this.interval(id);
    const observing=this.config.purification.enabled&&this.members.includes(id)&&this.accounts.some(account=>account.id===id&&account.kind==='OAuth')&&state?.observationUntil>this.now();
    return observing ? Math.min(finished+period*1000,state.observationUntil) : finished+period*1000;
  }
  async refresh(force=false) {
    if(!this.root||this.closed||!force&&this.now()-this.lastRefresh<5000)return;
    if(this.refreshing)return this.refreshing;
    this.refreshing=this.serial(async()=>{this.lastRefresh=this.now();const root=this.root;const value=await this.pool.read(root);if(root!==this.root||this.closed)return;
      const previous=this.members;this.members=value.accountIds;this.updatedAt=this.now();
      if(this.initialized)for(const id of new Set([...previous,...this.members])) {
        const was=previous.includes(id),is=this.members.includes(id);if(was===is)continue;
        const state=this.states[id]||{passes:0};this.states[id]=state;
        if(is){state.enteredAt=this.now();state.observationUntil=this.config.purification.enabled && this.config.purification.observationSeconds ? this.now()+this.config.purification.observationSeconds*1000:null;}
        else {state.observationUntil=null;state.passes=0;state.manualHold=true;}
        this.onEvent(is?'pool_added':'pool_removed',id,'Cockpit 中的号池成员发生变化');
      }
      this.initialized=true;this.persist();this.onChange();
      if(this.config.purification.enabled&&this.pool.check&&(!this.lastConnectionCheck||this.now()-this.lastConnectionCheck>=30000)){
        this.lastConnectionCheck=this.now();await this.maintainConnection();
      }
      if(this.config.purification.enabled)await this.retryPending();
    }).catch(()=>{}).finally(()=>{this.refreshing=null;});return this.refreshing;
  }
  observe(run) {
    return this.serial(async()=>{
      if(this.closed||!this.config.purification.enabled||run.sourceDir!==this.root||run.evaluationKey!==this.key||!this.config.accountIds.includes(run.accountId))return;
      const account=this.accounts.find(a=>a.id===run.accountId);if(account?.kind!=='OAuth')return;
      const state=this.states[account.id]||{passes:0};this.states[account.id]=state;
      if(state.evaluationKey!==this.key){state.passes=0;state.desired=null;state.pendingRun=null;state.evaluationKey=this.key;}
      if(state.lastRunId===run.id)return;
      state.lastRunId=run.id;state.error=null;
      if(run.error){state.passes=0;if(state.desired==='add'){state.desired=null;state.pendingRun=null;}this.persist();this.onChange();return;}
      if(run.verdict==='degraded'){state.passes=0;state.desired=this.members.includes(account.id)?'remove':null;state.pendingRun=run.id;}
      else if(run.verdict==='normal') {
        if(state.desired==='remove'){state.desired=null;state.pendingRun=null;}
        state.passes=Math.min((state.passes||0)+1,100);
        if(!this.members.includes(account.id)&&!state.manualHold&&state.passes>=this.config.purification.passCycles){state.desired='add';state.pendingRun=run.id;}
      }
      this.persist();this.onChange();await this.retryPending();
    });
  }
  async retryPending() {
    if (this.connectionRetryAt && this.now() < this.connectionRetryAt) return;
    for(const [id,state] of Object.entries(this.states)) {
      if(this.closed||!this.config.purification.enabled)break;
      if(!this.config.accountIds.includes(id))continue;
      if(!state.desired)continue;
      if(state.retryAfter&&this.now()<state.retryAfter)continue;
      const account=this.accounts.find(a=>a.id===id);if(!account?.available)continue;
      const root=this.root,key=this.key,action=state.desired,runId=state.pendingRun;
      const valid=()=>!this.closed&&this.root===root&&this.key===key&&this.config.purification.enabled&&this.config.accountIds.includes(id)&&state.pendingRun===runId&&state.desired===action;
      if(action==='add'&&state.manualHold)continue;
      try {
        const poolBefore=await this.pool.read(root);
        const already=poolBefore.accountIds.includes(id)===(action==='add');
        if(!valid())return;
        if(!already)await this.pool.change(action,account,this.config.purification,root,this.accounts,valid);
        const after=await this.pool.read(root);
        if(this.root!==root)return;
        if(after.accountIds.includes(id)!==(action==='add'))throw new Error('Cockpit 未确认号池变动');
        // Persist the action and event in one synchronous transaction before publishing it.
        this.members=after.accountIds;state.desired=null;state.pendingRun=null;state.error=null;state.errorCode=null;state.retryAfter=null;state.retryCount=0;state.manualHold=false;
        if(action==='add'){state.enteredAt=this.now();state.observationUntil=this.config.purification.observationSeconds?this.now()+this.config.purification.observationSeconds*1000:null;}
        else{state.observationUntil=null;state.passes=0;}
        if(!already){this.connectionReady();this.error=null;}
        this.updatedAt=this.now();
        this.store.db.exec('BEGIN IMMEDIATE');
        try{this.persist();this.onEvent(action==='add'?'pool_added':'pool_removed',id,action==='add'?`连续 ${state.passes} 次检测通过，已加入号池${state.observationUntil?'并进入观察期':''}`:'检测到降智，已移出号池',`${runId}:pool:${action}`);this.store.db.exec('COMMIT');}
        catch(error){this.store.db.exec('ROLLBACK');throw error;}
        this.onChange();
      } catch(error){
        state.retryCount=Math.min((state.retryCount||0)+1,6);
        state.retryAfter=this.now()+Math.min(60000,5000*2**(state.retryCount-1));
        state.error=error.message==='fetch failed'?'Cockpit 后台连接不可用，请检查号池后台连接':error.message;
        state.errorCode=error.code;
        if (['debug_unreachable', 'debug_starting', 'debug_foreign'].includes(error.code)) {
          this.error=state.error;
          this.connected=false;
          this.connectionRetryAt=state.retryAfter;
          this.persist();this.onChange();return;
        }
        this.persist();this.onChange();
      }
    }
  }
  async check() {
    if(!this.root)throw new Error('请先读取 Cockpit 账号');
    try {await this.pool.check(this.config.purification,this.root,this.accounts);this.connectionReady();this.error=null;this.onChange();return this.snapshot();}
    catch(error){this.connected=false;this.error=error.message;this.onChange();throw error;}
  }
  async launch() {
    return this.serial(async () => {
      try { await this.check(); }
      catch (error) {
        if (error.code === 'debug_unreachable') {
          this.error = '正在启动 Cockpit 后台连接';
          this.onChange();
          await this.pool.launch(this.config.purification);
        } else if (error.code !== 'debug_starting') throw error;
        await this.waitForConnection(() => !this.closed);
      }
      await this.retryPending();
      return this.snapshot();
    });
  }
  async resume(id){if(!this.config.accountIds.includes(id))throw new Error('账号不在检测列表');const state=this.states[id];if(state){state.manualHold=false;state.passes=0;state.desired=null;state.pendingRun=null;this.persist();this.onChange();}}
  async shutdown(){this.closed=true;await this.tail;}
}
