import { readHostService } from './host-services.mjs';
import { isAbsoluteWorkspace, isSameWorkspace, workspaceKey } from './workspace.mjs';

function denied() {
  throw new Error('[WorkspaceNotRegistered] A unique registered local workspace is required.');
}

// Never downgrade a broken environment registry to the path contract.
export function registryView(ctx) {
  const registry = readHostService(ctx, 'workspaceRegistry');
  const entries = registry?.list?.();
  if (!Array.isArray(entries)) throw new Error('[WorkspaceRegistryUnavailable] Cannot verify workspace membership.');
  const modern = 'environments' in registry || 'resolveBySession' in registry || 'findByMainDirectory' in registry
    || entries.some(ws => ws && 'defaultEnvironmentId' in ws);
  if (modern && (typeof registry.resolveBySession !== 'function' || typeof registry.get !== 'function'
    || typeof registry.environments?.mainDirectory !== 'function')) denied();
  if (!modern && entries.some(ws => !isAbsoluteWorkspace(ws?.path))) denied();
  return { registry, entries, modern };
}

function describe(view, ws) {
  const { registry, entries, modern } = view;
  if (!ws) denied();
  if (!modern) {
    if (entries.filter(row => isSameWorkspace(row.path, ws.path)).length !== 1) denied();
    return { path: ws.path, key: workspaceKey(ws.path), ws };
  }
  const id = ws.id, env = ws.defaultEnvironmentId;
  if (typeof id !== 'string' || !id.trim() || !env || registry.get(id) !== ws
    || entries.filter(row => row.id === id).length !== 1 || !Array.isArray(ws.sessionIds)) denied();
  const path = registry.environments.mainDirectory(env);
  const resources = registry.environments.get?.(env)?.resources;
  if (!isAbsoluteWorkspace(path) || !Array.isArray(resources) || !resources.length
    || resources.some(r => r.kind !== 'dir' || r.hostId != null || !isAbsoluteWorkspace(r.path))
    || !isSameWorkspace(resources[0].path, path)) denied();
  return { id, path, key: `id:${encodeURIComponent(id)}`, ws, env, roots: resources.map(r => r.path) };
}

export function sessionWorkspace(view, sessionId, cwd) {
  if (!sessionId || !isAbsoluteWorkspace(cwd)) denied();
  if (!view.modern) return describe(view, view.entries.find(ws => isSameWorkspace(ws.path, cwd)));
  const owner = view.registry.resolveBySession(sessionId);
  const matches = view.entries.filter(row => row.sessionIds?.includes(sessionId));
  if (!owner || matches.length !== 1 || matches[0] !== owner) denied();
  return describe(view, owner);
}

export function sameBinding(left, right) {
  return left?.key === right?.key && left.ws === right.ws && left.env === right.env
    && isSameWorkspace(left.path, right.path) && JSON.stringify(left.roots) === JSON.stringify(right.roots);
}

export function verifyBinding(ctx, expected) {
  const view = registryView(ctx);
  const current = describe(view, expected.ws);
  if (!view.entries.includes(expected.ws) || !sameBinding(current, expected)) denied();
  if (expected.explicit && view.entries.filter(row => isSameWorkspace(describe(view, row).path, current.path)).length !== 1) denied();
  return current;
}

export async function selectWorkspace(ctx, caller, requested) {
  if (!requested) return verifyBinding(ctx, caller.workspace);
  if (!isAbsoluteWorkspace(requested)) denied();
  const view = registryView(ctx);
  const matches = view.modern ? await view.registry.findByMainDirectory?.(requested)
    : view.entries.filter(ws => isSameWorkspace(ws.path, requested));
  if (!Array.isArray(matches) || matches.length !== 1) denied();
  const selected = { ...describe(view, matches[0]), explicit: true };
  if (!isSameWorkspace(selected.path, requested)) denied();
  verifyBinding(ctx, selected);
  return selected;
}

export function registeredKeys(view) {
  return new Set(view.entries.map(ws => describe(view, ws).key));
}

// Bind once on hydration or when the registry first becomes available.
// Never write a guessed ID or erase a post.
export function bindLegacyPosts(ctx, posts) {
  if (!ctx) return false;
  let view;
  try { view = registryView(ctx); } catch { return null; }
  if (!view.modern) return false;
  let changed = false;
  for (const post of posts) {
    if (Object.hasOwn(post, 'workspaceId')) continue;
    try {
      const path = post.authorWorkspace ?? post.workspace;
      const owner = sessionWorkspace(view, post.authorSessionId, path);
      if (!isSameWorkspace(owner.path, path) || [post.scope, post.workspace].some(value => value && !isSameWorkspace(value, path))
        || view.entries.filter(row => isSameWorkspace(describe(view, row).path, path)).length !== 1) continue;
      post.workspaceId = owner.id;
      changed = true;
    } catch { /* no provable owner: keep the original, invisible to tools */ }
  }
  return changed;
}
