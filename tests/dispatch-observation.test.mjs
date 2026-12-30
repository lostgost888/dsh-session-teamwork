import test from 'node:test';
import assert from 'node:assert/strict';
import { CallTelemetryRingBuffer } from '../lib/call-telemetry.mjs';
import { dispatchNativeMessage } from '../lib/native-message-transport.mjs';
import { apply } from '../index.mjs';
import { TurnObservation } from '../lib/turn-observation.mjs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('排队中的履约任务不拦停、不抢跑、不接受提前汇报',()=>{
  const ledger=new CallTelemetryRingBuffer();
  const delivery={callerSessionId:'a',targetSessionId:'b',callType:'task_hard',pendingMessageId:'m'};
  const report={callerSessionId:'b',targetSessionId:'a',callType:'task_report'};
  ledger.record(delivery);
  assert.deepEqual(ledger.getRemindableTasks('b'),[]);
  ledger.record(report);
  assert.equal(ledger.getPendingTasksForSession('b').length,1);
  ledger.consume('b','m');
  assert.equal(ledger.getRemindableTasks('b').length,1);
  ledger.record(report);
  assert.equal(ledger.getPendingTasksForSession('b').length,0);
});

test('显式通道不能静默换路',()=>{
  let calls=0;
  const a={status:'idle', followup(){calls++;}, steer(){assert.fail('unexpected steer');}};
  assert.throws(()=>dispatchNativeMessage(a,{},'steer'),/DeliveryMode/);
  assert.equal(calls,0);
  a.status='running';
  assert.equal(dispatchNativeMessage(a,{},'followup'),'followup');
  assert.equal(calls,1);
});

function fixture() {
  const live = new Map(), tools = new Map(), hooks = new Map(), effects = [], prompts = new Map();
  const root = {path:'/repo', sessionIds:[], attachSession(id){this.sessionIds.push(id);}};
  const registry = {list:()=>[root],archivedSessionIds:[]};
  const selection = {provider:'fixture',model:'offline'};
  const ctx = {
    tools: { register(t){tools.set(t.name,t);}, guard(fn){this.check=fn;},
      get:(name,a)=>a?.denied?.includes(name)?undefined:tools.get(name),
      getRegistration:(name,a)=>ctx.tools.get(name,a),getAll:a=>[...tools.values()].filter(t=>ctx.tools.get(t.name,a)) },
    agents: { get:id=>live.get(id), list:()=>[...live.values()], resume(){assert.fail('read-only operation resumed a peer');},
      async create(opts){ const b=make(opts.sessionId); await opts.setup(b.ctx,b);return {agent:b,dispose(){live.delete(b.id);}};} },
    llm:{isModelInCatalog:()=>true,resolveCallConfig:()=>selection},
    agentPresets:{composedPreset:scope=>scope.preset,resolve:id=>({id}),mount:(scope,id)=>{scope.preset=id;}},
    workingDirectory:{get:s=>s.header.cwd,host:s=>s.host}, workspaceRegistry:registry,
    sandboxPolicy:{resolve:({session})=>({mode:session.mode,workspaceRoot:'/repo'})},approval:{config:{policy:'ask'}},
    systemPrompt:{section(s){prompts.set(s.name,s);},context(s){prompts.set(s.name,s);}},
    on(name,fn){hooks.set(name,fn);},effect(fn){effects.push(fn());}
  };
  function make(id) {
    const events=[];
    const session={id,mode:'workspace-write',header:{id,cwd:'/repo',agentPreset:'standard'},
      get seq(){return events.length;},eventAt:i=>events[i],snapshotEvents:()=>events.slice(),surface:{nodes:[]},
      deriveEventMessage:e=>e.data.message,
      append(type,data){const event={seq:events.length,type,data};events.push(event);
        if(type==='assistant/message')session.surface.nodes.push(event.seq);
        hooks.get('session/event')?.(session,event);return event;}
    };
    const queue=[];
    let selected=selection;
    const agent={id,session,status:'idle',ctx:{preset:'standard'},queue,model:{current:()=>selected,select(value){selected=value;}},
      followup(m){queue.push(m);session.append('agent/inbox/spliced',{target:'next-turn',inserted:[m]});},
      steer(m){queue.unshift(m);session.append('agent/inbox/spliced',{target:'next-step',inserted:[m]});},
      start(turn){agent.status='running';agent.phase={kind:'running',turn,abort:new AbortController()};session.append('turn/start',{turn});session.append('step/start',{turn,step:1});},
      consume(){session.append('user/message',queue.shift());},
      finish(text,kind='completed'){
        const turn=agent.phase.turn;
        if(text!==undefined)session.append('assistant/message',{turn,step:1,message:{role:'assistant',content:[{type:'reasoning',text:'private'},{type:'text',text}]}});
        session.append('step/end',{turn,step:1});agent.status='idle';agent.phase={kind:'idle'};
        session.append('turn/end',{turn,reason:{kind}});
      }
    };
    live.set(id,agent);return agent;
  }
  apply(ctx,{storagePath:null});
  const a=make(`session-${randomUUID()}`), c=make('session-cccc0000');
  const run=(agent,name,args,extra={})=>tools.get(name).execute(args,{agent,...extra});
  const create=async (args={})=>{
    const result=await run(a,'session_create',{title:'peer',wait_ms:0,...args});
    assert.equal(result.success,true,result.message);
    return {b:live.get(result.sessionId),result};
  };
  const call=(from,to,type='notice',mode='auto')=>run(from,'session_call',{target_session_id:to.id,message:'fixture',call_type:type,delivery_mode:mode,wait_ms:0});
  const read=(b,d,other={})=>run(a,'session_read',{target_session_id:b.id,delivery_id:d,...other});
  const wait=(b,d,ms=0,extra={})=>run(a,'session_wait',{target_session_id:b.id,...(d&&{delivery_id:d}),timeout_ms:ms},extra);
  return {a,c,make,create,call,read,wait,run,live,tools,registry,ctx,hooks,prompts,ledger:ctx.callTelemetry,
    async close(){for(const f of effects.reverse()) await f?.();}};
}

