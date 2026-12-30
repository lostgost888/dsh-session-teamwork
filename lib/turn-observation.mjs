import { DshHostGateway } from './dsh-host-gateway.mjs';
import { PEER_SOURCE, RELAY_SOURCE } from './native-message-transport.mjs';
import { routeFailure } from './report-route.mjs';

const MAX_RECEIPTS = 512;
const TTL = 15 * 60_000;
const allowedPresets = new Set(['standard', 'ptc']);
const securityChanges = new Set(['agent-preset/selected', 'model/selection', 'sandbox/mode', 'approval/policy', 'permission/preset']);
const ended = new Set(['completed', 'error', 'aborted', 'blocked', 'max-tokens']);
const deny = () => { throw new Error('[ObservationDenied] No verified live peer or observation authorization.'); };
const unverified = () => ({ state: 'unverified' });
const core = id => id.replace(/^session-/i, '').toLowerCase();

function stamp(access, preset) {
  const { workspace, policy, cwd, approval } = access;
  return JSON.stringify([workspace.key, workspace.env, workspace.roots, cwd, approval,
    policy.mode, policy.workspaceRoot, policy.additionalWritableRoots, preset]);
}

export function trackable(session) {
  return Number.isSafeInteger(session?.seq) && session.seq >= 0 && typeof session.eventAt === 'function'
    && typeof session.snapshotEvents === 'function';
}

function isPeer(message, id) {
  return message?.role === 'user' && message.id === id && message.source?.delivery === 'peer'
    && (message.source.kind === PEER_SOURCE || message.source.kind === RELAY_SOURCE);
}

// A system-looking string or a kind alone is never enough. Inbox input is
// checked separately and cannot impersonate a pre-step contribution.
function automatic(message) {
  const source = message?.source;
  const blocks = message?.content;
  if (message?.role !== 'user' || !source || !Array.isArray(blocks) || !blocks.length
    || !blocks.every(b => b?.type === 'text' && typeof b.text === 'string'
      && b.text.startsWith('<system-reminder>\n') && b.text.endsWith('\n</system-reminder>'))) return false;
  if (source.kind === 'agent-instructions') {
    return source.form === 'instructions' && source.baseline === true && typeof source.baselineIdentity === 'string'
      && Array.isArray(source.changes);
  }
  if (blocks.length !== 1) return false;
  if (source.kind === 'skill-catalog') return source.form === 'catalog' && Array.isArray(source.entries)
    && blocks[0].text.includes('\n<available_skills>\n');
  if (source.form !== 'snapshot' || !Array.isArray(source.sections)
    || !source.sections.every(section => typeof section?.name === 'string' && typeof section.text === 'string')) return false;
  if (source.kind === 'runtime-context') return true;
  const [clock] = source.sections;
  return source.kind === 'time-context' && source.sections.length === 1 && clock.name === 'time-context'
    && blocks[0].text === `<system-reminder>\n${clock.text}\n</system-reminder>`;
}

