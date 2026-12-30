/**
 * DSH Cross-Session Collaboration & Blackboard Plugin
 *
 * Capabilities:
 * 1. Native Tools:
 *    - board_post, board_list, board_clear: Shared state blackboard storage and queries
 *    - session_call: In-process unicast communication (steer/followup)
 *    - session_query: Live session discovery with workspace filtering
 * 2. Lifecycle Disposal:
 *    - Reversible cleanup and state persistence on dispose
 */
import {
  BoardStore,
  AtomicBoardStore,
  extractTitle,
  formatAuthorReminderText,
  RESERVED_TOPIC_PREFIXES,
  isReservedTopic,
  getReservedTopicErrorMessage
} from './lib/board-store.mjs';
import { BoardToolsAdapter } from './lib/board-tools-adapter.mjs';
import {
  createTurnStoppingGuard,
  resolveAgentSessionId,
  MAX_REPORT_REMINDERS
} from './lib/turn-stopping-guard.mjs';
import { normalizeWorkspace } from './lib/workspace.mjs';
import { readHostService, readProperty } from './lib/host-services.mjs';
import { DshHostGateway } from './lib/dsh-host-gateway.mjs';
import { TurnObservation } from './lib/turn-observation.mjs';
import { derivesFrom, reportFailure, routeFailure } from './lib/report-route.mjs';
import {
  getArchivedSessionIds,
  resolveSessionCwd,
  resolveSessionTitle,
  resolveAgentsService,
  executeSessionQuery
} from './lib/session-query.mjs';
import { SessionDirectory } from './lib/session-directory.mjs';
import {
  executeSessionCall
} from './lib/session-call.mjs';
import {
  dispatchNativeMessage,
  CALL_TYPES,
  DEFAULT_CALL_TYPE,
  admitPeerMessages,
  buildNativeUserMessage,
  buildTransportPayload
} from './lib/native-message-transport.mjs';
import {
  PeerSessionFactory,
  executeSessionCreate,
  PEER_SESSION_CONSTANTS
} from './lib/session-create.mjs';
import {
  CallTelemetryRingBuffer,
  formatPendingTaskReminderText,
  getCanvasTelemetry,
  getCallTelemetry,
  computeSessionShortId,
  resolveCanvasSessionDisplayTitle
} from './lib/call-telemetry.mjs';
import {
  resolveLocale,
  getCatalog,
  resolveMessages
} from './lib/locales/index.mjs';
import {
  installTelemetryWebSurface,
  authenticatedWebRoutes,
  createTelemetryHandler,
  TELEMETRY_ROUTE_PATH,
  WEB_SERVER_KEYS
} from './lib/web-telemetry-route.mjs';
import {
  registerNativeTools,
  buildToolDefinitions
} from './lib/tools-registry.mjs';

export const name = 'dsh-session-teamwork';
export const inject = ['agents', 'tools', 'systemPrompt'];

let zInstance;
try {
  const mod = await import('@deepseek-ai/schemastery');
  zInstance = mod.default || mod;
} catch {
  // Fallback when schemastery is optional or not yet installed
}

/**
 * Schemastery-backed plugin configuration schema.
 */
export const Config = zInstance ? zInstance.object({
  enabled: zInstance.boolean().default(true).description('是否启用跨会话通信与公共黑板插件'),
  storagePath: zInstance.string().description('黑板持久化存储文件路径'),
  debounceMs: zInstance.natural().default(300).description('黑板数据持久化防抖延迟毫秒数'),
  maxCapacity: zInstance.natural().min(10).max(10000).default(200).description('公共黑板保留条目上限，按 FIFO 淘汰'),
  telemetryCapacity: zInstance.natural().min(10).max(2000).default(200).description('跨会话调用看板数据环形缓冲区保留上限，按 FIFO 淘汰'),
  promptSectionOrder: zInstance.natural().default(118).description('注入全局 System Prompt 的排序权重'),
  remindContextOrder: zInstance.natural().default(130).description('记名提醒注入 System Prompt Context 的排序权重'),
  locale: zInstance.union(['auto', 'zh', 'en']).default('auto').description('插件交互语言偏好')
}) : Object.freeze({
  enabled: true,
  debounceMs: 300,
  maxCapacity: 200,
  telemetryCapacity: 200,
  promptSectionOrder: 118,
  remindContextOrder: 130,
  locale: 'auto'
});

