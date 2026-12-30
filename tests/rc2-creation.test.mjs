import test from 'node:test';
import assert from 'node:assert/strict';
import { executeSessionCreate, SessionSafeguard } from '../lib/session-create.mjs';
import { SessionDirectory } from '../lib/session-directory.mjs';
import { DshHostGateway } from '../lib/dsh-host-gateway.mjs';
import { CallTelemetryRingBuffer } from '../lib/call-telemetry.mjs';
import { BoardStore } from '../lib/board-store.mjs';
import { getCanvasTelemetry } from '../lib/web-telemetry-route.mjs';
import { executeSessionCall } from '../lib/session-call.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const parentRoute = { provider: 'fixture', model: 'caller-next', reasoningEffort: 'high' };
const targetRoute = { provider: 'fixture', model: 'target', reasoningEffort: 'low' };
const callerId = 'session-11111111-1111-4111-8111-111111111111';
const coldId = 'session-22222222-2222-4222-8222-222222222222';

function fixture({ wrongPreset, wrongModel, brokenPreset, attachFails, callerMode, targetMode, store = [], denyApproval, sendFails, receive } = {}) {
  const calls = { create: [], resume: [], dispatched: [], disposed: [], observed: [], released: [] };
  const callerCtx = { preset: 'standard' };
  const agent = (id, header, initial) => {
    let selection = initial;
    const events = [];
    return {
      id, status: 'idle', ctx: {},
      session: { id, header: Object.freeze({ id, ...header }), append: (type, data) => events.push({ type, data }), snapshotEvents: () => events.slice() },
      model: { current: () => selection, select: (next) => { selection = wrongModel ? parentRoute : next; } },
      followup(message) {
        if (sendFails) throw new Error('native dispatch rejected');
        calls.dispatched.push({ route: selection, preset: this.ctx.preset });
        events.push({ type: 'agent/inbox/spliced', data: { target:'next-turn', start:0, inserted: [message] } });
        receive?.(this, message);
      }
    };
  };
  const caller = agent(callerId, { cwd: '/work/one', agentPreset: 'stale' }, parentRoute);
  caller.ctx = callerCtx;
  caller.options = { provider: 'stale', model: 'stale', reasoningEffort: 'stale', cwd: '/bad' };
  caller.session.requestHeader = () => ({ config: { provider: 'last', model: 'last', reasoningEffort: 'last' } });
  const live = new Map([[callerId, caller]]);
  const entries = ['/work/one', '/work/two', 'C:/Work/Repo'].map(path => ({ path, sessionIds: [], async attachSession(id) {
    if (attachFails) throw new Error('attach refused');
    this.sessionIds.push(id);
  } }));
  const rows = new Map(store.map(row => [row.header.id, row]));
  const report = { name:'session_call', execute() {} };
  const ctx = {
    tools: { getAll: () => [report], get: name => name === report.name ? report : undefined,
      registrations: { get: name => name === report.name ? report : undefined } },
    agents: {
      withoutInitiator: operation => operation(),
      list: () => [...live.values()], get: id => live.get(id),
      async create(options) {
        calls.create.push(options);
        const target = agent(options.sessionId, options.meta, undefined);
        await options.setup?.(target.ctx, target);
        live.set(target.id, target);
        return { agent: target, async dispose() { calls.disposed.push(target.id); live.delete(target.id); } };
      },
      async resume(options) {
        calls.resume.push(options);
        const row = rows.get(options.resumeSessionId);
        if (!row) throw new Error('missing');
        const target = agent(row.header.id, row.header, row.values.modelSelection?.next ?? row.values.modelSelection?.lastUsed ?? options.agentOptions);
        await options.setup?.(target.ctx, target);
        live.set(target.id, target);
        return { agent: target, async dispose() { calls.disposed.push(target.id); live.delete(target.id); } };
      }
    },
    agentDefaultModel: { currentSelection: () => parentRoute },
    agentPresets: {
      resolve: async id => { const wanted = id || 'standard'; if (!['standard','ptc'].includes(wanted)) throw new Error('unknown preset'); return { id: wanted, ...(brokenPreset && wanted === 'ptc' ? { broken: 'mount failed' } : {}) }; },
      mount: async (agentCtx, id) => { agentCtx.preset = wrongPreset ? 'standard' : id; },
      composedPreset: agentCtx => agentCtx?.preset,
      presetForSession: session => rows.get(session.id)?.values.agentPreset ?? session.header.agentPreset
    },
    llm: {
      isModelInCatalog: async (provider, model) => provider === 'fixture' && ['caller-next','target'].includes(model),
      resolveCallConfig: async selection => {
        if (selection.reasoningEffort && !['low','high'].includes(selection.reasoningEffort)) throw new Error('effort unsupported');
        return selection;
      }
    },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: (session.id === callerId ? callerMode : targetMode) || 'danger-full-access', workspaceRoot: session.header.cwd }) },
    approval: { config: { policy: 'ask' }, overrideOf: session => denyApproval && session.id === callerId ? 'never' : session.snapshotEvents().findLast(event => event.type === 'approval/policy')?.data.policy },
    workingDirectory: { get: s => s.header.cwd, host: () => undefined },
    workspaceRegistry: { list: () => entries, archivedSessionIds: store.filter(row => row.archived).map(row => row.header.id) },
    sessionQuery: {
      listSessions: async () => store.map(({ header }) => ({ header, persisted: true })),
      async observeSession(id) {
        calls.observed.push(id);
        const row = rows.get(id);
        if (!row) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
        return { header: row.header, cursor: -1, events: row.events ?? [], projections: { values: row.values }, [Symbol.dispose]() { calls.released.push(id); } };
      }
    }
  };
  const exec = { agent: caller };
  return { ctx, exec, caller, calls, safeguard: new SessionSafeguard({ ctx }) };
}