// The cursor is private to one wait or receipt. Only offsets and facts survive
// a check. Never read the entire session on each notification or retain text.
function inspect(session, ticket, cursor, owner) {
  if (!trackable(session) || cursor.invalid || session.seq < cursor.seq || session.seq - cursor.seq > 50_000) return unverified();
  const invalid = () => { cursor.invalid = true; return unverified(); };
  while (cursor.seq < session.seq) {
    const seq = cursor.seq;
    const event = session.eventAt(seq);
    if (event?.seq !== seq) return invalid();
    const { type, data } = event;
    if (data == null && ['user/message','assistant/message','turn/start','turn/end','step/start','step/end'].includes(type)) return invalid();
    const turn = cursor.turn;
    if (type === 'turn/start') {
      if (turn || !Number.isSafeInteger(data.turn) || data.turn <= (cursor.last ?? 0)) return invalid();
      cursor.last = data.turn;
      cursor.turn = { turn:data.turn, inputs:0, finishedStep:0 };
      if (!ticket && !cursor.selected && seq >= cursor.from) cursor.selected = cursor.turn;
    } else if (type === 'step/start') {
      if (!turn || turn.turn !== data.turn || turn.step || data.step !== turn.finishedStep + 1) return invalid();
      turn.step = data.step;
      delete turn.answer;
    } else if (type === 'user/message') {
      if (turn && !automatic(data)) turn.inputs++;
      if (ticket && data.id === ticket.messageId) {
        if (cursor.selected || seq < ticket.from || !turn?.step || !isPeer(data, ticket.messageId)) return invalid();
        if (ticket.steerTurn != null && ticket.steerTurn !== turn.turn) return invalid();
        cursor.selected = turn;
      }
    } else if (type === 'assistant/message') {
      if (!turn?.step || turn.step !== data.step || turn.turn !== data.turn || turn.answer != null) return invalid();
      turn.answer = seq;
    } else if (type === 'step/end') {
      if (!turn?.step || turn.step !== data.step || data.turn !== turn.turn) return invalid();
      turn.finishedStep = turn.step;
      delete turn.step;
    } else if (type === 'turn/end') {
      if (!turn || turn.step || turn.turn !== data.turn || !ended.has(data.reason?.kind)) return invalid();
      turn.endReason = data.reason.kind;
      delete cursor.turn;
    }
    cursor.seq++;
  }
  const selected = cursor.selected;
  if (owner && (hasForeignInput(session, owner) || (selected && selected.inputs !== 1))) return { state:'ambiguous' };
  const counts = cursor.last ? { turns:cursor.last } : {};
  if (!selected) return { state:'pending', ...counts };
  const result = { state: selected.endReason ? 'ended' : 'running', turn:selected.turn, ...counts };
  if (selected.endReason) result.endReason = selected.endReason;
  if (!owner || result.state !== 'ended') return result;
  if (result.endReason !== 'completed') return { ...result, state:'failed' };
  const entry = selected.answer == null ? undefined : session.eventAt(selected.answer);
  if (entry && (entry.type !== 'assistant/message' || entry.data.turn !== selected.turn || entry.data.step !== selected.finishedStep)) return invalid();
  if (!entry || entry.data.interrupted) return { ...result, state:'empty' };
  if (!session.surface?.nodes?.includes(entry.seq) || typeof session.deriveEventMessage !== 'function') return unverified();
  const message = session.deriveEventMessage(entry);
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return { ...result, state:'empty' };
  if (message.content.some(block => block?.type === 'tool-call')) return { ...result, state:'empty' };
  const text = message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('');
  return text.trim() ? { ...result, text } : { ...result, state:'empty' };
}

function hasForeignInput(session, owner) {
  if (owner.mixed || session.seq < owner.seq || session.seq - owner.seq > 50_000) return true;
  while (owner.seq < session.seq) {
    const seq = owner.seq;
    const event = session.eventAt(seq);
    if (event?.seq !== seq || (seq >= owner.since && securityChanges.has(event.type))) return owner.mixed = true;
    const {type, data} = event;
    if (type === 'agent/inbox/spliced' || type === 'user/message') {
      const messages = type === 'user/message' ? [data] : data?.inserted;
      if (!Array.isArray(messages)) return owner.mixed = true;
      for (const m of messages) {
        if (type === 'user/message' && automatic(m)) continue;
        if (!owner.sent.has(m?.id) || !isPeer(m, m.id)) return owner.mixed = true;
      }
    }
    owner.seq++;
  }
  return false;
}

function lastBoundary(session, before = session?.seq) {
  if (!trackable(session)) return undefined;
  for (let index = before - 1; index >= Math.max(0, before - 8192); index--) {
    const event = session.eventAt(index);
    if (event?.seq !== index) return undefined;
    if (event.type === 'turn/start' || event.type === 'turn/end') return event;
  }
}

export function currentTurn(agent) {
  if (agent?.status !== 'running' || agent.phase?.kind !== 'running' || agent.phase.abort?.signal?.aborted !== false) return undefined;
  const event = lastBoundary(agent.session);
  if (event?.type !== 'turn/start') return undefined;
  return event?.data?.turn === agent.phase.turn ? agent.phase.turn : undefined;
}