const DEFAULT_TASK_REMIND_CONTEXT_ORDER = 131;

/**
 * Builds the turn-stopping reminder as a native UserMessage.
 *
 * It goes out as a `notice` from the chased session itself, and as a UserMessage
 * because that is the only payload the host accepts on `agent.steer`; both reasons
 * are recorded once in lib/turn-stopping-guard.mjs. The body, not the local
 * guard's transport header, identifies the callers to whom reports are due.
 *
 * @param {string} rawMessage localised reminder text
 * @param {object} [agent] chased agent
 * @returns {object} native UserMessage
 */
export function buildTurnReminderMessage(rawMessage, agent) {
  return buildNativeUserMessage({
    rawMessage,
    form: 'notice',
    delivery: 'guard',
    callerSessionId: resolveAgentSessionId(agent),
    callerTitle: 'Turn-stopping guard',
    callType: 'notice'
  });
}

/**
 * 重启自检：返回当前进程里真正生效的实现状态。
 *
 * 取值读取的是本模块的导入绑定，钩子列表读取的是宿主 ctx 的监听器表，因此它
 * 检查的是当前加载的插件实例，而不是内存里可能残留的旧模块。重启宿主后先跑
 * 这一条，再去 GUI 或会话里实测，可以立刻分辨「新代码没加载」与「新代码没生效」。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} callTelemetry 账本实例
 * @param {object} guard 守卫实例（未装配时为 null）
 * @returns {object} 自检快照
 */
export function runtimeSelfCheck(ctx, callTelemetry, guard) {
  const getHandlers = readProperty(ctx, 'getEventHandlers');
  const listeners = typeof getHandlers === 'function'
    ? (getHandlers.call(ctx, 'agent/turn-stopping') ?? [])
    : null;
  return Object.freeze({
    callTypes: Object.freeze([...CALL_TYPES]),
    defaultCallType: DEFAULT_CALL_TYPE,
    guard: Object.freeze({
      registered: Boolean(guard),
      listening: Array.isArray(listeners) && guard ? listeners.includes(guard.hookListener) : null,
      maxRemindersPerTurn: guard ? MAX_REPORT_REMINDERS : null
    }),
    ledger: Object.freeze({
      attached: Boolean(callTelemetry) && typeof callTelemetry?.getPendingTasksForSession === 'function'
    })
  });
}

// Cordis owns services on the registering fiber. Never register another copy
// on the root, where it could survive a bundle reload.
function provideOwned(ctx, key, value) {
  if (typeof ctx.provide === 'function') {
    ctx.provide(key, value);
  } else {
    ctx[key] = value;
    ctx.effect?.(() => () => { if (ctx[key] === value) delete ctx[key]; });
  }
}

/**
 * Returns model-facing cross-session collaboration instructions for System Prompt.
 *
 * @param {any} [ctx] Cordis context
 * @param {any} [config] Plugin configuration
 * @returns {string} Usage instructions in Markdown
 */
export function usageSectionText(ctx, config) {
  const currentLocale = resolveLocale(ctx, config);
  const catalog = getCatalog(currentLocale);
  return catalog.prompts.usageSection();
}

export const DISPATCHER_CONSTANTS = Object.freeze({
  TARGET_WILDCARDS: Object.freeze(new Set(['*', 'all', 'broadcast'])),
  LIMITS: Object.freeze({
    MIN_PREFIX_LENGTH: 8,
    SUMMARY_MAX_LENGTH: 120,
    MESSAGE_MAX_LENGTH: 4000
  }),
  CALL_TYPES
});

