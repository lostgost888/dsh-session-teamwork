/**
 * DSH Session Directory Module
 *
 * Consolidated session discovery, identity resolution, lifecycle filtering,
 * and target matching across dsh-session-teamwork.
 */

import { isAbsoluteWorkspace, isSameWorkspace, normalizeWorkspace } from './workspace.mjs';
import { registryView, sessionWorkspace } from './workspace-identity.mjs';
import { turnSummary } from './turn-observation.mjs';
import { classifySession } from './session-eligibility.mjs';
import { readHostService, readProperty } from './host-services.mjs';
import {
  checkCausalRunning,
  checkCausalRunningFinal,
  classifyError,
  resolveNativeSessionStatus
} from './native-message-transport.mjs';

export {
  checkCausalRunning,
  checkCausalRunningFinal,
  classifyError,
  resolveNativeSessionStatus
};

const TARGET_WILDCARDS = Object.freeze(new Set(['*', 'all', 'broadcast']));

const SESSION_ID_PREFIX = 'session-';

/**
 * 剥离规范会话 ID 前缀
 *
 * 规范形式为 session-<uuid>，裸 uuid 与其指向同一会话，比较前统一口径。
 *
 * @param {string} idLower 小写会话 ID
 * @returns {string}
 */
function canonicalIdCore(idLower) {
  return idLower.startsWith(SESSION_ID_PREFIX) ? idLower.slice(SESSION_ID_PREFIX.length) : idLower;
}

const noopLogger = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {}
});

/**
 * 提取会话规范化 8 位短码
 *
 * @param {string} [rawId] 原始会话 ID
 * @returns {string} 8 位小写字母/数字短码或 'unknown'
 */
export function computeSessionShortId(rawId) {
  if (!rawId || typeof rawId !== 'string') return 'unknown';
  const stripped = rawId.replace(/^session-/i, '').replace(/[^a-zA-Z0-9]/g, '');
  return stripped.slice(0, 8).toLowerCase() || 'unknown';
}

/**
 * 判定标题是否为非空有效字符串
 *
 * @param {string | null | undefined} title
 * @returns {boolean}
 */
/**
 * 判定标题是否为非空有效字符串
 *
 * @param {string | null | undefined} title
 * @returns {boolean}
 */
export function isHumanReadableTitle(title) {
  if (typeof title !== 'string') return false;
  return title.trim().length > 0;
}

/**
 * 解析会话在看板上的展示标题
 *
 * @param {string} [rawTitle] 原始解析标题
 * @param {any} [agent] 会话实体对象
 * @param {string} [shortId] 规范化 8 位短码
 * @returns {string}
 */
export function resolveCanvasSessionDisplayTitle(rawTitle, agent, shortId) {
  const titleCandidates = [
    rawTitle,
    agent?.title,
    agent?.session?.header?.title,
    agent?.session?.title
  ];
  for (const c of titleCandidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim();
    }
  }

  const sid = shortId || computeSessionShortId(agent?.id || agent?.session?.id);
  return `Agent ${sid}`;
}

/**
 * 解析宿主工作区注册表
 *
 * @param {any} ctx Cordis 上下文
 * @returns {any|undefined}
 */
export function resolveWorkspaceRegistry(ctx) {
  return readHostService(ctx, 'workspaceRegistry');
}

/** 是否开始过步骤：优先用宿主公开的轮次投影，旧宿主才读历史。 */
function hasStartedStep(agents, session) {
  if (typeof agents?.turnBoundaryOf === 'function') {
    try { return agents.turnBoundaryOf(session).lastStepStartSeq != null; } catch { /* 投影不可用 */ }
  }
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events;
  return Array.isArray(events) && events.some(e => e?.type === 'step/start');
}

/**
 * 顶层会话判定：subagent 与空白会话都不是顶层。
 * 看板收窄、对等会话清单与调用记录落存共用此判据，避免各处口径分裂。
 * 身份缺失时按顶层处理，与看板 isTopLevel 缺省即顶层的语义一致。
 *
 * @param {{isSubagent?: boolean, blank?: boolean}} [idInfo] resolveIdentity 的结果
 * @returns {boolean}
 */
export function isTopLevelIdentity(idInfo) {
  return idInfo?.isSubagent !== true && idInfo?.blank !== true;
}