export function turnSummary(session, agents) {
  if (typeof agents?.turnBoundaryOf === 'function') {
    try {
      const { lastTurn, openTurnStartSeq } = agents.turnBoundaryOf(session);
      if (Number.isSafeInteger(lastTurn)) return { turns:lastTurn, ...(openTurnStartSeq != null && { turn:lastTurn }) };
    } catch { /* projection unavailable: read the last boundary below */ }
  }
  const event = lastBoundary(session);
  const turns = event?.data?.turn;
  if (!Number.isSafeInteger(turns) || turns <= 0) return session.seq === 0 ? { turns:0 } : {};
  return { turns, ...(event.type === 'turn/start' && { turn:turns }) };
}

// One lifetime per plugin activation. Receipts are locators, never bearer
// permissions. Only weak instance references and bounded metadata survive a call.
export class TurnObservation {
  constructor(ctx) {
    this.ctx = ctx;
    this.gateway = new DshHostGateway(ctx);
    this.created = new WeakMap();
    this.receipts = new Map();
    this.waits = new Map();
  }

  scope(agent) {
    const access = this.gateway.assertCaller(this.ctx.agents, agent);
    const preset = this.gateway.resolveService('agentPresets')?.composedPreset?.(agent.ctx);
    if (!allowedPresets.has(preset) || agent.blank || agent.session.header?.id !== agent.id) deny();
    return { access, stamp: stamp(access, preset) };
  }

  pair(caller, target) {
    if (!caller || !target || caller === target) deny();
    const archived = this.gateway.resolveService('workspaceRegistry')?.archivedSessionIds;
    if (!Array.isArray(archived) && !(archived instanceof Set)) deny();
    const a = this.scope(caller), b = this.scope(target);
    if (a.access.workspace.key !== b.access.workspace.key) deny();
    this.gateway.assertTargetAccess(a.access, target, b.access.cwd);
    return JSON.stringify([a.stamp, b.stamp]);
  }

  own(caller, target) {
    try {
      if (trackable(target.session)) this.created.set(target, { caller: new WeakRef(caller), since:target.session.seq, seq:0,
        session:new WeakRef(target.session), source:new WeakRef(caller.session),
        stamp:this.pair(caller, target), sent:new Set() });
    } catch { /* successful creation need not grant any observation */ }
  }

  receipt(caller, target, messageId, from, steerTurn) {
    try {
      if (!trackable(target.session) || !Number.isSafeInteger(from) || from >= target.session.seq) return;
      const pair = this.pair(caller, target);
      const owner = this.created.get(target);
      if (owner?.caller.deref() === caller && owner.stamp === pair && owner.sent.size < MAX_RECEIPTS) owner.sent.add(messageId);
      const now = Date.now();
      for (const [id, item] of this.receipts) if (item.until <= now) this.receipts.delete(id);
      if (this.receipts.size >= MAX_RECEIPTS) this.receipts.delete(this.receipts.keys().next().value);
      const previous = lastBoundary(target.session, from);
      const cursor = { seq:previous?.type === 'turn/start' ? previous.seq : from };
      this.receipts.set(messageId, { caller:new WeakRef(caller), target:new WeakRef(target), pair,
        session:new WeakRef(target.session), source:new WeakRef(caller.session),
        until:now + TTL, messageId, from, steerTurn, cursor });
      return messageId;
    } catch { return undefined; }
  }

  authorize(args, exec, tool, read) {
    const caller = exec.agent;
    const id = core(args.target_session_id.trim());
    const peers = this.ctx.agents.list().filter(agent => core(agent.id) === id);
    if (!id || peers.length !== 1) deny();
    const target = peers[0];
    let pair;
    try { pair = this.pair(caller, target); } catch { deny(); }
    if (routeFailure(this.ctx, caller, [tool])) deny();
    const ticket = this.receipts.get(args.delivery_id);
    if (args.delivery_id !== undefined && (!ticket || ticket.until <= Date.now() || ticket.caller.deref() !== caller
        || ticket.target.deref() !== target || ticket.pair !== pair
        || ticket.session.deref() !== target.session || ticket.source.deref() !== caller.session)) deny();
    const owner = this.created.get(target);
    if (read && (!ticket || owner?.caller.deref() !== caller || owner.stamp !== pair || !owner.sent.has(ticket.messageId)
      || owner.session.deref() !== target.session || owner.source.deref() !== caller.session || routeFailure(this.ctx, target, [tool]))) deny();
    return { caller, target, pair, ticket, owner };
  }

