import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.mjs';
import { registerNativeTools } from '../lib/tools-registry.mjs';

function harness() {
  const entries = new Map(), cleanups = [], prompts = new Map();
  const ctx = {
    tools: {
      guard(fn) { this.check = fn; },
      getAll: () => [...entries.values()],
      registrations: { get: name => entries.get(name) },
      register(tool) {
        if (entries.has(tool.name)) throw Error('registration conflict');
        entries.set(tool.name, tool);
        return () => entries.delete(tool.name);
      },
      get: name => entries.get(name)
    },
    effect(start) { cleanups.push(start()); },
    systemPrompt: {
      section(section) { prompts.set(section.name, section); },
      context(entry) { prompts.set(entry.name, entry); }
    }
  };
  return { ctx, entries, prompts, cleanups };
}

test('RC2: disabled config has no effects', () => {
  const { ctx, entries, prompts, cleanups } = harness();
  apply(ctx, { enabled: false });
  assert.deepEqual([entries.size, prompts.size, cleanups.length], [0, 0, 0]);
  assert.equal(ctx.boardStore, undefined);
});

test('RC2: service conflicts and malformed arguments fail before side effects', async () => {
  const { ctx, entries, cleanups } = harness();
  const previous = ctx.boardStore = {};
  assert.throws(() => apply(ctx), /Service conflict: boardStore/);
  assert.equal(ctx.boardStore, previous);
  assert.equal(entries.size, 0);
  delete ctx.boardStore;
  apply(ctx, { storagePath: null });
  const exec = { agent: { id: 'rc2-agent', session: { id: 'rc2-agent', cwd: 'D:/Root/One' } } };
  for (const [tool, args] of [['board_post',{topic:'T',content:'X',ttl:-1}], ['board_post',{topic:'T'}],
    ['board_clear',{topic:'T',mode:'drop'}], ['board_list',{cross_workspace:'true'}], ['session_query',{limit:101}],
    ['session_call',{context_post_ids:['1','2','3','4','5','6']}], ['session_create',{wait_ms:5001}]]) {
    await assert.rejects(async () => entries.get(tool).execute(args, exec), /InvalidParameter/);
  }
  assert.equal(ctx.boardStore.posts.size, 0);
  const post = await entries.get('board_post').execute({topic:'T',content:'test'},exec);
  exec.agent.session.cwd = 'd:\\root\\ONE';
  assert.equal((await entries.get('board_list').execute({id:post.postId},exec)).count,1);
  assert.equal((await entries.get('board_clear').execute({id:post.postId},exec)).clearedCount,1);
  for (const cleanup of cleanups.reverse()) await cleanup();
});

test('RC2: earlier definition survives, partial registration rolls back', () => {
  const { ctx, entries } = harness();
  const existing = Object.freeze({ name: 'session_create', execute() {}, output: {} });
  ctx.tools.register(existing);
  assert.throws(() => apply(ctx), /session_create/);
  assert.deepEqual([...entries.values()], [existing]);
  assert.equal(ctx.boardStore, undefined);
  entries.clear();
  const register = ctx.tools.register;
  ctx.tools.register = t => { if (t.name === 'session_query') throw Error('refused'); return register(t); };
  assert.throws(() => registerNativeTools(ctx), /refused/);
  assert.equal(entries.size, 0);
});

test('RC2: scope-aware prompt, strict report schema and stale handler rejection', async () => {
  const { ctx, entries, prompts, cleanups } = harness();
  apply(ctx);
  const usage = prompts.get('dsh-session-teamwork:usage');
  assert.match(usage.text({ agent: {model:{current:()=>({provider:'fixture'})}}, toolStep: { declares: t => entries.get(t.name) === t } }), /session_call/);
  assert.equal(usage.text({ toolStep: { declares: () => false } }), '');
  const sessionCall = entries.get('session_call');
  assert.equal(sessionCall.parameters.properties.context_post_ids.maxItems, 5);
  assert.ok(sessionCall.output.schema.properties.fallbackPostId);
  assert.throws(() => ctx.tools.register({ name: 'session_call' }), /conflict/);
  assert.equal(entries.get('session_call'), sessionCall);
  for (const dispose of cleanups.reverse()) await dispose();
  await assert.rejects(async () => sessionCall.execute({}, {}), /disposed/);
});
