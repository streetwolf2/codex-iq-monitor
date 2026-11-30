import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MonitorStore } from '../backend/store.mjs';
import { Purification } from '../backend/purification.mjs';
import { defaultConfig, validateConfig, evaluationKey } from '../backend/config.mjs';
import { readCockpitPool, CockpitPool } from '../backend/cockpit-pool.mjs';
import { Monitor } from '../backend/monitor.mjs';
const temp=()=>mkdtemp(path.join(os.tmpdir(),'iq-pool-'));
test('opted-in recovery waits for repeated unreachable checks, restarts once and reconnects', async () => {
  const f=await fixture({config:{purification:{...defaultConfig().purification,enabled:true,autoReconnect:true}}});
  let checks=0, launches=0;
  f.pool.check=async()=>{checks++;if(checks<=3){const e=new Error('调试端口未响应');e.code='debug_unreachable';throw e;}return {connected:true,ready:true};};
  f.pool.launch=async()=>{launches++;};
  for(let i=1;i<=3;i++){f.setNow(1000000+i*31000);await f.controller.refresh(true);if(i<3)assert.equal(launches,0);}
  assert.equal(launches,1);assert.equal(f.controller.snapshot().connected,true);
  await f.close();
});
test('automatic recovery is opt-in, ignores other errors and backs off failed restarts', async () => {
  const f=await fixture(); let launches=0;
  f.pool.launch=async()=>{launches++;throw new Error('启动失败');};
  const unreachable=()=>{const e=new Error('端口不可达');e.code='debug_unreachable';throw e;};
  f.pool.check=async()=>unreachable();
  for(let i=1;i<=4;i++){f.setNow(1000000+i*31000);await f.controller.refresh(true);}
  assert.equal(launches,0);
  f.controller.config.purification.autoReconnect=true;
  f.pool.check=async()=>{throw new Error('页面不兼容');};
  f.setNow(1200000);await f.controller.refresh(true);assert.equal(launches,0);
  f.pool.check=async()=>unreachable();
  for(let i=1;i<=5;i++){f.setNow(1200000+i*31000);await f.controller.refresh(true);}
  assert.equal(launches,1);
  f.setNow(1600000);await f.controller.refresh(true);assert.equal(launches,2);
  await f.close();
});
test('Cockpit pool commands work without account cards and verify persisted membership', async () => {
  const root = await temp();
  const file = path.join(root, 'codex_local_access.json');
  let collection = { accountIds: [], apiKey: 'SECRET', enabled: true };
  await writeFile(file, JSON.stringify(collection));
  const calls = [];
  const pool = new CockpitPool();
  pool.connect = async () => ({ close() {}, evaluate: expression => Function('window', 'location', `return ${expression}`)({
    __TAURI_INTERNALS__: { invoke: async (command, args) => {
      calls.push(command);
      if (command === 'codex_local_access_append_accounts') collection = { ...collection, accountIds: args.accountIds };
      if (command === 'codex_local_access_remove_account') collection = { ...collection, accountIds: collection.accountIds.filter(id => id !== args.accountId) };
      await writeFile(file, JSON.stringify(collection));
      return command.endsWith('append_accounts') ? { state: { collection } } : { collection };
    } },
  }, { origin: 'http://tauri.localhost' }) });
  const account = { id: 'one', kind: 'OAuth' };
  const config = { debugPort: 9223 };
  assert.deepEqual(await pool.check(config, root), { connected: true, ready: true });
  assert.equal((await pool.change('add', account, config, root, [])).changed, true);
  assert.equal((await pool.change('remove', account, config, root, [])).changed, true);
  assert.ok(calls.includes('codex_local_access_append_accounts'));
  assert.ok(calls.includes('codex_local_access_remove_account'));
  assert.equal(JSON.parse(await readFile(file, 'utf8')).apiKey, 'SECRET');
  collection = { ...collection, accountIds: ['another-pool'] };
  await assert.rejects(pool.change('add', account, config, root, []), { code: 'pool_mismatch' });
  assert.equal(calls.filter(command => command.endsWith('append_accounts')).length, 1);
});