/**
 * 获取已被归档或废弃的 Session ID 集合
 *
 * @param {any} ctx Cordis 上下文
 * @returns {Set<string>}
 */
export function getArchivedSessionIds(ctx) {
  const registry = resolveWorkspaceRegistry(ctx);
  const raw = readProperty(registry, 'archivedSessionIds')
    || readProperty(ctx, 'archivedSessionIds')
    || readProperty(ctx, 'archivedSessions');
  if (!raw) return new Set();
  const set = new Set();
  const iter = Array.isArray(raw) || raw instanceof Set || typeof raw[Symbol.iterator] === 'function'
    ? raw
    : (typeof raw.list === 'function' ? raw.list() : []);
  for (const id of iter) {
    if (typeof id === 'string') {
      set.add(id);
      set.add(id.toLowerCase());
    }
  }
  return set;
}

/**
 * 判定目标路径是否为宿主已注册的工作区
 *
 * 返回 null 表示宿主未暴露注册表、无法判定，调用方据此失败关闭而非放行。
 *
 * @param {any} ctx Cordis 上下文
 * @param {string} workspacePath 目标工作区路径
 * @returns {boolean|null}
 */
export function isRegisteredWorkspace(ctx, workspacePath) {
  const registry = resolveWorkspaceRegistry(ctx);
  if (!registry || typeof registry.list !== 'function') return null;
  const target = normalizeWorkspace(workspacePath);
  if (!target) return false;

  const entries = registry.list();
  if (!Array.isArray(entries)) return null;
  return !registryView(ctx).modern && entries.filter(entry => isSameWorkspace(entry?.path, target)).length === 1;
}

/**
 * 解析 Agent 实例所在工程的工作目录 (cwd)
 *
 * @param {any} agent Agent 实例
 * @returns {string} 完整物理路径或空字符串
 */
export function resolveSessionCwd(agent) {
  return agent?.session?.header?.cwd || agent?.session?.cwd || '';
}

/**
 * 解析 Agent 实例的人类可读标题 (title)
 *
 * @param {any} ctx Cordis 上下文
 * @param {any} agent Agent 实例
 * @returns {string}
 */
export function resolveSessionTitle(ctx, agent) {
  if (typeof agent?.session?.title === 'string' && agent.session.title) {
    return agent.session.title;
  }
  if (typeof agent?.title === 'string' && agent.title) {
    return agent.title;
  }
  if (typeof agent?.session?.header?.title === 'string' && agent.session.header.title) {
    return agent.session.header.title;
  }

  // 尝试从 sessionProjections 读取已折叠标题
  const projections = typeof ctx?.get === 'function' ? ctx.get('sessionProjections') : undefined;
  if (projections && typeof projections.stateOf === 'function' && agent?.session) {
    try {
      const projTitle = projections.stateOf(agent.session, 'title');
      if (typeof projTitle === 'string' && projTitle) {
        return projTitle;
      }
    } catch {}
  }

  const titleService = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined;
  if (titleService && typeof titleService.get === 'function' && agent?.session) {
    try {
      const res = titleService.get(agent.session);
      if (typeof res?.title === 'string' && res.title) {
        return res.title;
      }
    } catch {}
  }

  // 尝试从事件日志倒序提取 session/title
  let events = [];
  if (typeof agent?.session?.snapshotEvents === 'function') {
    try {
      events = agent.session.snapshotEvents();
    } catch {}
  } else if (Array.isArray(agent?.session?.events)) {
    events = agent.session.events;
  }

  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title) {
        return ev.data.title;
      }
    }
  }

  return '';
}

/**
 * 解析 agents 服务实例
 *
 * @param {any} ctx Cordis 上下文
 * @param {any} [exec] 工具执行上下文
 * @returns {any}
 */
export function resolveAgentsService(ctx, exec) {
  const fromExec = readHostService(exec?.agent?.ctx, 'agents');
  if (fromExec) return fromExec;
  return readHostService(ctx, 'agents') || null;
}

/**
 * 会话目录管理核心类
 */
export class SessionDirectory {
  /**
   * @param {any} [ctx] Cordis 根上下文
   * @param {object} [options] 配置选项
   * @param {any} [options.logger] 日志服务
   */
  constructor(ctx = {}, options = {}) {
    this.ctx = ctx;
    this.logger = options.logger || (typeof ctx?.logger === 'function' ? ctx.logger('dsh-session-teamwork') : noopLogger);
  }

