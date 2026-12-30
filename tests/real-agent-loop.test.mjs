import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply } from '../index.mjs';
import { buildNativeUserMessage, dispatchAndVerifyNativeMessage } from '../lib/native-message-transport.mjs';

// The plugin's listeners on the installed Host's real AgentLoop, inbox and
// Session events. Only the model catalog is absent, so no request leaves.
const root = process.env.DSH_HOST_ROOT;
const skip = !root && process.env.DSH_REQUIRE_REAL_HOST !== '1' && 'Requires DSH_HOST_ROOT';

async function boot(t) {
  const require = createRequire(join(root, 'node_modules/@deepseek-ai/dsh/package.json'));
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
  const { Context } = await load('cordis');
  const ctx = new Context();
  const dir = mkdtempSync(join(tmpdir(), 'teamwork-loop-'));
  t.after(async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }); });
  for (const name of ['dsh-session-persistence-jsonl', 'dsh-session-data-persisted', 'dsh-session-store', 'dsh-session-projection', 'dsh-llm', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-agent', 'dsh-agent-loop']) {
    const mod = await load(name);
    await ctx.plugin(mod.default ?? mod, name === 'dsh-session-persistence-jsonl' ? { root: dir } : {});
  }
  let api;
  const plugin = ctx.plugin({ name: 'teamwork-under-test', inject: ['agents', 'tools', 'systemPrompt'],
    apply(scope) { apply(scope, { storagePath: null }); api = scope; } });
  await plugin;
  const make = async id => (await ctx.agents.create({ sessionId: id, agentOptions: { provider: 'fixture', model: 'offline' }, meta: { cwd: process.cwd() } })).agent;
  return { ctx, ledger: api.get('callTelemetry'), a: await make('session-a'), b: await make('session-b') };
}
const message = (from, callType) => buildNativeUserMessage({ rawMessage: 'fixture', callerSessionId: from, callType });
const send = (h, from, to, callType) => {
  const m = message(from.id, callType);
  h.ledger.record({ callerSessionId: from.id, targetSessionId: to.id, callType, pendingMessageId: m.id });
  return m;
};

test('real AgentLoop: a rejected claim ends the task and frees the queue head', { skip }, async t => {
  const h = await boot(t);
  h.ctx.on('agent/pre-step', () => ({ kind: 'reject' }), { prepend: true });
  h.b.followup(send(h, h.a, h.b, 'task_hard'));
  await h.b.whenIdle();
  const events = h.b.session.snapshotEvents();
  assert.equal(events.findLast(e => e.type === 'turn/end').data.reason.kind, 'blocked');
  assert.equal(h.ledger.getPendingTasksForSession(h.b.id).length, 0);
  assert.equal(h.ledger.query()[0].blockedReason, 'DELIVERY_REJECTED');
});

test('real AgentLoop: a rejected report restores the obligation', { skip }, async t => {
  const h = await boot(t);
  h.ctx.on('agent/pre-step', () => ({ kind: 'reject' }), { prepend: true });
  h.ledger.record({ callerSessionId: h.a.id, targetSessionId: h.b.id, callType: 'task_hard' });
  const report = send(h, h.b, h.a, 'task_report');
  assert.equal(h.ledger.getRemindableTasks(h.b.id).length, 0);
  h.a.followup(report);
  await h.a.whenIdle();
  assert.equal(h.ledger.getRemindableTasks(h.b.id).length, 1);
});

test('real AgentLoop: a failure before step/start keeps the message queued', { skip }, async t => {
  const h = await boot(t);
  h.ctx.on('agent/pre-step', () => { throw new Error('assembly failed'); }, { prepend: true });
  const m = send(h, h.a, h.b, 'task_hard');
  const result = await dispatchAndVerifyNativeMessage(h.b, m, { requireReceipt: true, waitMs: 1000 });
  await h.b.whenIdle();
  assert.equal(result.executionState, 'crashed');
  assert.equal(result.executionError.messageQueued, true);
  assert.equal(h.ledger.getPendingTasksForSession(h.b.id)[0].pendingMessageId, m.id);
});

test('real AgentLoop: a request that cannot be prepared is reported, not left pending', { skip }, async t => {
  const h = await boot(t);
  const m = send(h, h.a, h.b, 'task_hard');
  const result = await dispatchAndVerifyNativeMessage(h.b, m, { requireReceipt: true, waitMs: 1000 });
  await h.b.whenIdle();
  const types = h.b.session.snapshotEvents().map(e => e.type);
  assert.equal(result.executionState, 'crashed', types.join(' '));
  const consumed = h.b.session.snapshotEvents().some(e => e.type === 'user/message' && e.data.id === m.id);
  assert.equal(h.ledger.getPendingTasksForSession(h.b.id).length, consumed ? 1 : 0);
});