test('one failed connection holds pending changes until a manual reconnect, then retries once', async () => {
  const f = await fixture({ members: ['one', 'two'], config: { accountIds: ['one', 'two'] } });
  let offline = true;
  let attempts = 0;
  let launches = 0;
  const unreachable = () => Object.assign(new Error('端口未响应'), { code: 'debug_unreachable' });
  const applyChange = f.pool.change;
  f.pool.change = async (...args) => { attempts++; if (offline) throw unreachable(); return applyChange(...args); };
  f.pool.check = async () => { if (offline) throw unreachable(); };
  f.pool.launch = async () => { launches++; offline = false; };
  try {
    await f.run('degraded');
    await f.run('degraded', { accountId: 'two' });
    assert.equal(attempts, 1);
    await f.controller.launch();
    assert.equal(launches, 1);
    assert.deepEqual(f.controller.snapshot().members, []);
    assert.deepEqual(f.actions, ['remove', 'remove']);
  } finally { await f.close(); }
});
async function fixture(options={}) {
  const store=new MonitorStore(await temp());let now=1000000,members=options.members||[],failure=false;
  const actions=[],events=[];const accounts=[{id:'one',name:'One',email:'one@example.test',kind:'OAuth',available:true},{id:'two',name:'Two',email:'two@example.test',kind:'OAuth',available:true}];
  const pool={read:async()=>({accountIds:[...members]}),change:async(action,account,_config,_root,_accounts,guard)=>{if(!guard())return;actions.push(action);if(failure)throw new Error('offline');members=action==='add'?[...new Set([...members,account.id])]:members.filter(id=>id!==account.id);},check:async()=>{},launch:async()=>{}};
  const config=validateConfig({...defaultConfig(),accountIds:['one'],purification:{...defaultConfig().purification,enabled:true,passCycles:2,observationSeconds:3600,observationIntervalSeconds:60},...options.config});
  const key=evaluationKey({...config,sourceDir:'root'});const controller=new Purification(store,{pool,now:()=>now,onEvent:(...args)=>events.push(args)});controller.configure(config,'root',accounts,key);await controller.refresh(true);
  let serial=0;
  return {store,controller,config,accounts,key,actions,events,pool,setMembers:value=>members=value,setFailure:value=>failure=value,setNow:value=>now=value,
    run:async(verdict='normal',extra={})=>{now+=1000;await controller.observe({id:String(++serial),accountId:'one',sourceDir:'root',evaluationKey:key,verdict,error:null,trigger:'automatic',...extra});},close:async()=>{await controller.shutdown();store.close();}};
}
test('legacy configs migrate with purification disabled and pool notification controls',()=>{
  const value=validateConfig({...defaultConfig(),purification:undefined,notifications:{...defaultConfig().notifications,onPoolAdded:undefined,onPoolRemoved:undefined}});
  assert.equal(value.purification.enabled,false);assert.equal(value.notifications.onPoolAdded,true);
  assert.throws(()=>validateConfig({...value,purification:{...value.purification,passCycles:0}}));
  assert.throws(()=>validateConfig({...value,purification:{...value.purification,executable:'evil.exe'}}));
});
test('manual and automatic passes both count once; degradation removes immediately',async()=>{
  const f=await fixture();await f.run('normal',{trigger:'manual',id:'manual-1'});assert.equal(f.controller.states.one.passes,1);
  await f.run('normal',{trigger:'manual',id:'manual-1'});assert.equal(f.controller.states.one.passes,1);assert.equal(f.actions.length,0);
  await f.run();assert.deepEqual(f.actions,['add']);assert.equal(f.controller.snapshot().members.includes('one'),true);
  await f.run();assert.deepEqual(f.actions,['add']);await f.run('degraded',{trigger:'manual'});assert.deepEqual(f.actions,['add','remove']);assert.equal(f.controller.states.one.passes,0);
  assert.deepEqual(f.events.map(e=>e[0]),['pool_added','pool_removed']);await f.close();
});
test('legacy periods migrate unchanged; pool periods validate and apply independently from automation',async()=>{
  const legacy=validateConfig({...defaultConfig(),intervalSeconds:900,poolIntervalSeconds:undefined});
  assert.equal(legacy.poolIntervalSeconds,900);
  for(const period of [0,59,86401,60.5,'600'])assert.throws(()=>validateConfig({...legacy,poolIntervalSeconds:period}));
  const f=await fixture({members:['one'],config:{...legacy,accountIds:['one','two'],poolIntervalSeconds:1200}});
  assert.equal(f.controller.interval('one'),1200);assert.equal(f.controller.interval('two'),900);
  assert.equal(f.controller.next('one',1000000),2200000);assert.equal(f.controller.next('two',1000000),1900000);
  f.controller.accounts.push({id:'api',kind:'API Key'});f.setMembers(['one','api']);await f.controller.refresh(true);
  assert.equal(f.controller.interval('api'),900);await f.close();
});
test('observation expiry uses the pool period instead of repeatedly scheduling an expired window',async()=>{
  const f=await fixture();f.config.poolIntervalSeconds=1200;f.controller.configure(f.config,'root',f.accounts,f.key);
  await f.run('normal',{trigger:'manual'});await f.run('normal',{trigger:'manual'});
  const end=f.controller.states.one.observationUntil;assert.equal(f.controller.interval('one'),60);
  f.setNow(end);assert.equal(f.controller.interval('one'),1200);assert.equal(f.controller.next('one',end-10000),end-10000+1200000);
  await f.run('degraded');assert.equal(f.controller.interval('one'),1800);await f.close();
});
test('errors break the pass streak but do not eject; observation period uses its own interval then returns to normal',async()=>{
  const f=await fixture();await f.run();await f.run(null,{error:'network'});assert.equal(f.controller.states.one.passes,0);await f.run();assert.equal(f.actions.length,0);await f.run();
  assert.equal(f.controller.interval('one'),60);const end=f.controller.states.one.observationUntil;
  assert.equal(f.controller.next('one',end-10000),end);f.setNow(end+1);assert.equal(f.controller.interval('one'),1800);
  await f.run(null,{error:'quota_exhausted'});assert.equal(f.actions.length,1);await f.close();
});
test('failed changes retry, survive restart, and confirm membership without duplicate notification',async()=>{
  const f=await fixture({members:['one']});f.setFailure(true);await f.run('degraded');assert.equal(f.controller.states.one.desired,'remove');assert.equal(f.events.length,0);
  await f.controller.shutdown();const resumed=new Purification(f.store,{pool:f.pool,now:()=>2000000,onEvent:(...args)=>f.events.push(args)});resumed.configure(f.config,'root',f.accounts,f.key);f.setFailure(false);await resumed.refresh(true);
  assert.equal(resumed.members.includes('one'),false);assert.equal(f.events.length,1);await resumed.refresh(true);assert.equal(f.events.length,1);await resumed.shutdown();f.store.close();
});
test('manual removal pauses reentry; explicit resume resets streak; manual pool changes are reported',async()=>{
  const f=await fixture({members:['one']});f.setMembers([]);await f.controller.refresh(true);assert.equal(f.controller.states.one.manualHold,true);await f.run();await f.run();assert.equal(f.actions.length,0);
  await f.controller.resume('one');await f.run();assert.equal(f.actions.length,0);await f.run();assert.deepEqual(f.actions,['add']);assert.equal(f.events.filter(e=>e[0]==='pool_removed').length,1);await f.close();
});
test('changed evaluation, disabled purification, unselected and obsolete results cannot add accounts',async()=>{
  const f=await fixture();await f.run();await f.run('normal',{evaluationKey:'old'});assert.equal(f.actions.length,0);
  f.controller.configure({...f.config,purification:{...f.config.purification,enabled:false}},'root',f.accounts,f.key);await f.run();assert.equal(f.actions.length,0);
  f.controller.configure(f.config,'root',f.accounts,'new-key');assert.equal(f.controller.states.one.passes,0);await f.run();assert.equal(f.actions.length,0);await f.close();
});
test('pool reader omits API secrets and unsafe removals leave associated policies intact',async()=>{
  const root=await temp();await writeFile(path.join(root,'codex_local_access.json'),JSON.stringify({enabled:true,accountIds:['one'],apiKey:'NEVER_EXPOSE',boundOauthAccountId:'one',apiKeys:[{key:'SECRET',accountIds:['one']}]}));
  const value=await readCockpitPool(root);assert.ok(!JSON.stringify(value).includes('SECRET'));assert.ok(!JSON.stringify(value).includes('NEVER_EXPOSE'));assert.ok(value.protectedIds.includes('one'));
  const pool=new CockpitPool(); const before=await readFile(path.join(root,'codex_local_access.json'),'utf8');
  await assert.rejects(()=>pool.change('remove',{id:'one'},defaultConfig().purification,root,[]),{code:'pool_association'});
  assert.equal(await readFile(path.join(root,'codex_local_access.json'),'utf8'),before);
});