  /**
   * 解析 agents 服务实例
   * @param {any} [exec]
   * @returns {any}
   */
  getAgentsService(exec) {
    return resolveAgentsService(this.ctx, exec);
  }

  /**
   * 获取已归档会话 ID 集合
   * @returns {Set<string>}
   */
  getArchivedSessionIds() {
    return getArchivedSessionIds(this.ctx);
  }

  /**
   * 判定目标路径是否为宿主已注册的工作区
   * @param {string} workspacePath
   * @returns {boolean|null} null 表示宿主未暴露注册表
   */
  isRegisteredWorkspace(workspacePath) {
    return isRegisteredWorkspace(this.ctx, workspacePath);
  }

  /**
   * 解析 Agent 的工作目录 (cwd)
   * @param {any} agent
   * @returns {string}
   */
  resolveCwd(agent) {
    return (agent?.session && readHostService(this.ctx, 'workingDirectory')?.get?.(agent.session)) || resolveSessionCwd(agent);
  }

  /**
   * 解析并规范化 Agent 的工程工作区路径
   * @param {any} agent
   * @returns {string}
   */
  resolveWorkspace(agent) {
    return normalizeWorkspace(this.resolveCwd(agent));
  }

  /**
   * 解析 Agent 的可读标题
   * @param {any} agent
   * @returns {string}
   */
  resolveTitle(agent) {
    return resolveSessionTitle(this.ctx, agent);
  }

  /**
   * 提取会话规范化 8 位短码
   * @param {any} agentOrId
   * @returns {string}
   */
  resolveShortId(agentOrId) {
    if (typeof agentOrId === 'string') {
      return computeSessionShortId(agentOrId);
    }
    return computeSessionShortId(agentOrId?.id || agentOrId?.session?.id);
  }

  /**
   * 解析看板展示标题
   * @param {any} agent
   * @param {string} [rawTitle]
   * @returns {string}
   */
  resolveDisplayTitle(agent, rawTitle) {
    const title = rawTitle !== undefined ? rawTitle : this.resolveTitle(agent);
    const shortId = this.resolveShortId(agent);
    return resolveCanvasSessionDisplayTitle(title, agent, shortId);
  }

  /**
   * 完整解析一个 Agent 的身份元数据快照
   * @param {any} agent
   * @returns {{
   *   sessionId: string,
   *   title: string,
   *   displayTitle: string,
   *   shortId: string,
   *   cwd: string,
   *   workspace: string,
   *   status: 'running' | 'idle',
   *   origin: string,
   *   isSubagent: boolean,
   *   blank: boolean
   * }}
   */
  resolveIdentity(agent) {
    const sessionId = String(agent?.id || agent?.session?.id || '');
    const title = this.resolveTitle(agent);
    const shortId = this.resolveShortId(agent);
    const displayTitle = resolveCanvasSessionDisplayTitle(title, agent, shortId);
    const cwd = this.resolveCwd(agent);
    const workspace = normalizeWorkspace(cwd);
    const statusResult = resolveNativeSessionStatus(agent);
    const status = statusResult.status;
    const origin = agent?.origin || agent?.session?.header?.origin || '';
    const isSubagent = origin === 'subagent';
    const blank = Boolean(agent?.blank);

    return {
      sessionId,
      title,
      displayTitle,
      shortId,
      cwd,
      workspace,
      status,
      error: statusResult.error,
      origin,
      isSubagent,
      blank
    };
  }

