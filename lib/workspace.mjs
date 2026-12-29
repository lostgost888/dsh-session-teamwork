/**
 * DSH Workspace Domain Primitives
 *
 * Encapsulates workspace path normalization and equivalence checking
 * across dsh-session-teamwork.
 */

/**
 * 规范化工程工作区路径：统一正斜杠、盘符小写并去除末尾斜杠
 *
 * @param {string | null | undefined} rawPath 原始路径
 * @returns {string} 规范化 POSIX 风格路径
 */
export function normalizeWorkspace(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  let p = rawPath.trim();
  // Preserve the authority delimiter in UNC paths.
  p = p.replace(/\\/g, '/');
  p = p.replace(/^([a-zA-Z]):/, (_, drive) => `${drive.toLowerCase()}:`);
  if (p === '/' || /^[a-z]:\/+$/i.test(p)) return p.replace(/\/+$/, '/');
  p = p.replace(/\/+$/, '');
  return p;
}

/**
 * 判定两个路径是否指向同一个规范化工作区
 *
 * @param {string | null | undefined} wsA
 * @param {string | null | undefined} wsB
 * @returns {boolean}
 */
export function isSameWorkspace(wsA, wsB) {
  const normA = workspaceKey(wsA);
  const normB = workspaceKey(wsB);
  if (!normA || !normB) return false;
  return normA === normB;
}

/** Equality and admission maps use a case-insensitive identity for Windows roots. */
export function workspaceKey(path) {
  const normalized = normalizeWorkspace(path);
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Workspace roots must already be absolute; never resolve caller-relative paths. */
export function isAbsoluteWorkspace(path) {
  if (typeof path !== 'string' || path.includes('\0')) return false;
  const slash = path.replace(/\\/g, '/');
  if (slash.split('/').some(segment => segment === '.' || segment === '..')) return false;
  if (slash.startsWith('//')) return /^\/\/[^/?]+\/[^/]+/.test(slash);
  return /^(?:\/|[a-z]:\/)/i.test(slash);
}

/** Cordis 根仅通过全局符号访问。 */
export function resolveRootContext(ctx) {
  try { return ctx?.[Symbol.for('cordis.root')] ?? null; }
  catch { return null; }
}