test('Cockpit connection failures are actionable and pending pool changes back off retries',async()=>{
  await assert.rejects(()=>new CockpitPool().connect(1),/Cockpit 后台连接不可用/);
  const f=await fixture({members:['one']});f.setFailure(true);await f.run('degraded');
  const retryAt=f.controller.states.one.retryAfter;assert.ok(retryAt>1000000);const attempts=f.actions.length;
  await f.controller.retryPending();assert.equal(f.actions.length,attempts);await f.close();
});
test('monitor integrates automatic admission, observation scheduling, removal and durable HTML notification',async()=>{
  const root=await temp(),store=new MonitorStore(await temp());let now=1000000,reply='2',members=[];const sent=[];
  const config=validateConfig({...defaultConfig(),accountIds:['one'],enabled:true,intervalSeconds:600,purification:{...defaultConfig().purification,enabled:true,passCycles:1,observationSeconds:600,observationIntervalSeconds:60},notifications:{...defaultConfig().notifications,enabled:true,sender:'sender@example.test',recipient:'recipient@example.test',smtpHost:'smtp.example.test',onDegraded:false,onRecovered:false}});store.saveConfig(config);
  const account={id:'one',email:'one@example.test',name:'One',kind:'OAuth',plan:'plus',planLabel:'Plus',available:true,hourlyRemaining:50,weeklyRemaining:50};
  const monitor=new Monitor(store,{now:()=>now,listAccounts:async()=>({accounts:[account],sourceDir:root,sourceError:null}),readCredential:async()=>account,queryQuota:async()=>({hourlyRemaining:50,weeklyRemaining:50}),detectQuestion:async()=>({reply}),notificationSecrets:{available:()=>true,has:()=>true,get:()=> 'mock'},sendNotification:async(_config,_secret,notice)=>{sent.push(notice);},cockpitPool:{read:async()=>({accountIds:[...members]}),change:async(action,a)=>{members=action==='add'?[a.id]:[];}}});
  await monitor.refreshAccounts();await monitor.purifier.refresh(true);await monitor.tick();await Promise.all([...monitor.running.values()].map(j=>j.promise));await monitor.purifier.tail;if(monitor.mailDrain)await monitor.mailDrain;
  assert.ok(monitor.snapshot().poolStatus.members.includes('one'));assert.equal(monitor.statuses.one.nextRunAt,now+60000);assert.equal(sent.length,1);assert.match(sent[0].subject,/加入号池/);assert.match(sent[0].html,/号池内/);
  now+=60000;reply='3';await monitor.tick();await Promise.all([...monitor.running.values()].map(j=>j.promise));await monitor.purifier.tail;if(monitor.mailDrain)await monitor.mailDrain;
  assert.equal(members.length,0);assert.equal(sent.length,2);assert.match(sent[1].subject,/移出号池/);assert.match(sent[1].html,/号池外/);await monitor.shutdown();
});

