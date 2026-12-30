import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.mjs';
import { CallTelemetryRingBuffer } from '../lib/call-telemetry.mjs';
import { dispatchAndVerifyNativeMessage, inspectMessageExecution } from '../lib/native-message-transport.mjs';
import { classifySession } from '../lib/session-eligibility.mjs';
import { DshHostGateway } from '../lib/dsh-host-gateway.mjs';
import { callPeer, hostFixture, queryPeers } from './helpers/host-contract.mjs';
import { createMockAgent } from './helpers/mock-agent.mjs';

const peer = id => ({ id, role: 'user', content: [], source: { delivery: 'peer' } });
const splice = (inserted, extra = {}) => ({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted, ...extra } });
const claim = (start = 0) => splice([], { start, removedCount: 1 });
const consume = id => ({ type: 'user/message', data: peer(id) });
const end = (kind, error) => ({ type: 'turn/end', data: { turn: 1, reason: { kind, ...(error && { error }) } } });

function harness() {
  const hooks = new Map(), live = new Map();
  const ctx = {
    agents: { get: id => live.get(id), list: () => [...live.values()] },
    tools: { register() {}, guard() {}, get() {}, getAll: () => [] },
    on(name, fn) { hooks.set(name, fn); }
  };
  apply(ctx, { storagePath: null });
  const make = id => {
    const events = [];
    const session = { id, eventAt: i => events[i], append(type, data) {
      const event = { type, data, seq: events.length };
      events.push(event);
      hooks.get('session/event')(session, event);
    } };
    const agent = { id, session };
    live.set(id, agent);
    return agent;
  };
  const ledger = ctx.callTelemetry;
  const task = (id = 'm') => ledger.record({ callerSessionId: 'a', targetSessionId: 'b', callType: 'task_hard', pendingMessageId: id });
  const take = (agent, id = 'm') => hooks.get('agent/inbox/claimed')({ agent, message: peer(id), turn: 1 });
  return { ledger, make, task, take, hooks };
}

for (const [kind, reason] of [['blocked', 'DELIVERY_REJECTED'], ['aborted', 'DELIVERY_CANCELLED'], ['error', 'DELIVERY_CANCELLED'], ['completed', 'DELIVERY_CANCELLED']]) {
  test(`SW-01: a claim dropped by a ${kind} turn ends its delivery`, () => {
    const h = harness(), b = h.make('b'), record = h.task();
    h.take(b);
    b.session.append('turn/end', end(kind).data);
    assert.equal(h.ledger.getPendingTasksForSession('b').length, 0);
    assert.equal(record.blockedReason, reason);
  });
}

test('SW-01: queued, returned, interrupted, consumed and foreign claims are not ended', () => {
  const queued = harness(), q = queued.make('b');
  queued.task();
  q.session.append('turn/end', end('blocked').data);
  assert.equal(queued.ledger.getPendingTasksForSession('b')[0].pendingMessageId, 'm');

  const returned = harness(), r = returned.make('b');
  returned.task(); returned.take(r);
  r.session.append('agent/inbox/spliced', splice([peer('m')]).data);
  r.session.append('turn/end', end('error').data);
  assert.equal(returned.ledger.getPendingTasksForSession('b')[0].pendingMessageId, 'm');
  returned.take(r);
  r.session.append('turn/end', end('blocked').data);
  assert.equal(returned.ledger.getPendingTasksForSession('b').length, 0);

  const interrupted = harness(), i = interrupted.make('b');
  interrupted.task(); interrupted.take(i);
  i.session.append('turn/end', end('interrupted').data);
  assert.equal(interrupted.ledger.getPendingTasksForSession('b').length, 1);

  const used = harness(), u = used.make('b');
  used.task(); used.take(u);
  u.session.append('user/message', peer('m'));
  u.session.append('turn/end', end('error').data);
  assert.equal(used.ledger.getRemindableTasks('b').length, 1);

  const replaced = harness(), old = replaced.make('b');
  replaced.task(); replaced.take(old); replaced.make('b');
  old.session.append('turn/end', end('blocked').data);
  assert.equal(replaced.ledger.getPendingTasksForSession('b').length, 1);
});

