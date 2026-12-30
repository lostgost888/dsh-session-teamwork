import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDshHome } from './board-store.mjs';
import { readHostService } from './host-services.mjs';
import { resolveNativeSessionStatus } from './native-message-transport.mjs';
import { resolveMessages } from './locales/index.mjs';

// The identity of the registration matters. A host may wrap the original
// definition, but a same-named contribution in another scope is not ours.
export function derivesFrom(entry, definition) {
  const seen = new Set();
  while (entry && !seen.has(entry)) {
    if (entry === definition) return true;
    seen.add(entry);
    entry = entry.origin;
  }
  return false;
}

const isConfig = value => value !== null && typeof value === 'object'
  && !Array.isArray(value) && !Object.hasOwn(value, '__jsExpr');

// Never coerce an expression node (or any other object) to a flag.
function flag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  if (/^(false|no|off|0)$/i.test(value.trim())) return false;
  if (/^(true|yes|on|1)$/i.test(value.trim())) return true;
}

// AGY projects admitted native entries (including lazy ones), not raw PTC.
// An entry's options are YAML source, not necessarily what its plugin received.
// Only Cordis evaluates !!js. No code, secrets or tool names enter diagnostics.
function agyRestriction(ctx, names, diagnostic) {
  const reject = (reason, code = 'REPORT_UNVERIFIED') => {
    if (diagnostic) diagnostic.reason = reason;
    return code;
  };
  let raw, effective;
  try {
    const entries = readHostService(ctx, 'loader')?.entries?.();
    if (!entries) return reject('AGY_LOADER_UNAVAILABLE');
    const rows = [...entries].filter(row => row.options?.name === 'dsh-agy-link' && !row.disabled);
    if (rows.length > 1) return reject('AGY_ENTRY_AMBIGUOUS');
    const row = rows[0];
    if (row?.fiber?.state !== 2) return reject('AGY_NOT_ACTIVE');
    effective = row.fiber.effectiveConfig;
    raw = row.options.config;
    if (effective !== undefined ? !isConfig(effective) : !isConfig(raw)) return reject('AGY_CONFIG_UNAVAILABLE');
  } catch {
    return reject('AGY_CONFIG_UNAVAILABLE');
  }
  let overrides;
  try {
    overrides = JSON.parse(readFileSync(join(resolveDshHome(), 'agy-link', 'runtime-overrides.json'), 'utf8'));
    if (!isConfig(overrides)) return reject('AGY_OVERRIDES_INVALID');
  } catch (error) {
    if (error.code !== 'ENOENT') return reject('AGY_OVERRIDES_INVALID');
    overrides = {};
  }
  // Check each layer on every call so revocation takes effect on the next step.
  const setting = (key, variable, fallback) => {
    const env = process.env[variable];
    // Agy Link ignores empty environment overrides for these two fields.
    if (env !== undefined && (env !== '' || (key !== 'mcpToolAllowlist' && key !== 'transport'))) return env;
    if (Object.hasOwn(overrides, key) && overrides[key] != null) return overrides[key];
    if (effective && Object.hasOwn(effective, key)) return effective[key];
    if (isConfig(raw) && Object.hasOwn(raw, key)) return raw[key];
    return fallback;
  };
  try {
    const enabled = flag(setting('enabled','DSH_AGY_ENABLED',true));
    if (enabled === undefined) return reject('AGY_ENABLED_UNRESOLVED');
    if (!enabled) return reject('AGY_DISABLED','REPORT_UNSUPPORTED');
    const bridge = flag(setting('mcpBridge','DSH_AGY_MCP_BRIDGE',false));
    if (bridge === undefined) return reject('AGY_BRIDGE_UNRESOLVED');
    if (!bridge) return reject('AGY_BRIDGE_DISABLED','REPORT_UNSUPPORTED');
    const transport = setting('transport','DSH_AGY_TRANSPORT','acp');
    const scope = setting('mcpConfigScope','DSH_AGY_MCP_CONFIG_SCOPE','global');
    if (transport === 'cli' && scope === 'acp') return reject('AGY_CLI_WITH_ACP_ONLY','REPORT_UNSUPPORTED');
    if (!['acp','cli'].includes(transport) || !['acp','global','workspace','both'].includes(scope)) return reject('AGY_TRANSPORT_UNRESOLVED');
    const allow = setting('mcpToolAllowlist','DSH_AGY_MCP_TOOL_ALLOWLIST','');
    if (typeof allow !== 'string') return reject('AGY_ALLOWLIST_UNRESOLVED');
    const allowed = allow.split(',').map(s => s.trim()).filter(Boolean);
    if (allowed.length && !names.every(name => allowed.includes(name))) return reject('AGY_TOOL_NOT_ALLOWED','REPORT_UNSUPPORTED');
  } catch {
    return reject('AGY_CONFIG_UNAVAILABLE');
  }
  return null;
}