test('manual monitor runs admit accounts and reschedule independent periods from the last completion',async()=>{
  const root=await temp(),store=new MonitorStore(await temp());let now=1000000,reply='2',members=[],requests=0;
  const config=validateConfig({...defaultConfig(),accountIds:['one'],intervalSeconds:600,poolIntervalSeconds:1200,purification:{...defaultConfig().purification,enabled:true,passCycles:2,observationSeconds:0}});store.saveConfig(config);
  const account={id:'one',email:'one@example.test',name:'One',kind:'OAuth',available:true,hourlyRemaining:50,weeklyRemaining:50};
  const monitor=new Monitor(store,{now:()=>now,listAccounts:async()=>({accounts:[account],sourceDir:root,sourceError:null}),readCredential:async()=>account,queryQuota:async()=>({hourlyRemaining:50,weeklyRemaining:50}),detectQuestion:async()=>{requests++;return {reply};},cockpitPool:{read:async()=>({accountIds:[...members]}),change:async(action,a)=>{members=action==='add'?[a.id]:[];}}});
  const manual=async()=>{await monitor.runNow(['one']);await Promise.all([...monitor.running.values()].map(j=>j.promise));await monitor.purifier.tail;};
  await monitor.refreshAccounts();await monitor.purifier.refresh(true);
  await manual();assert.equal(monitor.purifier.states.one.passes,1);assert.equal(monitor.statuses.one.nextRunAt,1600000);
  now+=1000;await manual();assert.deepEqual(members,['one']);assert.equal(monitor.purifier.states.one.passes,2);assert.equal(monitor.statuses.one.nextRunAt,2201000);
  now+=100000;await monitor.saveConfig({...monitor.config,enabled:true,poolIntervalSeconds:1800,intervalSeconds:300});
  assert.equal(requests,2);assert.equal(monitor.statuses.one.nextRunAt,2801000);
  now=1301000;await monitor.tick();assert.equal(requests,2);
  reply='3';await manual();assert.deepEqual(members,[]);assert.equal(monitor.purifier.states.one.passes,0);assert.equal(monitor.statuses.one.nextRunAt,1601000);
  now=1601000;await monitor.tick();await Promise.all([...monitor.running.values()].map(j=>j.promise));await monitor.purifier.tail;
  assert.equal(requests,4);await monitor.shutdown();
});