test('SW-02: a report settles its task only when the caller consumes it', () => {
  const ledger = new CallTelemetryRingBuffer();
  const first = ledger.record({ callerSessionId: 'A', targetSessionId: 'B', callType: 'task_soft' });
  const second = ledger.record({ callerSessionId: 'A', targetSessionId: 'B', callType: 'task_hard' });
  const report = id => ledger.record({ callerSessionId: 'B', targetSessionId: 'A', callType: 'task_report', pendingMessageId: id });
  assert.equal(report('r1').reportSettlement, 'submitted');
  assert.equal(report('r2').reportSettlement, 'submitted');
  assert.equal(report('r3').reportSettlement, 'unmatched');
  assert.equal(ledger.getPendingTasksForSession('B').length, 2);
  assert.equal(ledger.getRemindableTasks('B').length, 0, 'a submitted report is not chased');

  ledger.discard('a', 'r1');
  assert.equal(first.status, 'active');
  assert.deepEqual(ledger.getRemindableTasks('B').map(t => t.callId), [first.id], 'a withdrawn report restores its own task');
  ledger.consume('a', 'r2'); ledger.consume('a', 'r2');
  assert.equal(second.status, 'settled');
  assert.equal(first.status, 'active');
  report('r4'); ledger.consume('a', 'r1');
  assert.equal(first.status, 'active', 'the withdrawn message can no longer settle it');
  ledger.consume('a', 'r4');
  assert.equal(first.status, 'settled');
  assert.equal(ledger.getPendingTasksForSession('B').length, 0);
});

test('SW-03: only this message and the turn that took it are evidence', () => {
  const failure = { message: 'boom', code: 'X' };
  const state = (...events) => inspectMessageExecution(events, 'm');
  assert.deepEqual(state(splice([peer('m')]), { type: 'step/start' }, end('error', failure)), { consumed: false });
  assert.deepEqual(state(splice([peer('m')]), claim(), consume('m')), { consumed: true });
  assert.equal(state(splice([peer('m')]), claim(), consume('m'), end('completed')).endReason, 'completed');
  assert.equal(state(splice([peer('m')]), claim(), splice([peer('m')]), end('error', failure)).returned, true);
  // The host settles the claim at step/start; a request that fails to prepare never records the message.
  assert.deepEqual(state(splice([peer('m')]), claim(), { type: 'step/start' }, end('error', failure)),
    { consumed: false, dropped: true, endReason: 'error', error: failure });
  assert.equal(state(splice([peer('m')]), claim(), end('blocked')).dropped, true);
  // Another message queued ahead is claimed first.
  assert.deepEqual(state(splice([peer('m')], { start: 1 }), claim(), end('error', failure)), { consumed: false });
  assert.equal(state(splice([peer('m')], { start: 1 }), claim(), claim(), end('error', failure)).dropped, true);
});

test('SW-03: a returned message taken up later is running, and a replacement is not a return', () => {
  const failure = { message: 'boom' };
  const failed = [splice([peer('m')]), claim(), splice([peer('m')]), end('error', failure)];
  assert.deepEqual(inspectMessageExecution([...failed, claim(), consume('m')], 'm'), { consumed: true });
  assert.equal(inspectMessageExecution([...failed, end('error', { message: 'unrelated' })], 'm').error, failure);
  const replaced = splice([peer('m')], { removedCount: 1, outcome: 'canceled' });
  assert.deepEqual(inspectMessageExecution([splice([peer('m')]), replaced, end('error', failure)], 'm'), { consumed: false });
  assert.equal(inspectMessageExecution([splice([peer('m')]), splice([], { removedCount: 1, outcome: 'canceled' })], 'm').dropped, true);
});

test('SW-01: replacing a queued message in place keeps its delivery', () => {
  const h = harness(), b = h.make('b');
  h.task();
  b.inbox = { nextTurn: [peer('m')], nextStep: [] };
  h.hooks.get('agent/inbox/discarded')({ agent: b, message: peer('m') });
  assert.equal(h.ledger.getPendingTasksForSession('b').length, 1);
  b.inbox.nextTurn = [];
  h.hooks.get('agent/inbox/discarded')({ agent: b, message: peer('m') });
  assert.equal(h.ledger.getPendingTasksForSession('b').length, 0);
});

test('SW-02: a report withdrawn after a cleared block is chased again', () => {
  const ledger = new CallTelemetryRingBuffer();
  const task = ledger.record({ callerSessionId: 'a', targetSessionId: 'b', callType: 'task_hard' });
  ledger.blockReports('b', 'a', 'REPORT_TARGET_ERROR');
  assert.equal(ledger.getRemindableTasks('b').length, 0);
  ledger.record({ callerSessionId: 'b', targetSessionId: 'a', callType: 'task_report', pendingMessageId: 'r' });
  assert.equal(task.blockedReason, undefined);
  ledger.discard('a', 'r');
  assert.equal(ledger.getRemindableTasks('b').length, 1);
});

