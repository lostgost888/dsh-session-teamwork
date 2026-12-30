// 将早期单元场景的简化名册补全为当前路径型 Host 契约。安全负例使用独立、未补全的替身。
import { createMockAgent } from './mock-agent.mjs';
import { executeSessionCall } from '../../lib/session-call.mjs';
import { executeSessionCreate } from '../../lib/session-create.mjs';
import { executeSessionQuery } from '../../lib/session-directory.mjs';
import { workspaceKey } from '../../lib/workspace.mjs';

const installed = new WeakMap();
const prepared = new WeakSet();
function prepare(agent, cwd = 'c:/workspace/project-alpha') {
  if (!agent || prepared.has(agent)) return agent;
  prepared.add(agent);
  agent.ctx ??= {};
  agent.session ??= {};
  const session = agent.session;
  session.id ??= agent.id;
  session.header ??= { id: agent.id, cwd: session.cwd ?? agent.workspace ?? cwd };
  if (!session.header.id) session.header = { ...session.header, id: agent.id };
  session.events ??= [];
  session.snapshotEvents ??= () => session.events.slice();
  session.append ??= (type, data) => session.events.push({ type, data, seq: session.events.length });
  let current = { provider: 'fixture', model: 'offline', ...agent.options };
  agent.model ??= { current: () => current, select(next) { current = next; } };
  for (const key of ['followup', 'steer']) {
    const send = agent[key];
    if (!send) continue;
    agent[key] = message => {
      const result = send.call(agent, message);
      session.append('agent/inbox/spliced', { inserted: [message] });
      // A real inbox records only the splice here. Consumption is a later
      // user/message when the target takes the message up; tests that expect
      // execution evidence record it with consumePeer(agent, message).
      return result;
    };
  }
  return agent;
}

/** Record that the target agent took its queued message up (its own user/message). */
export function consumePeer(agent, message) {
  agent.session.append('user/message', message);
  return message;
}

export function hostFixture(ctx, caller, reportTool) {
  if (!installed.has(ctx)) {
    const get = ctx.get?.bind(ctx);
    const agents = ctx.agents ?? get?.('agents') ?? ctx.root?.agents ?? {};
    const readAgent = agents.get?.bind(agents);
    const saved = new Map(), roots = new Map();
    const registry = ctx.workspaceRegistry ?? get?.('workspaceRegistry');
    const archive = registry?.archivedSessionIds ?? ctx.archivedSessions?.list() ?? [];
    const register = path => {
      const key = workspaceKey(path);
      if (!key || roots.has(key)) return;
      roots.set(key, { path, sessionIds: [], attachSession(id) { this.sessionIds.push(id); } });
    };
    for (const ws of registry?.list?.() ?? []) register(ws.path);
    function add(agent) {
      if (!agent?.id) return;
      prepare(agent);
      saved.set(agent.id, agent);
      register(agent.session.header.cwd);
    }
    for (const agent of agents.list?.() ?? []) add(agent);
    agents.get = id => readAgent?.(id) ?? saved.get(id);
    const create = agents.create?.bind(agents);
    if (create) agents.create = async options => {
      const handle = await create({ ...options, cwd: options.meta.cwd });
      const agent = prepare(handle.agent ?? handle, options.meta.cwd);
      await options.setup(agent.ctx, agent);
      add(agent);
      return { agent, async dispose() { saved.delete(agent.id); await handle.dispose?.(); } };
    };
    ctx.agents = agents;
    ctx.workspaceRegistry = ctx.registryMissing ? undefined : { list: () => [...roots.values()], archivedSessionIds: archive };
    ctx.get = (key, ...rest) => key === 'workspaceRegistry' ? ctx.workspaceRegistry : key === 'agents' ? agents : get?.(key, ...rest);
    ctx.workingDirectory ??= { get: s => s.header.cwd, host: () => undefined };
    ctx.approval ??= { config: { policy: 'ask' } };
    ctx.sandboxPolicy ??= { resolve: ({ session }) => ({ mode: 'danger-full-access', workspaceRoot: session.header.cwd }) };
    ctx.sessionQuery ??= { listSessions: async () => [], observeSession: async () => { throw Error('no stored sessions'); } };
    ctx.llm ??= { isModelInCatalog: () => true, resolveCallConfig: selection => selection };
    ctx.agentPresets ??= {};
    ctx.agentPresets.resolve ??= id => ({ id: id || 'fixture' });
    ctx.agentPresets.mount ??= (scope, id) => { scope.preset = id; };
    ctx.agentPresets.composedPreset ??= scope => scope?.preset;
    const report = reportTool ?? { name: 'session_call' };
    ctx.tools ??= { get: name => name === report.name ? report : undefined, getAll: () => [report] };
    ctx.tools.registrations ??= { get: name => ctx.tools.get(name) };
    installed.set(ctx, add);
  }
  installed.get(ctx)(caller);
  return ctx;
}

function exercise(run, args) {
  const [first, , exec] = args;
  const ctx = hostFixture(first?.ctx ?? first, (first?.exec ?? exec)?.agent);
  if (ctx._tools && !ctx._tools.has('session_call')) ctx._tools.set('session_call', { name: 'session_call' });
  return run(...args);
}
export const callPeer = (...args) => exercise(executeSessionCall, args);
export const createPeer = (...args) => exercise(executeSessionCreate, args);
export function queryPeers(ctx, args, exec) {
  const input = ctx?.ctx ? ctx : { ctx, args, exec };
  const viewer = input.exec?.agent ?? createMockAgent('viewer');
  hostFixture(input.ctx, viewer);
  return executeSessionQuery({ ...input, exec: { ...input.exec, agent: viewer } });
}