  read(args, exec, tool) {
    const { target, ticket, owner } = this.authorize(args, exec, tool, true);
    if (ticket.cancelled) return {state:'cancelled'};
    const result = inspect(target.session, ticket, ticket.cursor, owner);
    if (result.text !== undefined) {
      const limit = args.max_chars ?? 4000;
      let text = '', n = 0;
      for (const char of result.text) { if (n++ === limit) break; text += char; }
      result.truncated = n > limit;
      result.text = text;
    }
    this.authorize(args, exec, tool, true);
    return { ...result, running:target.status === 'running' };
  }

  wait(args, exec, tool) {
    if (args.delivery_id && args.until) throw new Error('[InvalidParameter] delivery_id and until are mutually exclusive.');
    const { caller, target, pair, ticket } = this.authorize(args, exec, tool, false);
    if (this.waits.has(caller) || this.waits.size >= 128) deny();
    for (let next = target; next; next = this.waits.get(next)?.target) if (next === caller) deny();
    const session = target.session;
    const last = ticket ? undefined : lastBoundary(session);
    const current = last?.type === 'turn/start' ? last : undefined;
    const future = args.until === 'next';
    const boundary = future ? session.seq : current?.seq;
    const cursor = ticket?.cursor ?? { seq:future && current ? current.seq : boundary ?? session.seq, from:boundary };
    const timeout = Math.max(0, Math.min(args.timeout_ms ?? 30000, 120000, exec.remainingMs ?? Infinity));
    return new Promise((resolve, reject) => {
      let timer, done = false;
      const finish = (value, error) => {
        if (done) return;
        done = true;
        this.waits.delete(caller);
        clearTimeout(timer);
        exec.signal?.removeEventListener('abort', cancel);
        if (error) reject(error); else resolve(value);
      };
      const cancel = () => finish({state:'cancelled'});
      const check = (expired = false) => {
        if (done) return;
        try {
          const fresh = this.authorize(args, exec, tool, false);
          if (fresh.target !== target || fresh.pair !== pair || target.session !== session || fresh.ticket !== ticket) deny();
          if (ticket?.cancelled) return cancel();
          const running = target.status === 'running';
          if (!trackable(session)) return finish(unverified());
          if (!ticket && !future && boundary == null) return finish({state:running ? 'unverified' : 'idle', running});
          const result = inspect(session, ticket, cursor);
          if (result.state === 'ended' || result.state === 'unverified' || expired) {
            finish({ ...result, ...(expired && timeout > 0 && ['running','pending'].includes(result.state) && {state:'timeout'}), running });
          }
        } catch (error) { finish(undefined, error); }
      };
      // The activation's session/event handler is already subscribed. Register
      // this wait before taking its first snapshot to cover a synchronous end.
      this.waits.set(caller, {target, check, cancel});
      exec.signal?.addEventListener('abort', cancel, {once:true});
      if (exec.signal?.aborted) return cancel();
      timer = setTimeout(() => check(true), timeout);
      check(timeout === 0);
    });
  }

  notify(session, event) {
    if (!this.waits.size || !event || !['turn/end','environment/change'].includes(event.type) && !securityChanges.has(event.type)) return;
    for (const [caller, wait] of this.waits) {
      if (wait.target.session === session || caller.session === session) queueMicrotask(() => wait.check());
    }
  }

  discard(target, id) {
    const ticket = this.receipts.get(id);
    if (ticket && ticket.target.deref() === target) {
      ticket.cancelled = true;
      this.waits.get(ticket.caller.deref())?.check();
    }
  }

  forget(id) {
    for (const [caller, wait] of this.waits) if (caller.id === id || wait.target.id === id) wait.cancel();
    for (const [key, item] of this.receipts) {
      const caller = item.caller.deref(), target = item.target.deref();
      if (!caller || !target || caller.id === id || target.id === id) this.receipts.delete(key);
    }
    const agent = this.ctx.agents?.get?.(id);
    if (agent) this.created.delete(agent);
  }

  close() {
    for (const wait of this.waits.values()) wait.cancel();
    this.receipts.clear();
    this.created = new WeakMap();
  }
}