test('Cordis !!js: session_create checks the active configuration before delivery', {
  skip: !process.env.DSH_HOST_ROOT && process.env.DSH_REQUIRE_REAL_HOST !== '1' && 'Requires DSH_HOST_ROOT'
}, async t => {
  assert.ok(process.env.DSH_HOST_ROOT);
  const host = createRequire(join(process.env.DSH_HOST_ROOT, 'node_modules/@deepseek-ai/dsh/package.json'));
  const { Context } = host('@deepseek-ai/cordis');
  const { Loader, isJsExpr } = host('@deepseek-ai/cordis-plugin-loader');
  const { parseEntryYaml } = host('@deepseek-ai/cordis-plugin-include');
  const home = mkdtempSync(join(tmpdir(), 'teamwork-loader-'));
  const keys = ['DSH_HOME', 'DSH_AGY_ENABLED', 'DSH_AGY_MCP_BRIDGE', 'DSH_AGY_TRANSPORT',
    'DSH_AGY_MCP_TOOL_ALLOWLIST', 'DSH_AGY_MCP_CONFIG_SCOPE'];
  const previous = keys.map(k => process.env[k]);
  t.after(() => {
    keys.forEach((k, i) => { if (previous[i] == null) delete process.env[k]; else process.env[k] = previous[i]; });
    rmSync(home, { recursive: true, force: true });
  });
  for (const key of keys) delete process.env[key];
  process.env.DSH_HOME = home;
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(Loader, { baseUrl: import.meta.url }).await();
  const loader = root.get('loader');
  let received;
  loader.builtins['bridge-fixture'] = { name:'bridge-fixture', apply(_ctx, config) { received = config; } };
  const config = parseEntryYaml(`enabled: !!js "process.env.DSH_AGY_ENABLED ?? 'true'"
mcpBridge: true
transport: acp
mcpConfigScope: acp`);
  await loader.create({ id:'bridge', name:'cordis:bridge-fixture', config });
  await loader.await();
  const row = loader.resolve('bridge');
  assert.ok(isJsExpr(row.options.config.enabled));
  assert.equal(received.enabled, 'true');
  assert.equal(row.fiber.effectiveConfig.enabled, received.enabled);
  const f = fixture();
  t.after(() => f.close());
  f.ctx.loader = { entries: () => [{ options: { ...row.options, name:'dsh-agy-link' }, fiber:row.fiber, disabled:row.disabled }] };
  const args = { initial_message:'check', call_type:'task_hard', preset:'standard', model:'antigravity/fixture', wait_ms:0 };
  const { b, result } = await f.create(args);
  assert.equal(result.deliveryState, 'delivered');
  assert.ok(result.deliveryId);
  b.start(1); b.consume();
  assert.equal(f.ledger.getRemindableTasks(b.id).length, 1);
  assert.equal((await f.call(b, f.a, 'task_report')).success, true);
  f.a.start(1); f.a.consume();
  assert.equal(f.ledger.getPendingTasksForSession(b.id).length, 0);
  process.env.DSH_AGY_MCP_BRIDGE = 'false';
  const blocked = await f.run(f.a, 'session_create', { ...args, title:'blocked' });
  assert.equal(blocked.error.code, 'CreatedNotDelivered');
  assert.match(blocked.message, /REPORT_UNSUPPORTED/);
  assert.match(blocked.message, /AGY_BRIDGE_DISABLED/);
  assert.equal(blocked.deliveryId, undefined);
  assert.equal(f.live.has(blocked.sessionId), false);
  assert.equal(f.ledger.getPendingTasksForSession(blocked.sessionId).length, 0);
});