  /**
   * 列表查询存活会话
   *
   * @param {object} [options]
   * @param {string} [options.workspace] 当前工作区过滤
   * @param {boolean} [options.crossWorkspace=false] 是否跨工作区
   * @param {boolean} [options.topLevelOnly=true] 是否仅查顶层会话
   * @param {boolean} [options.runningOnly=false] 是否仅查运行中会话
   * @param {string} [options.query=''] 关键词过滤
   * @param {number} [options.limit=50] 最大返回数量
   * @param {string} [options.callerSessionId] 调用方会话 ID (用于标记 isCurrent)
   * @param {any} [options.exec] 工具执行上下文
   * @returns {Array<{
   *   sessionId: string,
   *   title: string,
   *   status: 'running' | 'idle',
   *   workspace: string,
   *   cwd: string,
   *   isCurrent: boolean
   * }>}
   */
  listActiveSessions(options = {}) {
    const {
      workspace: callerWorkspace,
      crossWorkspace = false,
      topLevelOnly = true,
      runningOnly = false,
      query = '',
      limit = 50,
      callerSessionId = null,
      exec = null
    } = options;

    const queryStr = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const effectiveLimit = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 50;

    const agents = this.getAgentsService(exec);
    const liveAgents = typeof agents?.list === 'function' ? agents.list() : [];
    const archivedIds = this.getArchivedSessionIds();
    const view = registryView(this.ctx);
    const workingDirectory = readHostService(this.ctx, 'workingDirectory');
    const caller = exec?.agent;
    if (!caller?.id || caller.session?.id !== caller.id || agents.get?.(caller.id) !== caller
      || archivedIds.has(caller.id.toLowerCase()) || typeof workingDirectory?.host !== 'function'
      || workingDirectory.host(caller.session) || !isAbsoluteWorkspace(caller.session.header?.cwd)) return [];
    const scope = sessionWorkspace(view, caller.id, workingDirectory.get(caller.session));
    if ((crossWorkspace || !topLevelOnly) && readHostService(this.ctx, 'sandboxPolicy')?.resolve?.({ session: caller.session })?.mode !== 'danger-full-access') {
      throw new Error('[PermissionDenied] Insufficient query permissions.');
    }
    const results = [];

    for (const agent of liveAgents) {
      if (!agent || !agent.id) continue;
      const sessionId = String(agent.id);

      if (archivedIds.has(sessionId) || archivedIds.has(sessionId.toLowerCase())) continue;
      const idInfo = this.resolveIdentity(agent);
      if (topLevelOnly && !isTopLevelIdentity(idInfo)) continue;

      const status = idInfo.status;
      if (runningOnly && status !== 'running') continue;

      const title = idInfo.title;
      const agentWorkspace = idInfo.workspace;

      let binding;
      try {
        if (!isAbsoluteWorkspace(agent.session?.header?.cwd) || workingDirectory.host(agent.session)) continue;
        binding = sessionWorkspace(view, sessionId, workingDirectory.get(agent.session));
      } catch { continue; }
      if (!crossWorkspace && scope.key !== binding.key) continue;
      if (options.cwd && !isSameWorkspace(idInfo.cwd, options.cwd)) continue;

      if (queryStr) {
        const lowerId = sessionId.toLowerCase();
        const lowerTitle = title.toLowerCase();
        const matchId = lowerId.startsWith(queryStr) || lowerId.includes(queryStr);
        const matchTitle = lowerTitle.includes(queryStr);
        if (!matchId && !matchTitle) continue;
      }

      const isCurrent = Boolean(
        callerSessionId && (sessionId === callerSessionId || sessionId.toLowerCase() === String(callerSessionId).toLowerCase())
      );
      const normWs = String(agentWorkspace || '');
      const eligibility = classifySession(agent.session?.header);

      results.push({
        sessionId,
        title: String(title || ''),
        status,
        ...(idInfo.error ? { error: idInfo.error } : {}),
        workspace: normalizeWorkspace(binding.path),
        ...(binding.id && { workspaceId: binding.id }),
        cwd: normWs,
        ...(options.includeTurns && turnSummary(agent.session, agents)),
        ...(!eligibility.dispatchable && { dispatchable: false, notDispatchableReason: eligibility.reason }),
        isCurrent
      });

      if (results.length >= effectiveLimit) {
        break;
      }
    }

    return results;
  }