test('a message withdrawn while it is being sent leaves no obligation or settlement', async () => {
  const caller = createMockAgent('caller'), target = createMockAgent('target');
  const agents = new Map([caller, target].map(a => [a.id, a]));
  const telemetry = new CallTelemetryRingBuffer();
  const ctx = { agents: { get: id => agents.get(id), list: () => [...agents.values()] }, callTelemetry: telemetry };
  hostFixture(ctx, caller);
  for (const agent of [caller, target]) {
    agent.followup = m => { agent.session.append('agent/inbox/spliced', splice([m]).data);
      agent.session.append('agent/inbox/spliced', splice([], { removedCount: 1, outcome: 'canceled' }).data); };
  }
  const call = (from, to, call_type) => callPeer({ ctx, args: { target_session_id: to.id, message: 'x', call_type, wait_ms: 0 }, exec: { agent: from } });
  const task = await call(caller, target, 'task_hard');
  assert.deepEqual([task.success, task.error.code], [false, 'DELIVERY_CANCELLED']);
  assert.equal(telemetry.getPendingTasksForSession(target.id).length, 0);
  telemetry.record({ callerSessionId: caller.id, targetSessionId: target.id, callType: 'task_hard' });
  assert.equal((await call(target, caller, 'task_report')).success, false);
  assert.equal(telemetry.getRemindableTasks(target.id).length, 1);
});

for (const [kind, code, wait_ms] of [
  ['blocked','DELIVERY_REJECTED',300], ['aborted','DELIVERY_CANCELLED',300], ['error','START_FAILED',300], ['error','START_FAILED',0]
]) {
  test(`R2-03: session_call distinguishes ${kind} with wait_ms=${wait_ms}`, async () => {
    const caller = createMockAgent('caller'), target = createMockAgent('target');
    const agents = new Map([caller, target].map(agent => [agent.id, agent]));
    const telemetry = new CallTelemetryRingBuffer();
    const ctx = { agents: { get: id => agents.get(id), list: () => [...agents.values()] }, callTelemetry: telemetry };
    hostFixture(ctx, caller);
    target.followup = message => {
      target.session.append('agent/inbox/spliced', splice([message]).data);
      const finish = () => {
        target.session.append('agent/inbox/spliced', claim().data);
        if (kind === 'error') target.session.append('agent/inbox/spliced', splice([message]).data);
        target.session.append('turn/end', end(kind, {message:'startup failed', code:'START_FAILED'}).data);
      };
      if (wait_ms) setImmediate(finish);
      else finish();
    };
    const result = await callPeer({ctx, args:{target_session_id:target.id, message:'test', call_type:'task_hard', wait_ms}, exec:{agent:caller}});
    assert.equal(result.success,false);
    assert.equal(result.error.code,code);
    if (kind === 'error') {
      assert.deepEqual([result.targetStatus,result.deliveryState,result.executionState],['error','delivered','crashed']);
      assert.equal(result.error.messageQueued,true);
      assert.equal(telemetry.getPendingTasksForSession(target.id).length,1);
    } else {
      assert.deepEqual([result.targetStatus,result.deliveryState,result.executionState],['idle','failed','unverified']);
      assert.doesNotMatch(result.message,/崩溃|crash/i);
      assert.match(result.message,/重发|resend/i);
      assert.equal(telemetry.getPendingTasksForSession(target.id).length,0);
      assert.equal(telemetry.query()[0].blockedReason,code);
    }
  });
}

test('SW-03: unrelated steps on a running target leave the message pending', async () => {
  const events = [];
  const target = { id: 'b', status: 'running', phase: { kind: 'running', turn: 1, step: 1 }, session: { events },
    steer(message) { events.push({ type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [message] } }, { type: 'step/start', data: { step: 2 } }); } };
  const send = waitMs => dispatchAndVerifyNativeMessage(target, peer('m' + waitMs), { requireReceipt: true, waitMs, pollIntervalMs: 5 });
  assert.equal((await send(30)).executionState, 'pending');
  assert.equal((await send(0)).executionState, 'unverified');
});

test('SW-04: listing, sending and receiving share one eligibility rule', () => {
  assert.equal(classifySession({}).dispatchable, true);
  assert.equal(classifySession({ parentSession: 'historical-fork' }).dispatchable, true);
  for (const [header, reason] of [[{ origin: 'rewind', parentSession: 'x' }, 'REWIND_SESSION'], [{ origin: 'side' }, 'SIDE_SESSION'],
    [{ origin: 'subagent' }, 'SUBAGENT_SESSION'], [{ origin: 'future' }, 'UNKNOWN_ORIGIN']]) {
    assert.deepEqual([classifySession(header).dispatchable, classifySession(header).reason], [false, reason]);
  }
  const viewer = createMockAgent('viewer'), rewind = createMockAgent('rewind-child', { origin: 'rewind' });
  const agents = new Map([viewer, rewind].map(a => [a.id, a]));
  const ctx = { agents: { get: id => agents.get(id), list: () => [...agents.values()] } };
  const rows = queryPeers(ctx, {}, { agent: viewer }).sessions;
  assert.equal(rows.find(s => s.sessionId === viewer.id).dispatchable, undefined);
  assert.deepEqual(rows.filter(s => s.sessionId === rewind.id).map(s => [s.dispatchable, s.notDispatchableReason]), [[false, 'REWIND_SESSION']]);
  assert.throws(() => new DshHostGateway(ctx).assertCaller(ctx.agents, rewind), /PermissionDenied.*REWIND_SESSION/);
});