test('旧包的原生和中继来源即使与本次投递同 ID，也不能作为新包回复读取',async t=>{
  for (const kind of ['plugin:dsh-call-session','dsh-call-session']) {
    const f=fixture();t.after(()=>f.close());
    const {b,result}=await f.create({initial_message:'test',call_type:'notice'});
    assert.ok(result.deliveryId);
    const message=b.queue[0];
    assert.equal(message.source.kind,'plugin:dsh-session-teamwork');
    b.queue[0]={...message,source:{...message.source,kind}};
    b.start(1);b.consume();b.finish('not from this plugin');
    const reply=await f.read(b,result.deliveryId);
    assert.equal(reply.state,'unverified');
    assert.equal(reply.text,undefined);
  }
});

test('第 7 轮未消费不拦停；只结第 8 轮，晚读不能误取第 9 轮',async t=>{
  const f=fixture();t.after(()=>f.close());const {b,result}=await f.create();
  assert.equal(result.deliveryId,undefined);
  b.start(7);
  const sent=await f.call(f.a,b,'task_hard','followup');
  const d=sent.deliveryId;
  assert.ok(d);assert.equal(sent.deliveryMode,'followup');
  assert.match(f.tools.get('session_call').output.render({},sent)[0].text,new RegExp(d));
  assert.equal((await f.wait(b,d)).state,'pending');
  await assert.rejects(f.call(f.a,b,'task_soft','steer'),/DeliveryOrder/);
  await f.hooks.get('agent/turn-stopping')({agent:b,turn:7});
  assert.equal(b.queue.length,1);
  await f.call(b,f.a,'task_report');
  assert.equal(f.ledger.getPendingTasksForSession(b.id).length,1);
  const pending=f.wait(b,d,1000);
  b.finish('old');
  await Promise.resolve();
  await assert.rejects(f.wait(f.c),/ObservationDenied/);
  b.start(8);b.consume();
  assert.equal(f.ledger.getRemindableTasks(b.id).length,1);
  assert.equal((await f.read(b,d)).state,'running');
  b.finish('answer 🌟x');
  assert.equal((await pending).turn,8);
  const late=await f.call(f.a,b);
  b.start(9);b.consume();b.finish('next');
  assert.equal((await f.read(b,late.deliveryId)).text,'next');
  const read=await f.read(b,d,{max_chars:8});
  assert.deepEqual([read.turn,read.text,read.truncated],[8,'answer 🌟',true]);
  assert.equal(f.ledger.getPendingTasksForSession(b.id).length,1);
  await f.call(b,f.a,'task_report');
  // The early, unmatched report is still queued ahead of the one that settles.
  f.a.start(1);f.a.consume();
  assert.equal(f.ledger.getPendingTasksForSession(b.id).length,1);
  f.a.consume();
  assert.equal(f.ledger.getPendingTasksForSession(b.id).length,0);
  const q=await f.run(f.a,'session_query',{cwd:'/repo',include_turns:true,query:b.id});
  assert.equal(q.sessions[0].turns,9);
  assert.equal((await f.run(f.a,'session_query',{cwd:'/repo/sub'})).count,0);
});

