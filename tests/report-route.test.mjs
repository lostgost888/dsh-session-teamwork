import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.mjs';
import { createMockAgent } from './helpers/mock-agent.mjs';

function fixture() {
  const entries = new Map(), hooks = new Map(), prompts = new Map();
  const a = createMockAgent('session-11111111-1111-4111-8111-111111111111');
  const b = createMockAgent('session-22222222-2222-4222-8222-222222222222');
  const live = new Map([[a.id, a], [b.id, b]]);
  for (const agent of live.values()) {
    agent.model = { current: () => ({provider: 'fixture', model: 'native'}) };
    agent.session.mode = 'workspace-write';
    const receive = agent.followup;
    agent.followup = message => {
      receive(message);
      agent.session.append('agent/inbox/spliced', { inserted: [message] });
      agent.session.append('user/message', message);
    };
  }
  const program = { name: 'run_code' };
  const ptc = { get: name => name === 'run_code' ? program : undefined, declaredBy: step => step.declares(program),
    bindings: agent => agent.bindings ?? [...entries.values()] };
  const ctx = {
    workspaceRegistry: { list: () => [entry], archivedSessionIds: [] },
    workingDirectory: { get: s => s.header.cwd, host: () => undefined },
    agents: { withoutInitiator: fn => fn(), get: id => live.get(id), list: () => [...live.values()] },
    tools: {
      register: tool => entries.set(tool.name, tool), registrations: { get: name => entries.get(name) },
      getAll: agent => agent?.roots ?? [...entries.values()],
      get(name, agent) { return this.getAll(agent).find(t => t.name === name); },
      selectBaseRoot: () => ptc, guard(fn) { this.check = fn; }
    },
    sandboxPolicy: { resolve: ({session}) => ({mode: session.mode, workspaceRoot: session.header.cwd}) },
    approval: { overrideOf: session => session.approval ?? 'ask' },
    systemPrompt: { section: s => prompts.set(s.name,s), context: s => prompts.set(s.name,s) },
    on: (name, hook) => hooks.set(name,hook)
  };
  const entry = { path: a.session.header.cwd, sessionIds: [a.id, b.id] };
  apply(ctx, { storagePath: null, locale: 'zh' });
  const tool = entries.get('session_call');
  const send = (from, to, kind) => tool.execute({target_session_id:to.id, message:'test', call_type:kind, wait_ms:0}, {agent:from});
  const pending = () => ctx.callTelemetry.getPendingTasksForSession(b.id);
  const stop = () => hooks.get('agent/turn-stopping')({ agent:b, turn:1 });
  const prompt = (name, step) => prompts.get(name).text({agent:b, scope:b, toolStep:step});
  return {a,b,ctx,send,pending,stop,prompt,program,ptc,hooks,tool};
}

for (const kind of ['task_hard','task_soft']) {
  for (const [scenario, configure, code] of [
    ['web', ({b}) => { b.roots = [{name:'web_search'}]; }, 'REPORT_UNSUPPORTED'],
    ['shadow', ({b,tool}) => { b.roots = [{...tool}]; }, 'REPORT_UNSUPPORTED'],
    ['unknown', ({ctx}) => { ctx.tools.getAll = () => { throw Error('unavailable'); }; }, 'REPORT_UNVERIFIED'],
    ['read-only', ({b}) => { b.session.mode = 'read-only'; }, 'REPORT_FORBIDDEN'],
    ['reverse', ({a}) => { a.session.mode = 'danger-full-access'; }, 'REPORT_FORBIDDEN'],
    ['approval', ({b}) => { b.session.approval = 'never'; }, 'REPORT_FORBIDDEN'],
    ['no binding', ({b,program}) => { b.roots = [program]; b.bindings = []; }, 'REPORT_UNSUPPORTED'],
    ['no PTC API', ({b,program,ptc}) => { b.roots = [program]; delete ptc.bindings; }, 'REPORT_UNVERIFIED'],
    ['AGY hides PTC', ({b,program}) => { b.roots = [program]; b.model.current = () => ({provider:'antigravity'}); }, 'REPORT_UNSUPPORTED']
  ]) test(`${kind}: reject ${scenario} before contacting the peer`, async () => {
    const f = fixture(); configure(f);
    const result = await f.send(f.a,f.b,kind);
    assert.equal(result.success,false);
    assert.equal(result.error.code,code);
    assert.match(result.message,/notice/);
    assert.equal(f.b.received.length,0);
    assert.equal(f.ctx.callTelemetry.size(),0);
    assert.equal(f.pending().length,0);
  });
}