  /**
   * 检查并统计当前工作区内的活跃根会话数与收集已有标题
   *
   * @param {string} callerWorkspace
   * @param {any} [exec]
   * @returns {{ count: number, activeTitles: Set<string> }}
   */
  inspectWorkspace(callerWorkspace, options = {}) {
    const normalizedCallerWorkspace = callerWorkspace ? normalizeWorkspace(callerWorkspace) : '';
    const opts = options && typeof options === 'object' ? options : {};
    const agents = opts.agentsService || (typeof options?.list === 'function' ? options : this.getAgentsService(opts.exec || options));
    const liveAgents = typeof agents?.list === 'function' ? agents.list() : [];
    const archivedIds = opts.archivedIds instanceof Set ? opts.archivedIds : (Array.isArray(opts.archivedIds) ? new Set(opts.archivedIds) : this.getArchivedSessionIds());

    let count = 0;
    const activeTitles = new Set();

    for (const agent of liveAgents) {
      if (!agent || !agent.id) continue;
      const sessionId = agent.id;
      if (archivedIds.has(sessionId) || archivedIds.has(sessionId.toLowerCase())) continue;
      const idInfo = this.resolveIdentity(agent);
      if (!isTopLevelIdentity(idInfo)) continue;

      const agentWorkspace = idInfo.workspace;

      if (normalizedCallerWorkspace.startsWith('id:')) {
        const view = registryView(this.ctx);
        if (view.registry.resolveBySession(sessionId)?.id !== decodeURIComponent(normalizedCallerWorkspace.slice(3))) continue;
      } else if (normalizedCallerWorkspace && agentWorkspace && !isSameWorkspace(agentWorkspace, normalizedCallerWorkspace)) {
        continue;
      }

      const rawStatus = agent.status;
      const isRunning = rawStatus === 'running';
      if (isRunning) {
        count++;
      }
      const isZombieCrashed = idInfo.status === 'error' && !hasStartedStep(agents, agent.session);
      const title = idInfo.title;
      if (title && !isZombieCrashed) {
        activeTitles.add(title.toLowerCase());
      }
    }

    return { count, activeTitles };
  }

  /**
   * 解析单播调用的目标会话
   *
   * @param {string} rawTarget 目标 ID 或前缀
   * @param {object} [options]
   * @param {string} [options.callerSessionId]
   * @param {any} [options.callerAgent]
   * @param {any} [options.exec]
   * @param {import('./dsh-host-gateway.mjs').DshHostGateway} [options.gateway] RC2 授权及宿主组合边界
   * @returns {Promise<{
   *   targetAgent: any,
   *   targetTitle: string,
   *   targetShortId: string,
   *   targetWorkspace: string
   * }>}
   */
  async resolveTarget(rawTarget, options = {}) {
    if (!rawTarget || typeof rawTarget !== 'string') {
      throw new Error('[InvalidParameter] session_call: target_session_id is required.');
    }

    const targetTrimmed = rawTarget.trim();
    const targetLower = targetTrimmed.toLowerCase();

    // 1. 阻断通配符与广播伪装
    if (TARGET_WILDCARDS.has(targetLower) || targetLower.includes('*') || targetLower.includes('?') || targetLower === '@all' || targetLower === '@everyone') {
      throw new Error('[WildcardForbidden] session_call: wildcard targets (*, all, broadcast) are forbidden; an explicit session ID must be provided.');
    }

    const targetCore = canonicalIdCore(targetLower);

    const callerAgent = options.callerAgent;
    const { gateway, exec } = options;
    if (!gateway) throw new Error('[ResumeUnavailable] Target authorization gateway is required.');
    const targetAgent = await this.resolveRc2Target(targetCore, callerAgent, gateway, exec, options.liveOnly);
    const targetShortId = this.resolveShortId(targetAgent);
    return {
      targetAgent, targetShortId,
      targetWorkspace: normalizeWorkspace(gateway.sessionAccess(targetAgent.session).workspace.path),
      targetTitle: resolveCanvasSessionDisplayTitle(this.resolveTitle(targetAgent), targetAgent, targetShortId)
    };
  }