test('首条投递凭据与权限相互独立，不能借用、换实例、退回最新或恢复',async t=>{
  const f=fixture();t.after(()=>f.close());const {b,result}=await f.create({initial_message:'first',call_type:'notice'});
  const d=result.deliveryId;assert.ok(d);
  assert.match(f.tools.get('session_create').output.render({},result)[0].text,new RegExp(d));
  b.start(1);b.consume();b.finish('public');
  const args={target_session_id:b.id,delivery_id:d};
  assert.equal((await f.read(b,d)).text,'public');
  await assert.rejects(f.run(f.a,'session_read',{target_session_id:b.id}),/ObservationDenied/);
  for (const name of ['session_read','session_wait']) await assert.rejects(f.run(f.c,name,args),/ObservationDenied/);
  const existing=await f.call(f.a,f.c);
  await assert.rejects(f.read(f.c,existing.deliveryId),/ObservationDenied/);
  f.registry.archivedSessionIds.push(b.id);await assert.rejects(f.read(b,d));f.registry.archivedSessionIds.length=0;
  b.ctx.preset='private';await assert.rejects(f.read(b,d));b.ctx.preset='standard';
  b.denied=['session_read'];await assert.rejects(f.read(b,d));b.denied=[];
  b.session.host={id:'remote'};await assert.rejects(f.read(b,d));delete b.session.host;
  const fresh=new TurnObservation(f.ctx);
  assert.throws(()=>fresh.read(args,{agent:f.a},f.tools.get('session_read')),/ObservationDenied/);
  f.live.delete(b.id);await assert.rejects(f.read(b,d));f.make(b.id);await assert.rejects(f.wait(b,d));
});

for (const [name,kind,text,state] of [['取消','aborted','partial','failed'],['失败','error','partial','failed'],['无正文','completed',undefined,'empty'],['空文本','completed','','empty']]) {
  test(`${name}不得交付旧回答或思考块`,async t=>{
    const f=fixture();t.after(()=>f.close());const {b}=await f.create();
    await f.call(f.a,b);b.start(1);b.consume();b.finish('old');
    const sent=await f.call(f.a,b);b.start(2);b.consume();b.finish(text,kind);
    const r=await f.read(b,sent.deliveryId);assert.equal(r.state,state);assert.equal(r.text,undefined);
  });
}

test('同轮混入、用户接管与跨区读取均不得暴露正文',async t=>{
  const f=fixture();t.after(()=>f.close());const {b}=await f.create();
  const d=(await f.call(f.a,b)).deliveryId;b.start(1);b.consume();
  await f.call(f.c,b,'notice','steer');b.consume();b.finish('mixed');
  assert.equal((await f.read(b,d)).state,'ambiguous');
  b.followup({role:'user',id:'other',source:{kind:'user'}});
  assert.equal((await f.read(b,d)).text,undefined);
  b.session.header.cwd='/other';await assert.rejects(f.read(b,d));
});

test('仅承认有结构的宿主上下文，人工文本与仿冒的入箱时钟均不能通过',async t=>{
  const f=fixture();t.after(()=>f.close());const {b}=await f.create();
  const d=(await f.call(f.a,b)).deliveryId;
  b.start(1);b.consume();
  const clock={role:'user',id:'clock',source:{kind:'time-context',form:'snapshot',sections:[{name:'time-context',text:'fixture'}]},
    content:[{type:'text',text:'<system-reminder>\nfixture\n</system-reminder>'}]};
  b.session.append('user/message',clock);b.finish('ok');
  assert.equal((await f.read(b,d)).text,'ok');
  b.followup(clock);
  assert.equal((await f.read(b,d)).state,'ambiguous');
});