function isolateBridge(t, settings) {
  const home = mkdtempSync(join(tmpdir(),'report-route-'));
  const keys = ['DSH_HOME','DSH_STATE_DIR','DSH_AGY_ENABLED','DSH_AGY_MCP_BRIDGE',
    'DSH_AGY_MCP_TOOL_ALLOWLIST','DSH_AGY_TRANSPORT','DSH_AGY_MCP_CONFIG_SCOPE','DSH_AGY_MCP_BRIDGE_SCOPE'];
  const previous = keys.map(key => process.env[key]);
  t.after(() => {
    keys.forEach((key,i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
    rmSync(home,{recursive:true,force:true});
  });
  for (const key of keys) delete process.env[key];
  process.env.DSH_HOME = home;
  mkdirSync(join(home,'agy-link'));
  const path = join(home,'agy-link','runtime-overrides.json');
  if (settings !== undefined) writeFileSync(path,JSON.stringify(settings));
  return path;
}

function agyFixture(config = {enabled:{__jsExpr:"process.env.DSH_AGY_ENABLED ?? 'true'"}},
    effectiveConfig = {enabled:'true',mcpBridge:true}) {
  const f = fixture();
  f.b.model.current = () => ({provider:'antigravity'});
  const row = {disabled:false, options:{name:'dsh-agy-link',config}, fiber:{state:2,effectiveConfig}};
  const rows = [row];
  f.ctx.loader = {entries:() => rows.values()};
  return {...f,row,rows};
}

async function assertRejected(f, kind, code) {
  const [received,calls,tasks] = [f.b.received.length,f.ctx.callTelemetry.size(),f.pending().length];
  const result = await f.send(f.a,f.b,kind);
  assert.equal(result.success,false);
  assert.equal(result.error.code,code);
  assert.equal(f.b.received.length,received);
  assert.equal(f.ctx.callTelemetry.size(),calls);
  assert.equal(f.pending().length,tasks);
}

for (const route of ['native','lazy','ptc']) test(`round trip through ${route}`, async t => {
  if (route === 'lazy') isolateBridge(t);
  const {a,b,program,prompt,pending,send,ctx,row,rows} = route === 'lazy' ? agyFixture() : fixture();
  if (route === 'ptc') b.roots = [program];
  if (route === 'lazy') rows.push({...row,disabled:true});
  const step = {agent:b, declarations:ctx.tools.getAll(b), declares(t) { return this.declarations.includes(t); }};
  for (const kind of ['task_soft','task_hard']) {
    const result = await send(a,b,kind);
    assert.equal(result.success,true,result.error?.code);
  }
  assert.deepEqual(pending().map(t=>t.callType),['task_soft','task_hard']);
  assert.match(prompt('task:remind',step),/task_report/);
  assert.match(prompt('dsh-session-teamwork:usage',step),/session_call/);
  assert.equal(prompt('task:remind',{...step,agent:a}),'');
  assert.equal((await send(b,a,'task_report')).success,true);
  assert.deepEqual(pending().map(t=>t.callType),['task_hard']);
  assert.equal((await send(b,a,'task_report')).success,true);
  assert.equal(pending().length,0);
});

test('AGY lazy honors the bridge switch and allowlist, not the eager set', async t => {
  isolateBridge(t,{mcpBridge:true,mcpToolAllowlist:'read,grep'});
  const f = agyFixture();
  await assertRejected(f,'task_soft','REPORT_UNSUPPORTED');
  process.env.DSH_AGY_MCP_TOOL_ALLOWLIST = 'session_call';
  process.env.DSH_AGY_MCP_BRIDGE = 'false';
  await assertRejected(f,'task_soft','REPORT_UNSUPPORTED');
});

test('AGY entry config applies below hot settings and environment; CLI cannot use ACP-only MCP', async t => {
  const path = isolateBridge(t,{transport:'cli'});
  const config = {mcpBridge:true,mcpConfigScope:'acp',transport:'cli'};
  const f = agyFixture(config,{transport:'acp'});
  const {a,b,send} = f;
  await assertRejected(f,'task_soft','REPORT_UNSUPPORTED');
  process.env.DSH_AGY_TRANSPORT = 'acp';
  assert.equal((await send(a,b,'task_soft')).success,true);
  delete process.env.DSH_AGY_TRANSPORT;
  writeFileSync(path,'{}');
  assert.equal((await send(a,b,'task_soft')).success,true);
  config.mcpBridge=false;
  await assertRejected(f,'task_soft','REPORT_UNSUPPORTED');
  process.env.DSH_AGY_MCP_BRIDGE='yes';
  assert.equal((await send(a,b,'task_soft')).success,true);
});

for (const [scenario, configure, code = 'REPORT_UNVERIFIED'] of [
  ['no loader', ({ctx}) => { delete ctx.loader; }],
  ['no matching row', ({rows}) => { rows.length = 0; }],
  ['disabled row', ({row}) => { row.disabled = true; }],
  ['unloaded row', ({row}) => { row.fiber.state = 1; }],
  ['duplicate enabled row', ({rows,row}) => { rows.push({...row}); }],
  ['no config evidence', ({row}) => { delete row.options.config; delete row.fiber.effectiveConfig; }],
  ['unresolved expression', ({row}) => {
    row.options.config.enabled = {__jsExpr:"process.env.DSH_AGY_ENABLED ?? 'true'"};
    delete row.fiber.effectiveConfig.enabled;
  }],
  ['invalid runtime JSON', (_,path) => { writeFileSync(path,'{'); }],
  ['invalid runtime shape', (_,path) => { writeFileSync(path,'[]'); }],
  ['closed plugin ignores stale raw config', ({row}) => {
    row.fiber.effectiveConfig.enabled = 'false';
  }, 'REPORT_UNSUPPORTED'],
  ['same-named effective tool', ({b,tool}) => { b.roots = [{...tool}]; }, 'REPORT_UNSUPPORTED'],
  ['same-named registration behind the expected tool', ({ctx,tool}) => {
    ctx.tools.getRegistration = () => ({...tool});
  }, 'REPORT_UNSUPPORTED']
]) test(`AGY rejects ${scenario} without delivery or ledger mutation`, async t => {
  const path = isolateBridge(t,{mcpBridge:true});
  const f = agyFixture({enabled:true,mcpBridge:true});
  configure(f,path);
  for (const kind of ['task_soft','task_hard']) await assertRejected(f,kind,code);
});

test('AGY only accepts primitive flags; rejected objects are never evaluated, coerced or disclosed', async t => {
  isolateBridge(t);
  const f = agyFixture();
  let coerced = false;
  const marker = 'private-configuration-placeholder';
  f.row.fiber.effectiveConfig.enabled = { __jsExpr:marker, toString() { coerced = true; return 'true'; } };
  const result = await f.send(f.a, f.b, 'task_hard');
  assert.equal(result.error.code, 'REPORT_UNVERIFIED');
  assert.equal(result.error.details.reason, 'AGY_ENABLED_UNRESOLVED');
  assert.match(result.message, /AGY_ENABLED_UNRESOLVED/);
  assert.equal(JSON.stringify(result).includes(marker), false);
  assert.equal(coerced, false);
  assert.equal(f.pending().length, 0);
  assert.equal(f.b.received.length, 0);
});

test('AGY empty environment allowlist cannot clear an effective restriction', async t => {
  isolateBridge(t);
  const f = agyFixture();
  f.row.fiber.effectiveConfig.mcpToolAllowlist = 'read';
  process.env.DSH_AGY_MCP_TOOL_ALLOWLIST = '';
  await assertRejected(f, 'task_hard', 'REPORT_UNSUPPORTED');
  delete process.env.DSH_AGY_MCP_TOOL_ALLOWLIST;
  f.row.fiber.effectiveConfig.mcpToolAllowlist = { __jsExpr:'unresolved' };
  await assertRejected(f, 'task_soft', 'REPORT_UNVERIFIED');
});

test('AGY config read failures do not fall back to a permissive static value', async t => {
  isolateBridge(t);
  const f = agyFixture({enabled:true,mcpBridge:true});
  delete f.row.fiber.effectiveConfig;
  assert.equal((await f.send(f.a, f.b, 'task_soft')).success, true);
  Object.defineProperty(f.row.fiber, 'effectiveConfig', {get(){ throw new Error('sensitive detail'); }});
  await assertRejected(f, 'task_soft', 'REPORT_UNVERIFIED');
});

test('AGY allowlist changes block existing reminders and reject new tasks until restored', async t => {
  const path = isolateBridge(t,{mcpToolAllowlist:'session_call'});
  const f = agyFixture();
  const {a,b,send,pending,prompt,stop,tool,ctx} = f;
  const wrapped = {name:'session_call',origin:tool};
  b.roots = [wrapped];
  ctx.tools.getRegistration = () => wrapped;
  const step = {agent:b, declares:entry => entry === wrapped};
  assert.equal((await send(a,b,'task_hard')).success,true);
  assert.match(prompt('task:remind',step),/task_report/);
  writeFileSync(path,JSON.stringify({mcpToolAllowlist:'read,grep'}));
  await assertRejected(f,'task_soft','REPORT_UNSUPPORTED');
  await stop();
  assert.equal(b.received.length,1);
  assert.equal(pending().length,1);
  assert.equal(pending()[0].blockedReason,'REPORT_UNSUPPORTED');
  assert.equal(prompt('task:remind',step),'');
  writeFileSync(path,JSON.stringify({mcpToolAllowlist:'session_call'}));
  assert.equal((await send(b,a,'task_report')).success,true);
  assert.equal(a.received.length,1);
  assert.equal(pending().length,0);
  assert.equal((await send(a,b,'task_soft')).success,true);
});

test('blocked head prevents chasing later tasks for the pair until manual settlement', async () => {
  const {a,b,send,pending,stop,prompt,hooks,tool} = fixture();
  await send(a,b,'task_soft');
  hooks.get('tools/result')({agent:b,definition:tool,name:'session_call',
    arguments:{call_type:'task_report',target_session_id:a.id}}, {isError:true,error:{info:{code:'APPROVAL_REJECTED'}}});
  await send(a,b,'task_hard');
  await stop();
  assert.equal(pending().length,2);
  assert.equal(b.received.length,2);
  assert.doesNotMatch(prompt('task:remind'),/task_report/);
  await send(b,a,'task_report');
  assert.deepEqual(pending().map(t=>t.callType),['task_hard']);
  await stop();
  assert.equal(b.received.length,3);
});

test('a report saved as a fallback is blocked, not settled or chased', async () => {
  const {a,b,send,pending,stop} = fixture();
  await send(a,b,'task_hard');
  a.lastError = Error('offline');
  const result = await send(b,a,'task_report');
  assert.ok(result.fallbackPostId);
  assert.equal(result.deliveryState,'failed');
  await stop();
  assert.equal(pending().length,1);
  assert.equal(pending()[0].blockedReason,'REPORT_TARGET_ERROR');
  assert.equal(b.received.length,1);
});

test('PTC reminders require both step and live bindings', async () => {
  const {a,b,send,prompt,ptc,program,tool} = fixture();
  b.roots = [program];
  assert.equal((await send(a,b,'task_soft')).success,true);
  const step = {agent:b, declares:t => t === program};
  ptc.bindings = (_agent,pinned) => pinned ? [] : [tool];
  assert.equal(prompt('task:remind',step),'');
  ptc.bindings = (_agent,pinned) => pinned ? [tool] : [];
  assert.equal(prompt('task:remind',step),'');
});

test('notice needs no report route', async () => {
  const {a,b,send,pending} = fixture(); b.roots=[];
  assert.equal((await send(a,b,'notice')).success,true);
  assert.equal(b.received.length,1);
  assert.equal(pending().length,0);
});

for (const reason of ['revoke','approval','permission']) test(`do not chase or settle after ${reason}`, async () => {
  const {a,b,send,pending,stop,prompt,hooks,tool} = fixture();
  assert.equal((await send(a,b,'task_hard')).success,true);
  if (reason === 'revoke') b.roots=[];
  if (reason === 'permission') b.session.mode='read-only';
  if (reason === 'approval') hooks.get('tools/result')({agent:b,definition:tool, name:'session_call',
    arguments:{call_type:'task_report',target_session_id:a.id}}, {isError:true,error:{info:{code:'APPROVAL_REJECTED'}}});
  await stop(); await stop();
  assert.equal(b.received.length,1);
  assert.equal(pending().length,1);
  assert.ok(pending()[0].blockedReason);
  assert.doesNotMatch(prompt('task:remind'),/task_report/);
  delete b.roots; b.session.mode='workspace-write';
  assert.equal((await send(b,a,'task_report')).success,true);
  assert.equal(pending().length,0);
});