function create(f, args = {}) {
  return executeSessionCreate({ ctx: f.ctx, args: { title: 'new test', ...args }, exec: f.exec, options: { safeguard: f.safeguard } });
}

function resolve(f, id) {
  return new SessionDirectory(f.ctx).resolveTarget(id, {
    callerAgent: f.caller, exec: f.exec, gateway: new DshHostGateway(f.ctx)
  });
}

function environments(options) {
  const f = fixture(options);
  const entries = ['A','B','C'].map(id => ({ id, title:'project', defaultEnvironmentId:id+'-env', sessionIds:[],
    async attachSession(sid) { this.sessionIds.push(sid); } }));
  const [a,b,c] = entries;
  a.sessionIds.push(callerId);
  const resources = new Map(entries.map(ws => [ws.defaultEnvironmentId, [{kind:'dir', path:ws===c?'/work/two':'/work/one'}]]));
  c.sessionIds.push(coldId);
  resources.get(c.defaultEnvironmentId).push({kind:'dir',path:'/work/extra'});
  const registry = f.ctx.workspaceRegistry = {
    archivedSessionIds: [], list:()=>entries, get:id=>entries.find(w=>w.id===id),
    resolveBySession:id=>entries.find(w=>w.sessionIds.includes(id)),
    findByMainDirectory:async path=>entries.filter(w=>resources.get(w.defaultEnvironmentId)[0].path===path),
    environments:{ get:id=>({resources:resources.get(id)}), mainDirectory:id=>resources.get(id)[0].path }
  };
  const sibling = { ...f.caller, id:'session-sibling', session:{...f.caller.session,id:'session-sibling',header:{id:'session-sibling',cwd:'/work/one'}} };
  const unowned = { ...sibling, id:'session-unowned', session:{...sibling.session,id:'session-unowned',header:{id:'session-unowned',cwd:'/work/one'}} };
  b.sessionIds.push(sibling.id);
  const {get,list}=f.ctx.agents;
  f.ctx.agents.get=id=>[sibling,unowned].find(x=>x.id===id) ?? get(id);
  f.ctx.agents.list=()=>[...list(),sibling,unowned];
  return {...f,a,b,c,registry,sibling,unowned,resources};
}

test('同名同目录按 ID 查询、默认创建、看板分列；歧义路径在租约前拒绝', async () => {
  const f = environments();
  const dir = new SessionDirectory(f.ctx);
  assert.deepEqual(dir.query({},f.exec).sessions.map(s=>s.workspaceId), ['A']);
  assert.deepEqual(dir.query({cross_workspace:true},f.exec).sessions.map(s=>s.workspaceId), ['A','B']);
  for (const workspace of ['/work/one','/work/one/sub','/work/extra']) await assert.rejects(create(f,{workspace}),/WorkspaceNotRegistered/);
  assert.equal(f.calls.create.length,0);
  assert.equal(f.safeguard.rateLimits.size,0);
  const peer=await create(f);
  assert.equal(peer.workspaceId,'A');
  assert.equal(f.registry.resolveBySession(peer.sessionId),f.a);
  const third=await create(f,{workspace:'/work/two'});
  assert.equal(third.workspaceId,'C');
  const canvas=await getCanvasTelemetry(f.ctx,{sessionId:callerId});
  assert.notEqual(canvas.sessions.find(s=>s.id===callerId).workspace,canvas.sessions.find(s=>s.id===f.sibling.id).workspace);
});