  async resolveRc2Target(core, callerAgent, gateway, exec, liveOnly) {
    const agents = gateway.resolveRootAgentsService(exec);
    const signal = exec?.signal;
    signal?.throwIfAborted();
    const callerAccess = () => gateway.assertCaller(agents, callerAgent);
    if (callerAccess().policy.mode === 'read-only') throw new Error('[PermissionDenied] A writable caller is required.');
    const callerCore = canonicalIdCore(callerAgent.id.toLowerCase());
    if (core === callerCore) throw new Error('[SelfCallForbidden] session_call: cannot call self session ID.');
    const query = readHostService(this.ctx, 'sessionQuery');
    const canonical = id => canonicalIdCore(id.toLowerCase());
    const archived = id => this.getArchivedSessionIds().has(id.toLowerCase());
    const notFound = () => new Error('[TargetNotFound] Session is unavailable or archived.');
    const checkedHeader = (header, id) => {
      if (archived(id)) throw notFound();
      if (id === callerAgent.id) throw new Error('[SelfCallForbidden] session_call: cannot call self session ID.');
      const eligibility = classifySession(header);
      if (header?.id !== id || !eligibility.dispatchable || !isAbsoluteWorkspace(header.cwd)) {
        const reason = eligibility.reason ? ` (${eligibility.reason})` : '';
        throw new Error(`[TargetForbidden] Target must be an identified top-level local session${reason}.`);
      }
    };
    const checkedLive = (agent, id) => {
      checkedHeader(agent.session?.header, id);
      gateway.assertTargetAccess(callerAccess(), agent, gateway.sessionAccess(agent.session).cwd);
      return agent;
    };

    const live = agents.list();
    const exactLive = live.filter(agent => canonical(agent.id) === core);
    if (exactLive.length === 1) return checkedLive(exactLive[0], exactLive[0].id);
    if (exactLive.length > 1) throw new Error('[AmbiguousPrefix] Several sessions match this ID.');
    if (!query?.listSessions || !query.observeSession) throw new Error('[ResumeUnavailable] Read-only session observation is unavailable.');
    const records = await query.listSessions(signal);
    signal?.throwIfAborted();
    const known = new Map([...records.map(({ header }) => [header.id, header]), ...live.map(agent => [agent.id, agent.session?.header])]);
    let matches = [...known.keys()].filter(id => canonical(id) === core);
    if (matches.length === 0) {
      if (core.length < 8) throw new Error('[InvalidParameter] session_call: prefix must be at least 8 characters.');
      matches = [...known.keys()].filter(id => !archived(id) && canonical(id).startsWith(core));
    }
    if (matches.length > 1) throw new Error('[AmbiguousPrefix] Several sessions match this ID prefix.');
    if (matches.length === 0) throw notFound();
    const id = matches[0];
    const current = agents.get(id);
    if (current) return checkedLive(current, id);
    if (liveOnly) throw notFound();
    checkedHeader(known.get(id), id);
    let observation;
    let handle;
    try {
      if (typeof agents.resume !== 'function') throw new Error('[ResumeUnavailable] Agent recovery is unavailable.');
      observation = await query.observeSession(id, { signal });
      checkedHeader(observation.header, id);
      const prepared = await gateway.prepareRc2Resume(observation, callerAccess(), signal);
      signal?.throwIfAborted();
      checkedHeader(observation.header, id);
      const alreadyLive = agents.get(id);
      if (alreadyLive) return checkedLive(alreadyLive, id);
      prepared.recheck(callerAccess());
      handle = await agents.resume({
        resumeSessionId: id, signal, agentOptions: prepared.agentOptions,
        setup: async (agentCtx, agent) => {
          checkedHeader(agent.session?.header, id);
          await prepared.setup(agentCtx, agent);
          prepared.check(agent, callerAccess());
        }
      });
      signal?.throwIfAborted();
      const agent = handle.agent;
      if (typeof handle.dispose !== 'function' || agents.get(id) !== agent) throw new Error('[ResumeUnavailable] Invalid AgentHandle.');
      checkedHeader(agent.session?.header, id);
      prepared.check(agent, callerAccess());
      gateway.options.retain?.(handle);
      return agent;
    } catch (error) {
      if (handle) {
        try { await handle.dispose(); }
        catch (disposeError) { this.logger.warn?.(`[SessionDirectory] Failed to release resumed Agent ${id}: ${disposeError.message}`); }
      }
      if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw notFound();
      if (signal?.aborted || /^\[(PermissionDenied|TargetForbidden|TargetNotFound|WorkspaceNotRegistered|ResumeUnavailable|PresetUnavailable|ModelUnavailable)\]/.test(error?.message)) throw error;
      throw new Error(`[ResumeUnavailable] Recovery of ${id} failed: ${error?.message || error}`, { cause: error });
    } finally {
      observation?.[Symbol.dispose]?.();
    }
  }