test('等待仅读新增序号，消息投影撤销后不得借用原始日志',async t=>{
  const f=fixture();t.after(()=>f.close());const {b}=await f.create();
  for(let i=0;i<200;i++) b.session.append('context/fixture',{});
  const d=(await f.call(f.a,b)).deliveryId;
  let calls=0;const at=b.session.eventAt;
  b.session.eventAt=i=>{calls++;return at(i);};
  b.session.snapshotEvents=()=>assert.fail('waiting must not scan snapshots');
  const result=f.wait(b,d,1000);
  b.start(1);b.consume();b.finish('ok');
  assert.equal((await result).state,'ended');assert.ok(calls<15);
  assert.equal((await f.read(b,d)).text,'ok');
  b.session.surface.nodes=[];
  assert.equal((await f.read(b,d)).state,'unverified');
});

test('即时查询、超时、取消、循环、撤权、批量停止、卸载均收回等待',async()=>{
  const f=fixture();const {b}=await f.create();const args={target_session_id:b.id,until:'next',timeout_ms:1000};
  assert.equal((await f.wait(b)).state,'idle');
  await assert.rejects(f.wait(f.a),/ObservationDenied/);
  await assert.rejects(f.run(f.a,'session_wait',{...args,delivery_id:'other'}),/InvalidParameter/);
  assert.equal((await f.run(f.a,'session_wait',{...args,timeout_ms:3})).state,'timeout');
  const next=f.run(f.a,'session_wait',args);b.start(1);b.finish('next');assert.equal((await next).turn,1);
  b.start(2);f.a.start(2);
  const abort=new AbortController();const active=f.wait(b,null,1000,{signal:abort.signal});
  await assert.rejects(f.run(b,'session_wait',{target_session_id:f.a.id,timeout_ms:10}),/ObservationDenied/);
  abort.abort();assert.equal((await active).state,'cancelled');
  const revoked=f.wait(b,null,1000);f.a.session.mode='read-only';b.finish('private');await assert.rejects(revoked);
  f.a.session.mode='workspace-write';const stopped=f.run(f.a,'session_wait',args);
  await f.hooks.get('workspace/session-stop')({sessionIds:[b.id,f.c.id]});assert.equal((await stopped).state,'cancelled');
  const unloading=f.run(f.a,'session_wait',{...args,target_session_id:f.c.id});await f.close();
  assert.equal((await unloading).state,'cancelled');
  assert.equal(f.ledger.size(),0);
});

test('收件、提取、消费和撤销是独立阶段，撤销不能堵塞后续 FIFO',async t=>{
  const f=fixture();t.after(()=>f.close());const {b}=await f.create();
  const sent=await f.call(f.a,b,'task_hard','followup');
  const remind=()=>f.prompts.get('task:remind').text({agent:b});
  assert.equal(remind(),'');
  const wait=f.wait(b,sent.deliveryId,1000);
  const message=b.queue.shift();
  f.hooks.get('agent/inbox/discarded')({agent:b,message});
  assert.equal((await wait).state,'cancelled');
  assert.equal(f.ledger.getPendingTasksForSession(b.id).length,0);
  assert.equal((await f.read(b,sent.deliveryId)).state,'cancelled');
  await f.call(f.a,b,'task_soft','followup');
  b.start(1);
  f.hooks.get('agent/inbox/claimed')({agent:b,message:b.queue[0],turn:1});
  assert.match(remind(),/task_report/);
  assert.equal(f.ledger.getRemindableTasks(b.id).length,0);
  b.consume();assert.equal(f.ledger.getRemindableTasks(b.id).length,1);
  await f.call(b,f.a,'task_report');assert.equal(remind(),'');
});