/** Null means structurally reachable. This never runs tools, guards or approvals. */
export function routeFailure(ctx, agent, required, step, diagnostic) {
  try {
    const tools = ctx.tools;
    if (!agent || (step?.agent && step.agent !== agent) || required.some(t => !t)) return 'REPORT_UNVERIFIED';
    const roots = tools.getAll(agent);
    if (!Array.isArray(roots) || typeof tools.get !== 'function') return 'REPORT_UNVERIFIED';
    const active = entry => roots.includes(entry) && (!step || step.declares(entry));
    const provider = agent.model.current()?.provider;
    if (!provider) return 'REPORT_UNVERIFIED';
    const direct = required.every(t => {
      const entry = tools.get(t.name, agent);
      const registered = typeof tools.getRegistration === 'function' ? tools.getRegistration(t.name, agent) : t;
      return derivesFrom(registered, t) && derivesFrom(entry, t) && active(entry);
    });
    if (direct) return provider === 'antigravity' ? agyRestriction(ctx, required.map(t => t.name), diagnostic) : null;
    if (provider === 'antigravity') {
      if (diagnostic) diagnostic.reason = 'AGY_NATIVE_TOOL_UNAVAILABLE';
      return 'REPORT_UNSUPPORTED';
    }

    const program = tools.get('run_code', agent);
    if (!program || !active(program)) return 'REPORT_UNSUPPORTED';
    // The host offers no public query for a PTC root's bindings. Use the scoped
    // root only when present and report the route as unverified otherwise;
    // never guess from SDK text.
    const root = tools.selectBaseRoot?.(agent);
    if (typeof root?.bindings !== 'function' || !derivesFrom(program, root.get('run_code', agent))) {
      if (diagnostic) diagnostic.reason = 'PTC_BINDINGS_UNVERIFIED';
      return 'REPORT_UNVERIFIED';
    }
    const contains = entries => required.every(t => entries.includes(t));
    if (!contains(root.bindings(agent))) return 'REPORT_UNSUPPORTED';
    if (step && (!root.declaredBy(step) || !contains(root.bindings(agent, step)))) return 'REPORT_UNSUPPORTED';
    return null;
  } catch {
    return 'REPORT_UNVERIFIED';
  }
}

/** Check the exact two live peers and both directions, including writable roots. */
export function reportFailure(gateway, agents, sender, recipient, definition, diagnostic) {
  try {
    const source = gateway.assertCaller(agents, sender);
    const target = gateway.assertCaller(agents, recipient);
    if (source.policy.mode === 'read-only' || target.policy.mode === 'read-only') return 'REPORT_FORBIDDEN';
    gateway.assertTargetAccess(source, recipient, target.cwd);
    gateway.assertTargetAccess(target, sender, source.cwd);
    const tools = gateway.ctx.tools;
    if (![sender, recipient].every(agent => typeof agent.followup === 'function' && typeof agent.session.snapshotEvents === 'function')) return 'REPORT_UNVERIFIED';
    const registered = typeof tools.getRegistration === 'function' ? tools.getRegistration('session_call', recipient) : tools.registrations?.get('session_call', recipient);
    return routeFailure(gateway.ctx, recipient, [definition ?? registered], undefined, diagnostic)
      ?? (resolveNativeSessionStatus(sender).status === 'error' ? 'REPORT_TARGET_ERROR' : null);
  } catch (error) {
    return /^\[(PermissionDenied|WorkspaceNotRegistered)\]/.test(error?.message) ? 'REPORT_FORBIDDEN' : 'REPORT_UNVERIFIED';
  }
}

export function taskPreflight(callType, gateway, agents, sender, recipient, options) {
  if (callType !== 'task_soft' && callType !== 'task_hard') return null;
  const details = {};
  const code = reportFailure(gateway, agents, sender, recipient, options.reportTool, details);
  if (!code) return null;
  const message = resolveMessages(gateway.ctx, options.config).reportUnavailable(code, details.reason);
  return { category:'PREFLIGHT', code, message, ...(details.reason && { details }) };
}