  /**
   * 执行会话查询、工作区过滤与状态汇总
   *
   * @param {import('../types/session-query.js').SessionQueryArgs} [args] session_query 入参
   * @param {any} [exec] 工具执行上下文
   * @returns {import('../types/session-query.js').SessionQueryResult}
   */
  query(args = {}, exec = {}) {
    if (args.cwd !== undefined && !isAbsoluteWorkspace(args.cwd)) throw new Error('[InvalidParameter] cwd must be absolute.');
    const queryStr = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
    const topLevelOnly = args?.top_level_only !== false;
    const runningOnly = args?.running_only === true;
    const crossWorkspace = args?.cross_workspace === true;
    const limit = typeof args?.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 100) : 50;

    const callerAgent = exec?.agent;
    const callerSessionId = callerAgent?.id || exec?.sessionId || null;
    const callerWorkspace = this.resolveWorkspace(callerAgent);
    const results = !callerWorkspace ? [] : this.listActiveSessions({
      workspace: callerWorkspace,
      cwd: args.cwd,
      includeTurns: args.include_turns === true,
      crossWorkspace,
      topLevelOnly,
      runningOnly,
      query: queryStr,
      limit,
      callerSessionId,
      exec
    });

    const activeCount = results.filter(s => s.status === 'running').length;
    const idleCount = results.filter(s => s.status === 'idle').length;
    const errorCount = results.filter(s => s.status === 'error').length;

    return {
      success: true,
      count: results.length,
      totalCount: results.length,
      activeCount,
      idleCount,
      errorCount,
      scope: crossWorkspace ? 'global' : (callerWorkspace || 'unknown'),
      sessions: results
    };
  }

  /**
   * 实例兼容方法：执行会话查询
   * 注意：ctx 由当前实例自身承载，若包裹对象中传入 ctx 字段将被忽略。
   *
   * @param {any} [argsOrOptions] session_query 入参对象或包裹对象 { args, exec }
   * @param {any} [rawExec] 工具执行上下文（当第一参数为 args 时生效）
   * @returns {import('../types/session-query.js').SessionQueryResult}
   */
  executeSessionQuery(argsOrOptions = {}, rawExec = {}) {
    const isWrapped = isWrappedQueryOptions(argsOrOptions);
    const args = isWrapped ? (argsOrOptions.args || {}) : argsOrOptions;
    const exec = isWrapped ? (argsOrOptions.exec || {}) : rawExec;
    return this.query(args, exec);
  }

  /**
   * 静态兼容方法：执行会话查询
   *
   * @param {any} ctxOrOptions Cordis 根上下文或包裹参数对象
   * @param {import('../types/session-query.js').SessionQueryArgs} [rawArgs] session_query 入参
   * @param {any} [rawExec] 工具执行上下文
   * @returns {import('../types/session-query.js').SessionQueryResult}
   */
  static executeSessionQuery(ctxOrOptions, rawArgs = {}, rawExec = {}) {
    const isWrapped = isWrappedQueryOptions(ctxOrOptions);
    const ctx = isWrapped ? ctxOrOptions.ctx : ctxOrOptions;
    const args = isWrapped ? (ctxOrOptions.args || {}) : rawArgs;
    const exec = isWrapped ? (ctxOrOptions.exec || {}) : rawExec;
    const directory = new SessionDirectory(ctx);
    return directory.query(args, exec);
  }
}

/**
 * 顶层导出：执行会话查询、工作区过滤与状态汇总
 *
 * @param {any} ctxOrOptions Cordis 根上下文或包裹参数对象
 * @param {import('../types/session-query.js').SessionQueryArgs} [rawArgs] session_query 入参
 * @param {any} [rawExec] 工具执行上下文
 * @returns {import('../types/session-query.js').SessionQueryResult}
 */
/**
 * 判定入参是否为 { ctx, args, exec } 结构化包裹对象
 *
 * @param {any} obj
 * @returns {boolean}
 */
function isWrappedQueryOptions(obj) {
  return Boolean(obj && typeof obj === 'object' && (
    Object.prototype.hasOwnProperty.call(obj, 'ctx') ||
    Object.prototype.hasOwnProperty.call(obj, 'args') ||
    Object.prototype.hasOwnProperty.call(obj, 'exec')
  ));
}

export function executeSessionQuery(ctxOrOptions, rawArgs = {}, rawExec = {}) {
  return SessionDirectory.executeSessionQuery(ctxOrOptions, rawArgs, rawExec);
}