test('无归属、远端、缺权限服务和同路径跨区不能借用调用方身份', async () => {
  const f = environments({callerMode:'workspace-write',targetMode:'workspace-write'});
  const call=target=>executeSessionCall(f.ctx,{target_session_id:target.id,call_type:'notice',message:'fixture'},f.exec);
  await assert.rejects(call(f.sibling),/PermissionDenied/);
  await assert.rejects(call(f.unowned),/WorkspaceNotRegistered/);
  f.resources.get('A-env').push({kind:'dir',path:'/unapproved'});
  await assert.rejects(create(f),/PermissionDenied/);
  f.registry.resolveBySession=()=>undefined;
  await assert.rejects(create(f),/WorkspaceNotRegistered/);
  const g=environments();
  g.ctx.workingDirectory.host=()=>({id:'remote'});
  await assert.rejects(create(g),/PermissionDenied/);
  delete g.ctx.workingDirectory.host;
  await assert.rejects(create(g),/PermissionDenied/);
  assert.equal(f.calls.dispatched.length+g.calls.dispatched.length,0);
});

test('挂接期间环境变化：不发首条、释放自建句柄并保留真实 ID',async()=>{
  const f=environments();
  f.a.attachSession=async id=>{f.a.sessionIds.push(id);f.resources.get('A-env')[0].path='/changed';};
  const result=await create(f,{initial_message:'must not send'});
  assert.equal(result.success,false);
  assert.deepEqual(f.calls.disposed,[result.sessionId]);
  assert.equal(f.calls.dispatched.length,0);
  assert.equal(f.safeguard.getInFlightCount('id:A'),0);
});

test('环境型冷恢复按真实 ID 授权并复核归属，不对失去归属的目标恢复',async()=>{
  const store=[{header:{id:coldId,cwd:'/work/two',agentPreset:'standard'},values:{agentPreset:'standard',modelSelection:{next:targetRoute}}}];
  const f=environments({store});
  assert.equal((await resolve(f,coldId)).targetAgent.id,coldId);
  const g=environments({store});
  g.ctx.llm.resolveCallConfig=async()=>{g.c.sessionIds.length=0;};
  await assert.rejects(resolve(g,coldId),/WorkspaceNotRegistered/);
  assert.equal(g.calls.resume.length,0);
});