export {
  BoardStore,
  AtomicBoardStore,
  normalizeWorkspace,
  extractTitle,
  formatAuthorReminderText,
  RESERVED_TOPIC_PREFIXES,
  isReservedTopic,
  getReservedTopicErrorMessage,
  getArchivedSessionIds,
  resolveSessionCwd,
  resolveSessionTitle,
  resolveAgentsService,
  executeSessionQuery,
  executeSessionCall,
  dispatchNativeMessage,
  CALL_TYPES,
  DEFAULT_CALL_TYPE,
  buildTransportPayload,
  PeerSessionFactory,
  executeSessionCreate,
  PEER_SESSION_CONSTANTS,
  CallTelemetryRingBuffer,
  getCanvasTelemetry,
  getCallTelemetry,
  computeSessionShortId,
  resolveCanvasSessionDisplayTitle,
  installTelemetryWebSurface,
  authenticatedWebRoutes,
  createTelemetryHandler,
  TELEMETRY_ROUTE_PATH,
  WEB_SERVER_KEYS,
  SessionDirectory
};

const noopLogger = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {}
});

export function apply(ctx, config = {}) {
  if (config.enabled === false) return;
  for (const service of ['callTelemetry', 'boardStore', 'sessionTeamworkSelfCheck']) {
    if (readHostService(ctx, service) != null) throw new Error(`[dsh-session-teamwork] Service conflict: ${service}`);
  }
  const logger = (typeof ctx?.logger === 'function' ? ctx.logger('dsh-session-teamwork') : null)
    || (typeof ctx?.get === 'function' ? (typeof ctx.get('logger') === 'function' ? ctx.get('logger')('dsh-session-teamwork') : ctx.get('logger')) : null)
    || noopLogger;
  logger.debug?.('[dsh-session-teamwork] Activating Session Teamwork...');

  const boardStore = new AtomicBoardStore({
    storagePath: config.storagePath,
    debounceMs: config.debounceMs ?? 300,
    maxPosts: config.maxCapacity ?? 200,
    logger,
    ctx,
    config
  });

  if (boardStore.storageError) throw boardStore.storageError;
  const boardToolsAdapter = new BoardToolsAdapter(boardStore, {
    ctx,
    config,
    logger
  });

  const lifetime = new AbortController();
  const observation = new TurnObservation(ctx);
  const owned = new Map();
  function retain(handle) {
    if (lifetime.signal.aborted) throw new Error('[dsh-session-teamwork] disposed');
    owned.set(handle.agent.id, handle);
  }
  async function release(id) {
    const handle = owned.get(id);
    owned.delete(id);
    if (handle) await handle.dispose();
  }
  const callTelemetry = new CallTelemetryRingBuffer(config.telemetryCapacity ?? 200);
  ctx.effect?.(() => async () => {
    lifetime.abort();
    observation.close();
    await Promise.allSettled([...owned.keys()].map(release));
    logger.debug?.('[dsh-session-teamwork] Disposing plugin, flushing pending writes...');
    callTelemetry.clear();
    await boardStore.close();
  });
  const tools = registerNativeTools(ctx, { boardStore, boardToolsAdapter, config, logger, signal: lifetime.signal, retain, observation });
  provideOwned(ctx, 'callTelemetry', callTelemetry);
  provideOwned(ctx, 'boardStore', boardStore);

  const primary = tools.filter(tool => !['session_read', 'session_wait'].includes(tool.name));
  function visible(context, required = primary) {
    if (lifetime.signal.aborted) return false;
    const step = context?.toolStep;
    const scope = context?.scope ?? context?.agent;
    return !routeFailure(ctx, scope, required, step);
  }
  const boardRead = tools.filter(t => t.name === 'board_list');
  const report = tools.filter(t => t.name === 'session_call');
  const gateway = new DshHostGateway(ctx, { logger });
  // Host claims precede prompt assembly. Show those tasks to this step only;
  // claiming alone never enables settlement or the turn-stopping guard.
  const claimed = new WeakMap();
  // Peer messages claimed by a session instance but neither consumed nor returned
  // to its queue. A turn that ends this way (blocked, emptied or stopped with the
  // queue cleared) settles the claim without a discard event, so the delivery
  // ends here. An interrupted turn keeps its claim for the resumed instance.
  const inFlight = new WeakMap();
  function settleDroppedClaims(session, kind) {
    const held = inFlight.get(session);
    if (!held?.size || kind === 'interrupted') return;
    inFlight.delete(session);
    const agent = ctx.agents.get(session.id);
    if (agent?.session !== session) return;
    const reason = kind === 'blocked' ? 'DELIVERY_REJECTED' : 'DELIVERY_CANCELLED';
    for (const id of held) {
      callTelemetry.discard(agent.id, id, reason);
      observation.discard(agent, id);
    }
  }

  function checkReport(task, recipient) {
    const sender = ctx.agents.get(task.callerSessionId);
    if (!callTelemetry.matchesReportSessions(task, sender?.session, recipient.session)) return 'REPORT_FORBIDDEN';
    return reportFailure(gateway, ctx.agents, sender, recipient, report[0]);
  }

  function refreshPending(sessionId, recipient, active) {
    if (lifetime.signal.aborted || !recipient || ctx.agents.get(sessionId) !== recipient) return [];
    callTelemetry.refreshReportBlocks(sessionId, task => checkReport(task, recipient));
    const tasks = callTelemetry.getRemindableTasks(sessionId, active);
    if (!active?.size) return tasks;
    const blockedClaims = new Set(tasks.filter(task => task.pendingMessageId && checkReport(task, recipient))
      .map(task => task.callerSessionId.toLowerCase()));
    return tasks.filter(task => !blockedClaims.has(task.callerSessionId.toLowerCase()));
  }

  // 归档、移除和释放都可能由宿主发起；仅回收本插件持有的句柄。
  const SESSION_LIFECYCLE_EVENTS = [
    'session/disposed',
    'workspace/session-archived',
    'api-session/removed'
  ];
  const resolveEventSessionId = (payload) => {
    if (typeof payload === 'string') return payload;
    return payload?.session?.id ?? payload?.sessionId ?? payload?.id ?? null;
  };


  // Read-only telemetry Web surface for the Canvas view. A webless profile
  // keeps the plugin tool-only instead of blocking boot.
  try {
    installTelemetryWebSurface(ctx, { logger });
  } catch (err) {
    logger.warn?.(`[dsh-session-teamwork] Telemetry web surface unavailable: ${err?.message || err}`);
  }

  if (ctx.systemPrompt) {
    const usageSection = {
      name: 'dsh-session-teamwork:usage',
      order: config.promptSectionOrder ?? 118,
      text: (context) => visible(context) ? usageSectionText(ctx, config) : ''
    };
    ctx.systemPrompt.section?.(usageSection);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: 'board:remind',
      order: config.remindContextOrder ?? 130,
      text: (context) => visible(context, boardRead) ? boardToolsAdapter.getAuthorReminder(context?.agent, ctx, config) : ''
    });
    ctx.systemPrompt.context({
      name: 'task:remind',
      order: DEFAULT_TASK_REMIND_CONTEXT_ORDER,
      text: (context) => {
        const agent = context?.agent;
        const sessionId = resolveAgentSessionId(agent);
        if (lifetime.signal.aborted || !sessionId) return '';
        const tasks = refreshPending(sessionId, agent, claimed.get(agent.session));
        if (!visible(context, report)) return '';
        return formatPendingTaskReminderText(tasks, resolveLocale(ctx, config));
      }
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', admitPeerMessages);
    const peerOf = (agent, message) => message?.source?.delivery === 'peer' && ctx.agents.get(agent?.id) === agent;
    ctx.on('agent/inbox/claimed', ({agent, message}) => {
      if (!peerOf(agent, message)) return;
      const ids = claimed.get(agent.session) ?? new Set();
      ids.add(message.id);
      claimed.set(agent.session, ids);
      const held = inFlight.get(agent.session) ?? new Set();
      held.add(message.id);
      inFlight.set(agent.session, held);
    });
    ctx.on('agent/inbox/discarded', ({agent, message}) => {
      if (!peerOf(agent, message)) return;
      // Replacing a queued message in place also reports it as discarded; it is still pending.
      if ([agent.inbox?.nextTurn, agent.inbox?.nextStep].some(queue => queue?.some(m => m.id === message.id))) return;
      claimed.get(agent.session)?.delete(message.id);
      inFlight.get(agent.session)?.delete(message.id);
      callTelemetry.discard(agent.id, message.id);
      observation.discard(agent, message.id);
    });
    ctx.on('session/event', (session, event) => {
      if (lifetime.signal.aborted) return;
      if (event?.type === 'step/end' || event?.type === 'turn/end') claimed.delete(session);
      // A claim returned to the queue is still pending; it is claimed again later.
      if (event?.type === 'agent/inbox/spliced') {
        for (const message of event.data?.inserted ?? []) inFlight.get(session)?.delete(message?.id);
      }
      if (event?.type === 'user/message' && event.data?.source?.delivery === 'peer'
          && ctx.agents.get(session.id)?.session === session && session.eventAt?.(event.seq) === event) {
        inFlight.get(session)?.delete(event.data.id);
        callTelemetry.consume(session.id, event.data.id);
      }
      if (event?.type === 'turn/end') settleDroppedClaims(session, event.data?.reason?.kind);
      observation.notify(session, event);
    });
    ctx.on('tools/result', (exec, result) => {
      if (lifetime.signal.aborted || !result?.isError || !derivesFrom(exec.definition, report[0]) ||
          exec.arguments?.call_type !== 'task_report' || ctx.agents.get(exec.agent?.id) !== exec.agent) return;
      const code = result.error?.info?.code;
      if (['APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE'].includes(code)) {
        callTelemetry.blockReports(exec.agent?.id, exec.arguments.target_session_id, code);
      }
    });
    const guard = createTurnStoppingGuard({
      getPendingTasksForSession: refreshPending,
      buildReminder: (pendingTasks) => getCatalog(resolveLocale(ctx, config)).prompts.taskHardTurnReminder(pendingTasks),
      buildUserMessage: buildTurnReminderMessage,
      logger
    });

    ctx.on('agent/turn-stopping', guard.hookListener);
    const forget = sessionId => {
      observation.forget(sessionId);
      callTelemetry.cleanupSession(sessionId);
      guard.forgetSession(sessionId);
    };
    ctx.on('agent/disposed', ({agent}) => {
      const current = ctx.agents.get(agent.id);
      if (current && current !== agent) {
        if (current.session !== agent.session) callTelemetry.cleanupReplacedSession(agent.session);
        return;
      }
      forget(agent.id);
      owned.delete(agent.id);
    });
    ctx.on('workspace/session-stop', async request => {
      const ids = request?.sessionIds ?? [request?.sessionId];
      await Promise.all(ids.filter(Boolean).map(id => { forget(id); return release(id); }));
    });
    for (const name of SESSION_LIFECYCLE_EVENTS) {
      ctx.on(name, payload => {
        const id = resolveEventSessionId(payload);
        if (!id) return;
        if (name === 'session/disposed') {
          const current = ctx.agents.get(id);
          const session = payload?.session ?? payload;
          if (current && current.session !== session && typeof session?.snapshotEvents === 'function') {
            callTelemetry.cleanupReplacedSession(session);
            return;
          }
        }
        forget(id);
        if (name === 'session/disposed') owned.delete(id);
        else return release(id);
      });
    }

    provideOwned(ctx, 'sessionTeamworkSelfCheck', () => runtimeSelfCheck(ctx, callTelemetry, guard));
  }

  logger.debug?.('[dsh-session-teamwork] Plugin initialized.');
}

export const provide = ['callTelemetry', 'boardStore'];

export default {
  name,
  inject,
  provide,
  Config,
  apply,
  usageSectionText
};