test('公共黑板旧记录只按唯一作者和目录绑定；复载幂等，跨区不能清理',async t=>{
  const f=environments();
  const dir=mkdtempSync(join(tmpdir(),'call-identity-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'board.json');
  const legacy=(id,authorSessionId,authorWorkspace)=>({id,authorSessionId,authorWorkspace,status:'active',content:'synthetic',topic:'check'});
  writeFileSync(path,JSON.stringify({posts:[legacy('ambiguous',callerId,'/work/one'),legacy('safe',coldId,'/work/two'),legacy('unowned','unknown','/work/two')]}));
  const open=()=>new BoardStore({ctx:f.ctx,storagePath:path,debounceMs:0});
  const board=open();
  const other={agent:f.sibling};
  const postA=await board.executePost({topic:'check',content:'A'},f.exec);
  await board.executePost({topic:'check',content:'B'},other);
  assert.equal(board.get(postA.postId).workspaceId,'A');
  assert.equal((await board.executeList({},f.exec)).count,1);
  assert.equal((await board.executeList({cross_workspace:true},f.exec)).count,3);
  assert.equal((await board.executeClear({id:postA.postId,mode:'purge'},other)).clearedCount,0);
  assert.equal((await board.executeClear({topic:'check'},other)).clearedCount,1);
  assert.equal(board.get(postA.postId).status,'active');
  await board.close();
  const saved=readFileSync(path,'utf8');
  const again=open();
  assert.equal(again.get('safe').workspaceId,'C');
  for(const id of ['ambiguous','unowned']) assert.equal(again.get(id).workspaceId,undefined);
  await again.close();
  assert.equal(readFileSync(path,'utf8'),saved);
});

test('RC2 创建使用调用方下一选择和实际组合，不信旧请求头或元数据', async () => {
  const f = fixture();
  const result = await create(f, { initial_message: 'fixture', wait_ms: 0 });
  assert.equal(result.success, true);
  assert.equal(result.deliveryState, 'delivered');
  assert.deepEqual(f.calls.dispatched, [{ route: parentRoute, preset: 'standard' }]);
  assert.deepEqual(f.calls.create[0].agentOptions, parentRoute);
  assert.equal(f.calls.create[0].meta.origin, undefined);
  assert.equal(f.calls.create[0].meta.parentSession, undefined);
  assert.deepEqual(f.caller.model.current(), parentRoute);
});

test('RC2 新模型与档位、精确预设和 Windows 注册工作区影响首条消息，不改变调用方', async () => {
  const f = fixture();
  const result = await create(f, { model: 'fixture/target', reasoning_effort: 'low', preset: 'ptc', workspace: 'c:\\WORK\\repo\\', initial_message: 'fixture', wait_ms: 0 });
  assert.equal(result.success, true);
  assert.deepEqual(f.calls.dispatched, [{ route: targetRoute, preset: 'ptc' }]);
  assert.deepEqual(f.caller.model.current(), parentRoute);
  assert.equal(f.calls.create[0].meta.cwd, 'C:/Work/Repo');
  assert.deepEqual(f.ctx.workspaceRegistry.list()[2].sessionIds, [result.sessionId]);
});

test('RC2 完整权限预设的 never 不禁止已登记跨区，也没有把新目标审批放宽成 ask', async () => {
  const f = fixture({ denyApproval: true });
  let asked = 0;
  f.ctx.approval.setPolicy = () => { asked++; };
  f.ctx.permissionPresets = {
    current: () => 'danger-full-access',
    resolve: () => ({ sandbox: 'danger-full-access', approval: 'never' }),
    set: (session, name) => {
      assert.equal(name, 'danger-full-access');
      session.append('approval/policy', { policy: 'never' });
    }
  };
  const result = await create(f, { workspace: '/work/two', initial_message: 'fixture', wait_ms: 0 });
  assert.equal(result.success, true);
  assert.equal(asked, 0);
  assert.equal(f.ctx.approval.overrideOf(f.ctx.agents.get(result.sessionId).session), 'never');
  assert.equal(f.calls.dispatched.length, 1);
});

test('RC2 不存在的供应商、模型、档位和预设在创建前拒绝且不占配额', async () => {
  for (const [args, error, options] of [
    [{ model: 'unknown/target' }, /ModelUnavailable/],
    [{ model: 'fixture/unknown' }, /ModelUnavailable/],
    [{ model: 'target' }, /InvalidParameter/],
    [{ reasoning_effort: 'ultra' }, /ModelUnavailable/],
    [{ preset: 'absent' }, /PresetUnavailable/],
    [{ preset: 'ptc' }, /PresetUnavailable/, { brokenPreset: true }],
    [{ workspace: '/work/two/subdirectory' }, /WorkspaceNotRegistered/],
    [{ workspace: '/work/two' }, /PermissionDenied/, { callerMode: 'read-only' }]
  ]) {
    const f = fixture(options);
    await assert.rejects(create(f, { initial_message: 'fixture', ...args }), error);
    assert.equal(f.calls.create.length, 0);
    assert.equal(f.calls.dispatched.length, 0);
    assert.equal(f.safeguard.getInFlightCount('/work/one'), 0);
  }
});

test('RC2 回读不符或权限扩大不投递；挂载失败返回已建 ID 并释放失败句柄', async () => {
  for (const [options, args, error] of [
    [{ wrongPreset: true }, { preset: 'ptc' }, /PresetUnavailable/],
    [{ wrongModel: true }, { model: 'fixture/target' }, /ModelUnavailable/],
    [{ callerMode: 'read-only' }, {}, /PermissionDenied/],
    [{ denyApproval: true }, {}, /PermissionDenied/]
  ]) {
    const f = fixture(options);
    await assert.rejects(create(f, { initial_message: 'fixture', ...args }), error);
    assert.equal(f.calls.dispatched.length, 0);
    assert.equal(f.safeguard.getInFlightCount('/work/one'), 0);
  }
  const f = fixture({ attachFails: true });
  const result = await create(f, { initial_message: 'fixture' });
  assert.equal(result.success, false);
  assert.equal(result.sessionId, f.calls.create[0].sessionId);
  assert.equal(result.deliveryState, 'failed');
  assert.deepEqual(f.calls.disposed, [result.sessionId]);
  assert.equal(f.calls.dispatched.length, 0);
  assert.equal(f.safeguard.getInFlightCount('/work/one'), 0);
});

test('RC2 冷恢复采用目标投影的预设与下一模型、释放只读租约', async () => {
  const row = { header: { id: coldId, cwd: '/work/two', agentPreset: 'stale' }, values: { agentPreset: 'ptc', modelSelection: { next: targetRoute, lastUsed: parentRoute } } };
  const f = fixture({ store: [row] });
  const target = await resolve(f, '22222222');
  assert.equal(target.targetAgent.id, coldId);
  assert.equal(target.targetAgent.ctx.preset, 'ptc');
  assert.deepEqual(target.targetAgent.model.current(), targetRoute);
  assert.deepEqual(f.calls.resume[0].agentOptions, targetRoute);
  assert.deepEqual(f.calls.released, [coldId]);
});

test('RC2 冷恢复拒绝归档、子级、工作区越界和歧义，且不唤醒任何目标', async () => {
  const row = { header: { id: coldId, cwd: '/work/two', agentPreset: 'ptc' }, values: { agentPreset: 'ptc', modelSelection: { next: targetRoute } } };
  const second = { ...row, header: { ...row.header, id: 'session-22222222-1222-4222-8222-222222222222' } };
  for (const [store, id, error] of [
    [[{ ...row, archived: true }], coldId, /TargetNotFound/],
    [[{ ...row, header: { ...row.header, origin: 'subagent' } }], coldId, /TargetForbidden/],
    [[{ ...row, header: { ...row.header, cwd: '/work/unregistered' } }], coldId, /WorkspaceNotRegistered/],
    [[row, second], '22222222', /AmbiguousPrefix/],
    [[row, second], 'session-222', /at least 8/],
    [[row], callerId, /SelfCallForbidden/]
  ]) {
    const f = fixture({ store });
    await assert.rejects(resolve(f, id), error);
    assert.equal(f.calls.resume.length, 0);
    assert.equal(f.calls.dispatched.length, 0);
  }
});

test('RC2 新建首条通知任务或履约任务先检查汇报能力，明确保留已建 ID', async () => {
  for (const call_type of [undefined, 'task_hard', 'task_soft', 'notice']) {
    const f = fixture();
    f.ctx.callTelemetry = new CallTelemetryRingBuffer();
    f.ctx.tools.getAll = () => [{ name:'web_search' }];
    f.ctx.tools.get = () => undefined;
    const result = await create(f, { initial_message:'fixture', call_type, wait_ms:0 });
    assert.equal(result.sessionId, f.calls.create[0].sessionId);
    assert.equal(result.success, call_type === 'notice');
    assert.equal(f.calls.dispatched.length, call_type === 'notice' ? 1 : 0);
    assert.equal(f.ctx.callTelemetry.getPendingTasksForSession(result.sessionId).length,0);
    if (!result.success) {
      assert.equal(result.deliveryState, 'failed');
      assert.match(result.message, /REPORT_UNSUPPORTED/);
      assert.match(result.message, /notice/);
    }
  }
});

test('RC2 首消息没有目标收件事件时明确未知，不重试、不登记任务', async () => {
  const f = fixture({ sendFails: true });
  f.ctx.callTelemetry = new CallTelemetryRingBuffer();
  const result = await create(f, { initial_message: 'fixture', wait_ms: 0 });
  assert.equal(result.success, false);
  assert.equal(result.deliveryState, 'unknown');
  assert.equal(result.error.code, 'DeliveryUnknown');
  assert.equal(result.sessionId, f.calls.create[0].sessionId);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.ctx.callTelemetry.size(), 0);
  assert.equal(f.safeguard.getInFlightCount('/work/one'), 0);
});

for (const [kind, wait_ms, code] of [['blocked',300,'DELIVERY_REJECTED'], ['canceled',0,'DELIVERY_CANCELLED'], ['error',300,'START_FAILED']]) {
  test(`R2-03: session_create preserves the session ID after initial message ${kind}`, async () => {
    const f = fixture({receive(target, message) {
      const event = (type, data) => target.session.append(type, data);
      const finish = () => {
        event('agent/inbox/spliced', {target:'next-turn', start:0, removedCount:1, inserted:[], outcome:kind === 'canceled' ? 'canceled' : undefined});
        if (kind === 'error') event('agent/inbox/spliced', {target:'next-turn', start:0, inserted:[message]});
        if (kind !== 'canceled') event('turn/end', {reason:{kind, error:{message:'startup failed', code:'START_FAILED'}}});
      };
      if (wait_ms) setImmediate(finish);
      else finish();
    }});
    const ledger = f.ctx.callTelemetry = new CallTelemetryRingBuffer();
    const result = await create(f, {initial_message:'test', call_type:'task_hard', wait_ms});
    assert.equal(result.success,false);
    assert.equal(result.error.code,code);
    assert.equal(result.sessionId,f.calls.create[0].sessionId);
    assert.ok(f.ctx.agents.get(result.sessionId));
    assert.equal(f.calls.dispatched.length,1);
    assert.equal(f.safeguard.getInFlightCount('/work/one'),0);
    if (kind === 'error') {
      assert.deepEqual([result.status,result.deliveryState,result.executionState],['error','delivered','crashed']);
      assert.equal(result.error.messageQueued,true);
      assert.equal(ledger.getPendingTasksForSession(result.sessionId).length,1);
    } else {
      assert.deepEqual([result.status,result.deliveryState,result.executionState],['idle','failed','unverified']);
      assert.doesNotMatch(result.message,/崩溃|crash/i);
      assert.match(result.message,/重发|resend/i);
      assert.equal(ledger.getPendingTasksForSession(result.sessionId).length,0);
      assert.equal(ledger.query()[0].blockedReason,code);
    }
  });
}

test('RC2 并发限额不超发；取消的未提交创建释放租约并允许后续请求', async () => {
  const f = fixture();
  f.safeguard.maxActivePeerSessions = 1;
  const controller = new AbortController();
  f.exec.signal = controller.signal;
  const realCreate = f.ctx.agents.create;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.ctx.agents.create = async options => {
    entered();
    await new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  };
  const first = create(f);
  await started;
  assert.equal(f.safeguard.getInFlightCount('/work/one'), 1);
  await assert.rejects(create(f, { title: 'second' }), /QuotaExceeded/);
  controller.abort(new Error('fixture cancelled'));
  await assert.rejects(first, /fixture cancelled/);
  assert.equal(f.safeguard.getInFlightCount('/work/one'), 0);
  assert.deepEqual(f.safeguard.rateLimits.get(callerId), []);
  f.ctx.agents.create = realCreate;
  delete f.exec.signal;
  assert.equal((await create(f)).success, true);
});

test('RC2 冷恢复看见历史沙箱扩权时拒绝，存活目标也不得绕过授权', async () => {
  const row = { header: { id: coldId, cwd: '/work/one', agentPreset: 'ptc' }, values: { agentPreset: 'ptc', modelSelection: { next: targetRoute } }, events: [{ type: 'sandbox/mode', data: { mode: 'danger-full-access' } }] };
  const f = fixture({ store: [row], callerMode: 'workspace-write' });
  await assert.rejects(resolve(f, coldId), /PermissionDenied/);
  assert.deepEqual(f.calls.released, [coldId]);
  assert.equal(f.calls.resume.length, 0);
  const open = fixture({ store: [row] });
  await resolve(open, coldId);
  const originalPolicy = open.ctx.sandboxPolicy.resolve;
  open.ctx.sandboxPolicy.resolve = ({ session }) => session.id === callerId
    ? { mode: 'read-only', workspaceRoot: '/work/one' }
    : originalPolicy({ session });
  await assert.rejects(resolve(open, coldId), /PermissionDenied/);
  assert.equal(open.calls.resume.length, 1);
  assert.equal(open.calls.dispatched.length, 0);
});

test('RC2 查询不包含无实际工作区、远端或未登记的跨区记录，也不唤醒目标', () => {
  const f = fixture();
  const live = (id, cwd, current = cwd) => ({ id, status: 'idle', session: { id, header: { cwd }, current } });
  const same = live('same', '/work/one');
  const registered = live('registered', '/work/one', '/work/two');
  const remote = live('remote', '/work/one');
  const unknown = live('unknown', '');
  const unregistered = live('unregistered', '/work/three');
  f.ctx.agents.list = () => [f.caller, same, registered, remote, unknown, unregistered];
  f.ctx.workingDirectory = { get: s => s.current ?? s.header.cwd, host: s => s.id === remote.id ? { id: 'other' } : undefined };
  const directory = new SessionDirectory(f.ctx);
  const query = cross_workspace => directory.query({ cross_workspace }, f.exec).sessions.map(s => s.sessionId);
  assert.deepEqual(query(false), [callerId, same.id]);
  assert.deepEqual(query(true), [callerId, same.id, registered.id]);
  assert.equal(f.calls.resume.length, 0);
});
