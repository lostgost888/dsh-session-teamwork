/**
 * DSH Native Message Transport Module
 *
 * In-process communication transport layer:
 * - Generates unique message identifiers
 * - Sanitizes blackboard post references (Context Ref)
 * - Assembles objective transport semantic headers and standard UserMessage payloads
 * - Dispatches via status-aware native channels (steer / followup / send)
 * - Implements cross-session handshake call waiting primitives (waitForCausalExecution)
 * - Provides composite native dispatch and verification (dispatchAndVerifyNativeMessage)
 * - Encapsulates physical execution causal verification assertions (checkCausalRunning / checkCausalRunningFinal)
 */
import { randomUUID } from 'node:crypto';

// The native producer and its adapted relay belong to this bundle only.
export const PEER_SOURCE = 'plugin:dsh-session-teamwork';
export const RELAY_SOURCE = 'dsh-session-teamwork';

export function generateMessageId() {
  return randomUUID();
}

/**
 * 报头里每个呼叫类型的大写意图标记。模块私有：对外只暴露 `CALL_TYPES`，
 * 免得调用方把它误当成数组（它不是，`.join()` 会直接抛 TypeError）。
 */
const CALL_TYPE_INTENTS = Object.freeze({
  notice: 'NOTICE',
  task_soft: 'TASK_SOFT',
  task_hard: 'TASK_HARD',
  task_report: 'TASK_REPORT'
});

export const DEFAULT_BOOTSTRAP_CALLER_ID = 'root-session';

/**
 * The canonical call-type list, derived from the single source above. Input
 * validation, the tool JSON Schema and the type declarations all read the enum
 * from here so a new type cannot half-land (spec 0020: 类型枚举单一来源).
 */
export const CALL_TYPES = Object.freeze(Object.keys(CALL_TYPE_INTENTS));

/** Call type a call defaults to when the caller does not name one. */
export const DEFAULT_CALL_TYPE = 'task_soft';

/**
 * Validates a caller-supplied call type against the canonical enum.
 *
 * A retired or misspelled type is a parameter error, never a quiet substitution:
 * degrading it would publish a header the caller never asked for while the ledger
 * and the guard route on the real value (spec 0020: "不降级、不别名").
 *
 * @param {unknown} callType
 * @param {string} [context] caller name used in the error message
 * @returns {string} one of `CALL_TYPES`
 */
export function resolveCallType(callType, context = 'transport') {
  if (typeof callType !== 'string' || !CALL_TYPES.includes(callType)) {
    throw new Error(
      `[InvalidParameter] ${context}: invalid call_type "${callType}". Supported types: ${CALL_TYPES.join(', ')}.`
    );
  }
  return callType;
}

/**
 * 清洗并去重关联黑板条目 ID 列表
 *
 * @param {unknown} postIds 原始 ID 列表
 * @returns {string[]} 规范化剥离井号并去重后的 ID 列表
 */
export function sanitizeContextPostIds(postIds) {
  if (!Array.isArray(postIds)) return [];
  const result = [];
  const seen = new Set();
  for (const item of postIds) {
    if (item === null || item === undefined) continue;
    const str = String(item).trim();
    if (!str || str === '#') continue;
    const norm = str.replace(/^#+/, '');
    if (!norm) continue;
    if (!seen.has(norm)) {
      seen.add(norm);
      result.push(norm);
    }
  }
  return result;
}

/**
 * 清洗并去重关联黑板条目 ID 列表（向后兼容保留输入前缀）
 *
 * @param {unknown} postIds 原始 ID 列表
 * @returns {string[]}
 */
export function sanitizePostIds(postIds) {
  if (!Array.isArray(postIds)) return [];
  const result = [];
  const seen = new Set();
  for (const item of postIds) {
    if (item === null || item === undefined) continue;
    const str = String(item).trim();
    if (!str || str === '#') continue;
    const norm = str.replace(/^#+/, '');
    if (!norm) continue;
    if (!seen.has(norm)) {
      seen.add(norm);
      result.push(str);
    }
  }
  return result;
}

export function formatContextRefLine(postIds) {
  const valid = sanitizeContextPostIds(postIds);
  if (valid.length === 0) return '';
  const refs = valid.map(id => `#${id}`).join(', ');
  return `> Context Ref: ${refs}`;
}

/**
 * 构造客观传输层语义载荷 (Transport Semantic Header)
 *
 * 遵循 ADR-0006 与 ADR-0029 传输层报头规范：
 * 1. 首行注入发件人身份与呼叫类别客观报头：[From: <callerSessionId> (<callerTitle>) | CallType: <callType>]
 * 2. 若有关联条目引用，换行追加：> Context Ref: #post-xxx, #post-yyy
 * 3. 报头与正文以双换行符 \n\n 分隔，正文逐字保留，不注入任何引导性提示词。
 *
 * @param {string} rawMessage 原始正文
 * @param {object} [options] 报头选项
 * @param {string} [options.callerSessionId] 发件人 Session ID
 * @param {string} [options.callerTitle] 发件人标题
 * @param {string} [options.callType] 呼叫类别
 * @param {string[]} [options.contextPostIds] 关联黑板条目 ID 列表
 * @param {string[]} [options.cleanPostIds] 兼容别名
 * @returns {string} 注入客观报头后的完整消息载荷
 */
export function buildTransportPayload(rawMessage, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const callerSessionId = opts.callerSessionId;
  const callerTitle = opts.callerTitle;
  const callType = opts.callType;

  const rawCallerId = (typeof callerSessionId === 'string' ? callerSessionId : '').replace(/[\r\n]+/g, ' ').trim();
  const effectiveCallerId = rawCallerId || 'unknown-caller';

  const rawCallerTitle = (typeof callerTitle === 'string' ? callerTitle : '').replace(/[\r\n]+/g, ' ').trim();
  const effectiveCallerTitle = rawCallerTitle || 'Session';

  const normalizedCallType = resolveCallType(callType ?? DEFAULT_CALL_TYPE);

  let header = `[From: ${effectiveCallerId} (${effectiveCallerTitle}) | CallType: ${normalizedCallType}]`;

  const candidatePostIds = Array.isArray(opts.contextPostIds) && opts.contextPostIds.length > 0
    ? opts.contextPostIds
    : (opts.cleanPostIds || opts.contextPostIds);
  const refLine = formatContextRefLine(candidatePostIds);
  if (refLine) {
    header += `\n${refLine}`;
  }

  const messageText = typeof rawMessage === 'string'
    ? rawMessage
    : (rawMessage === null || rawMessage === undefined ? '' : String(rawMessage));
  return `${header}\n\n${messageText}`;
}

/**
 * 构造标准 DSH UserMessage 消息对象
 *
 * @param {object} options
 * @param {string} options.rawMessage 原始正文
 * @param {'notice' | 'session_create' | string} [options.form='notice'] 消息来源形式
 * @param {'peer' | 'guard'} [options.delivery='peer'] 单播与守卫共用 notice 入箱，须区分来源
 * @param {string} [options.callerSessionId] 发件人 Session ID
 * @param {string} [options.callerTitle] 发件人标题
 * @param {string} [options.callType] 呼叫类别
 * @param {string[]} [options.contextPostIds] 关联黑板条目 ID 列表
 * @param {() => string} [options.generateMessageId] 自定义 ID 生成器
 * @returns {object} 标准 DSH UserMessage 对象
 */
export function buildNativeUserMessage(options = {}) {
  const {
    rawMessage,
    form = 'notice',
    callerSessionId,
    callerTitle,
    callType,
    contextPostIds,
    generateMessageId: customIdGen
  } = options;

  const isBootstrap = form === 'session_create';
  // One rule for a missing type on every delivery path: the documented default. An
  // absent or unknown type is never echoed into a header, which is how a stale call
  // type once reached a peer.
  const effectiveCallType = resolveCallType(callType ?? DEFAULT_CALL_TYPE);
  const cleanTitle = typeof callerTitle === 'string' ? callerTitle.trim() : '';
  const effectiveTitle = cleanTitle || 'Session';
  const effectiveRaw = typeof rawMessage === 'string' ? rawMessage : (rawMessage == null ? '' : String(rawMessage));
  const shortPayload = effectiveRaw.replace(/[\r\n\t ]+/g, ' ').trim();

  let summary = '';
  let payloadText = '';

  if (isBootstrap) {
    summary = `[Peer Session Bootstrap] from ${effectiveTitle}: ${shortPayload}`;
    const cleanBootstrapCallerId = typeof callerSessionId === 'string' ? callerSessionId.trim() : '';
    payloadText = buildTransportPayload(effectiveRaw, {
      callerSessionId: cleanBootstrapCallerId || DEFAULT_BOOTSTRAP_CALLER_ID,
      callerTitle: effectiveTitle,
      callType: effectiveCallType,
      contextPostIds
    });
  } else {
    const intentStr = CALL_TYPE_INTENTS[effectiveCallType];
    summary = `[Cross-Session ${intentStr}] from ${effectiveTitle}: ${shortPayload}`;
    payloadText = buildTransportPayload(effectiveRaw, {
      callerSessionId,
      callerTitle: effectiveTitle,
      callType: effectiveCallType,
      contextPostIds
    });
  }

  if (summary.length > 120) {
    summary = summary.slice(0, 117) + '...';
  }

  const idGen = typeof customIdGen === 'function' ? customIdGen : generateMessageId;

  return {
    id: idGen(),
    role: 'user',
    content: [{ type: 'text', text: payloadText }],
    source: {
      kind: PEER_SOURCE,
      delivery: options.delivery ?? 'peer',
      form,
      summary
    }
  };
}

// AGY filters plugin:* as context even when the inbox carries a peer task.
// Adapt only this step's deliveries before admission. Never rewrite a request,
// historical record, human message or another producer's context.
export async function admitPeerMessages({ modelSelection, messages }, next) {
  const decision = await next();
  if (modelSelection?.provider !== 'antigravity' || decision.kind !== 'enter' || !messages.length) return decision;
  const claimed = new Set(messages);
  let changed = false;
  const admitted = decision.messages.map(message => {
    const source = message.source;
    if (!claimed.has(message) || message.role !== 'user' || source?.kind !== PEER_SOURCE) return message;
    const peer = source.delivery === 'peer' && (source.form === 'session_create' || source.form === 'notice');
    const guard = source.delivery === 'guard' && source.form === 'notice';
    if (!peer && !guard) return message;
    changed = true;
    return { ...message, source: { ...source, kind: RELAY_SOURCE, form: peer ? 'relay' : 'notice' } };
  });
  return changed ? { ...decision, messages: admitted } : decision;
}

/**
 * 基于目标 Agent 运行状态分发消息
 *
 * @param {object} targetAgent 目标 Agent 实例
 * @param {object} userMessage DSH 原生 UserMessage 对象
 * @returns {'steer' | 'followup'} 分发通道标识
 */
/**
 * 校验目标是否具备 DSH 原生 Agent 实例特征
 *
 * @param {any} target 待检查对象
 * @returns {boolean}
 */
export function isAgentInstance(target) {
  if (!target || typeof target !== 'object') return false;
  return (
    typeof target.followup === 'function' ||
    typeof target.steer === 'function' ||
    typeof target.send === 'function' ||
    Boolean(target.session && (typeof target.session.snapshotEvents === 'function' || Array.isArray(target.session.events)))
  );
}

export function dispatchNativeMessage(targetAgent, userMessage, mode = 'auto') {
  if (!targetAgent || typeof targetAgent !== 'object') {
    throw new Error('[InvalidParameter] dispatchNativeMessage: targetAgent must be a valid Agent instance.');
  }

  const rawStatus = targetAgent.status;
  const isRunning = rawStatus === 'running';

  if (mode === 'steer' && (!isRunning || typeof targetAgent.steer !== 'function')) {
    throw new Error('[DeliveryMode] steer requires a running peer with a steer channel.');
  }
  if (mode === 'followup' && typeof targetAgent.followup !== 'function') {
    throw new Error('[DeliveryMode] followup is unavailable.');
  }
  if (!['auto','steer','followup'].includes(mode)) throw new Error('[DeliveryMode] Invalid mode.');
  if (isRunning && mode !== 'followup') {
    if (typeof targetAgent.steer === 'function') {
      targetAgent.steer(userMessage);
      return 'steer';
    }
  }

  if (typeof targetAgent.followup === 'function') {
    targetAgent.followup(userMessage);
    return 'followup';
  } else if (typeof targetAgent.send === 'function') {
    targetAgent.send(userMessage, 'next-turn', true);
    return 'followup';
  }

  throw new Error(`[ServiceUnavailable] Target Agent [${targetAgent.id}] provides no native dispatch method (followup, steer, or send).`);
}

/**
 * 读取会话事件流快照
 *
 * 优先使用 snapshotEvents 投影；宿主未提供时退回原始 events 数组。
 *
 * @param {object} targetAgent 目标 Agent 实例
 * @returns {any[]} 事件数组，缺失时为只读空数组
 */
function snapshotSessionEvents(targetAgent) {
  if (typeof targetAgent?.session?.snapshotEvents === 'function') return targetAgent.session.snapshotEvents();
  return Array.isArray(targetAgent?.session?.events) ? targetAgent.session.events : [];
}

/** Whether the receiver already cancelled or dropped this message, possibly while it was being sent. */
export function isDeliveryDropped(targetAgent, messageId, fromIndex) {
  return getDeliveryDropCode(targetAgent, messageId, fromIndex) !== null;
}

export function getDeliveryDropCode(targetAgent, messageId, fromIndex) {
  return deliveryDropCode(inspectMessageExecution(snapshotSessionEvents(targetAgent).slice(fromIndex), messageId));
}

function deliveryDropCode({ dropped, endReason }) {
  if (!dropped || endReason === 'interrupted') return null;
  return endReason === 'blocked' ? 'DELIVERY_REJECTED' : 'DELIVERY_CANCELLED';
}

/** The next event position, without materializing the history when the host reports it. */
export function sessionEventCount(targetAgent) {
  const seq = targetAgent?.session?.seq;
  return Number.isSafeInteger(seq) ? seq : snapshotSessionEvents(targetAgent).length;
}

/** Exact RC2 receiver receipt: admitted user message or durable inbox insertion. */
export function hasNativeMessageReceipt(targetAgent, messageId, fromIndex = 0) {
  if (!messageId) return false;
  return isReceipt(snapshotSessionEvents(targetAgent).slice(fromIndex), messageId);
}

function isReceipt(events, messageId) {
  return events.some(event =>
    (event?.type === 'user/message' && event.data?.id === messageId)
    || (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => message?.id === messageId)));
}

/**
 * Read the events recorded from `fromIndex` on. Uses the host's asynchronous
 * history read where available; the synchronous snapshot is only a fallback.
 *
 * @param {object} targetAgent 目标 Agent 实例
 * @param {number} [fromIndex=0] 起始事件序号
 * @returns {Promise<any[]>}
 */
export async function readSessionEvents(targetAgent, fromIndex = 0) {
  const session = targetAgent?.session;
  if (typeof session?.readEvents === 'function') {
    try {
      const events = await session.readEvents(fromIndex);
      if (Array.isArray(events)) return events;
    } catch { /* fall back to the snapshot below */ }
  }
  return snapshotSessionEvents(targetAgent).slice(fromIndex);
}

/**
 * What the events say about one message. Consumption is its own `user/message`.
 * A claim is the splice that removes it from its queue without a cancellation,
 * so its position is followed through later splices. A turn may end with the
 * claim unused: returned to the queue head, or dropped (blocked, or failed
 * after step/start but before the message was recorded). Progress that belongs
 * to another message or an older turn is not evidence.
 *
 * @param {any[]} events 投递之后的事件
 * @param {string} messageId 本次消息 ID
 * @returns {{ consumed: boolean, returned?: boolean, dropped?: boolean, endReason?: string, error?: any }}
 */
export function inspectMessageExecution(events, messageId) {
  let received = false, consumed = false, returned = false, claimed = false, canceled = false;
  let queue, index, failure;
  for (const event of events) {
    const data = event?.data;
    if (event?.type === 'user/message' && data?.id === messageId) {
      // Taken up after all: an earlier failure that returned it no longer describes it.
      consumed = true;
      returned = claimed = canceled = false;
      failure = undefined;
    } else if (event?.type === 'agent/inbox/spliced' && !consumed) {
      const inserted = Array.isArray(data?.inserted) ? data.inserted : [];
      const removed = data?.removedCount ?? 0;
      const at = inserted.findIndex(message => message?.id === messageId);
      if (at >= 0) {
        // Replacing a queued message in place also re-inserts its ID; only a pure insertion returns a claim.
        returned = received && !canceled && removed === 0;
        received = true;
        claimed = canceled = false;
        queue = data.target;
        index = Number.isSafeInteger(data.start) ? data.start + at : undefined;
      } else if (index !== undefined && data?.target === queue && data.start <= index) {
        if (index < data.start + removed) {
          index = undefined;
          canceled = data.outcome === 'canceled';
          claimed = !canceled;
          returned = false;
          failure = undefined;
        } else index += inserted.length - removed;
      }
    } else if (event?.type === 'turn/end' && (consumed || returned || claimed)) {
      const reason = data?.reason;
      const ending = { endReason: reason?.kind ?? 'unknown', ...(reason?.kind === 'error' && { error: reason.error }) };
      if (!returned) return { consumed, ...(claimed && { dropped: true }), ...ending };
      // Still queued: a later turn may take it up, so keep reading.
      if (reason?.kind === 'error') failure = { returned, ...ending };
      returned = false;
    }
  }
  if (canceled) return { consumed, dropped: true, endReason: 'canceled' };
  return { consumed, ...failure };
}

/**
 * 采集目标会话的因果计数器
 *
 * @param {object} targetAgent 目标 Agent 实例
 * @returns {{ events: any[], turn: number, step: number, stepStartCount: number, turnEndCount: number }}
 */
export function extractCausalCounters(targetAgent) {
  const events = snapshotSessionEvents(targetAgent);
  const turn = typeof targetAgent?.phase?.turn === 'number' ? targetAgent.phase.turn : 0;
  const step = typeof targetAgent?.phase?.step === 'number' ? targetAgent.phase.step : 0;
  const stepStartCount = events.filter(e => e?.type === 'step/start').length;
  const turnEndCount = events.filter(e => e?.type === 'turn/end').length;
  return { events, turn, step, stepStartCount, turnEndCount };
}

/**
 * 校验目标会话是否达成物理执行因果确权
 *
 * @param {object} params
 * @param {object} params.statusRes 状态解析结果
 * @param {object} params.targetAgent 目标 Agent
 * @param {boolean} [params.initialTargetRunning=false] 初始运行状态
 * @param {number} [params.initialStepCount=0] 初始 step 计数值
 * @param {number} [params.initialStepStartCount=0] 初始 step/start 事件数
 * @returns {boolean}
 */
export function checkCausalRunning({
  statusRes,
  targetAgent,
  initialTargetRunning = false,
  initialStepCount = 0,
  initialStepStartCount = 0
} = {}) {
  if (statusRes?.status !== 'running') return false;
  if (!targetAgent?.phase) return true;

  const { step, stepStartCount } = extractCausalCounters(targetAgent);
  const isAdvancing = (step >= 1 && step > initialStepCount) || (stepStartCount > initialStepStartCount);
  return (!initialTargetRunning && step >= 1) || isAdvancing;
}

/**
 * 等待窗口期满时校验目标会话是否达成因果运行确权
 *
 * @param {object} params
 * @param {object} params.finalCheck 状态解析结果
 * @param {object} params.targetAgent 目标 Agent
 * @param {boolean} [params.initialTargetRunning=false] 初始运行状态
 * @param {number} [params.initialStepCount=0] 初始 step 计数值
 * @param {number} [params.initialStepStartCount=0] 初始 step/start 事件数
 * @param {number} [params.initialTurnCount=0] 初始 turn 计数值
 * @returns {boolean}
 */
export function checkCausalRunningFinal({
  finalCheck,
  targetAgent,
  initialTargetRunning = false,
  initialStepCount = 0,
  initialStepStartCount = 0,
  initialTurnCount = 0
} = {}) {
  if (finalCheck?.status !== 'running') return false;
  if (!targetAgent?.phase) return true;

  const { turn, step, stepStartCount } = extractCausalCounters(targetAgent);
  const isAdvancing = (step >= 1 && step > initialStepCount) ||
    (stepStartCount > initialStepStartCount) ||
    (turn > initialTurnCount);
  return (!initialTargetRunning && (step >= 1 || turn >= 1)) || isAdvancing;
}

/**
 * 提取并归一化会话错误结构
 *
 * @param {any} rawError 原始错误对象或字符串
 * @returns {{ category: string, code: string, message: string, details?: unknown }}
 */
export function classifyError(rawError) {
  if (!rawError) {
    return {
      category: 'RUNTIME',
      code: 'TURN_ERROR',
      message: 'Turn execution failed with error',
      details: null
    };
  }

  const msg = typeof rawError === 'object' && rawError !== null
    ? String(rawError.message || rawError.msg || '')
    : String(rawError);
  const rawCode = typeof rawError === 'object' && rawError !== null && rawError.code
    ? String(rawError.code)
    : '';
  const code = (rawCode === 'UNKNOWN' || rawCode === 'TURN_ERROR') ? '' : rawCode;

  if (
    /prompt variable|assembly|section "deployment:|template|renderPrompt|compilePrompt/i.test(msg) ||
    /ASSEMBLY/i.test(code)
  ) {
    return {
      category: 'ASSEMBLY',
      code: code || 'PROMPT_ASSEMBLY_ERROR',
      message: msg || 'Prompt template assembly failed',
      fatal: true,
      details: rawError
    };
  }

  if (/dispatch|followup|steer|send method/i.test(msg) || /DISPATCH/i.test(code)) {
    return {
      category: 'DISPATCH',
      code: code || 'DISPATCH_ERROR',
      message: msg || 'Dispatch method failed',
      fatal: true,
      details: rawError
    };
  }

  if (/PREFLIGHT|TARGET_IN_ERROR/i.test(code)) {
    return {
      category: 'PREFLIGHT',
      code: code || 'PREFLIGHT_TARGET_IN_ERROR',
      message: msg || 'Target session is in error state',
      fatal: true,
      details: rawError
    };
  }

  if (/TIMEOUT/i.test(code) || /timed out/i.test(msg)) {
    return {
      category: 'TIMEOUT',
      code: code || 'HANDSHAKE_TIMEOUT',
      message: msg || 'Handshake confirmation timed out',
      fatal: false,
      details: rawError
    };
  }

  return {
    category: 'RUNTIME',
    code: code || 'TURN_ERROR',
    message: msg || 'Turn execution failed with error',
    fatal: true,
    details: rawError
  };
}

/**
 * 基于 DSH 原生 phase 与 session.events 推导会话状态 (running | idle | error)
 *
 * 1. 若 agent.phase.kind 为 running 或 agent.status 为 running，判定为 running；
 * 2. 检查未捕获错误字段；
 * 3. 倒序扫描最新 turn/end 事件，若为 error 则分类返回；
 * 4. 正常结束则返回 idle；
 * 5. 无事件记录时返回 idle。
 *
 * @param {any} agent
 * @returns {{ status: 'running' | 'idle' | 'error', error: any | null }}
 */
export function resolveNativeSessionStatus(agent) {
  if (!agent) return { status: 'idle', error: null };

  try {
    if (agent.phase?.kind === 'running' || agent.status === 'running') {
      return { status: 'running', error: null };
    }

    const directError = agent.lastError || agent.session?.lastError || agent.error || agent.session?.error;
    if (directError && agent.status !== 'running' && agent.phase?.kind !== 'running') {
      return {
        status: 'error',
        error: classifyError(directError)
      };
    }

    const events = typeof agent.session?.snapshotEvents === 'function'
      ? agent.session.snapshotEvents()
      : (Array.isArray(agent.session?.events) ? agent.session.events : []);

    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev && typeof ev === 'object' && ev.type === 'turn/end') {
          const reason = ev.data?.reason || ev.payload?.reason;
          if (reason?.kind === 'error') {
            const rawError = reason.error;
            return {
              status: 'error',
              error: classifyError(rawError)
            };
          }
          // completed 或 aborted 等非 error 终态中断搜索
          break;
        }
      }
    }
  } catch {
    return { status: 'idle', error: null };
  }

  return { status: 'idle', error: null };
}

/**
 * 规约轻量握手等待时间毫秒数
 *
 * @param {any} rawWaitMs 原始入参 waitMs
 * @param {any} targetAgent 目标 Agent 实例
 * @returns {number} 钳制在 [0, 5000] 之间的整数毫秒数
 */
export function clampWaitMs(rawWaitMs, targetAgent) {
  if (typeof rawWaitMs !== 'number' || Number.isNaN(rawWaitMs)) {
    return (targetAgent?.phase || targetAgent?.session?.events) ? 300 : 0;
  }
  return Math.max(0, Math.min(5000, Math.floor(rawWaitMs)));
}

/**
 * Wait for evidence about one message on the same receiver instance. Only the
 * message's own consumption counts as running, and only an error ending the
 * turn that consumed it, or that took it and returned it unused, counts as a
 * failure. Running out of time is pending: neither a failure nor permission to
 * resubmit.
 */
async function waitForMessageExecution(targetAgent, messageId, { from, waitMs, resolve, pollIntervalMs, signal, pendingDeliveryState }) {
  const session = targetAgent?.session;
  const startTime = Date.now();
  while (true) {
    signal?.throwIfAborted();
    let fact;
    try {
      if (targetAgent.session !== session) throw new Error('receiver instance replaced');
      const events = waitMs > 0 ? await readSessionEvents(targetAgent, from) : snapshotSessionEvents(targetAgent).slice(from);
      if (targetAgent.session !== session) throw new Error('receiver instance replaced');
      fact = inspectMessageExecution(events, messageId);
    } catch {
      return { deliveryState: pendingDeliveryState, executionState: 'unverified', finalStatus: safeStatus(resolve, targetAgent), executionError: null };
    }
    const failure = messageExecutionFailure(fact, resolve, targetAgent);
    if (failure) return failure;
    if (fact.consumed) {
      return { deliveryState: 'delivered', executionState: 'running', finalStatus: safeStatus(resolve, targetAgent), executionError: null };
    }
    if (Date.now() - startTime >= waitMs) break;
    await new Promise(r => setTimeout(r, pollIntervalMs));
  }
  signal?.throwIfAborted();
  return {
    deliveryState: pendingDeliveryState,
    executionState: waitMs > 0 ? 'pending' : 'unverified',
    finalStatus: safeStatus(resolve, targetAgent),
    executionError: null
  };
}

function messageExecutionFailure(fact, resolve, targetAgent) {
  if (fact.endReason === 'error') {
    const executionError = { ...classifyError(fact.error), ...(fact.returned && { messageQueued: true }) };
    return { deliveryState: 'delivered', executionState: 'crashed', finalStatus: 'error', executionError };
  }
  const code = deliveryDropCode(fact);
  if (!code) return null;
  return { deliveryState: 'failed', executionState: 'unverified', finalStatus: safeStatus(resolve, targetAgent),
    executionError: { category: 'DELIVERY', code, message: `The target ended this delivery without using it (${fact.endReason})` } };
}

function safeStatus(resolve, targetAgent) {
  try { return resolve(targetAgent).status; } catch { return 'idle'; }
}

/**
 * 统一跨会话握手因果等待原语 (Handshake Call Wait Primitive)
 *
 * 在指定的等待窗口内轮询目标会话状态与因果计数器，精准判断执行状态。
 * 支持双重载入参：
 * 1. waitForCausalExecution(targetAgent, options)
 * 2. waitForCausalExecution(options)
 *
 * @param {object} targetAgentOrOptions 目标 Agent 实例或配置对象
 * @param {object} [maybeOptions] 配置对象
 * @returns {Promise<{
 *   deliveryState: 'delivered' | 'enqueued' | 'failed',
 *   executionState: 'running' | 'pending' | 'crashed' | 'unverified',
 *   finalStatus: 'running' | 'idle' | 'error',
 *   executionError: any
 * }>}
 */
export async function waitForCausalExecution(targetAgentOrOptions, maybeOptions) {
  // 重载判定：当首参存在且传入了第二参数 maybeOptions 时，或首参明显为 Agent 实例且无 options 包裹时视为位置重载
  const isPositional = Boolean(
    maybeOptions !== undefined ||
    (targetAgentOrOptions && !targetAgentOrOptions.targetAgent && (
      typeof targetAgentOrOptions.followup === 'function' ||
      typeof targetAgentOrOptions.steer === 'function' ||
      typeof targetAgentOrOptions.send === 'function' ||
      targetAgentOrOptions.session ||
      targetAgentOrOptions.phase
    ))
  );

  const options = isPositional
    ? (maybeOptions || {})
    : (targetAgentOrOptions || {});

  const targetAgent = isPositional
    ? targetAgentOrOptions
    : options.targetAgent;

  const waitMs = clampWaitMs(options.waitMs, targetAgent);

  const resolve = typeof options.resolveStatus === 'function'
    ? options.resolveStatus
    : resolveNativeSessionStatus;

  const initialTargetRunning = Boolean(options.initialTargetRunning);
  const counters = options.initialCounters || {};
  const initialStepCount = typeof options.initialStepCount === 'number' ? options.initialStepCount : (counters.step || 0);
  const initialStepStartCount = typeof options.initialStepStartCount === 'number' ? options.initialStepStartCount : (counters.stepStartCount || 0);
  const initialTurnCount = typeof options.initialTurnCount === 'number' ? options.initialTurnCount : (counters.turn || 0);
  const initialTurnEndCount = typeof options.initialTurnEndCount === 'number' ? options.initialTurnEndCount : (counters.turnEndCount || 0);
  const pollIntervalMs = typeof options.pollIntervalMs === 'number' ? options.pollIntervalMs : 15;
  options.signal?.throwIfAborted();

  if (options.messageId) {
    const from = Number.isSafeInteger(options.fromIndex) ? options.fromIndex : (counters.events?.length ?? 0);
    return waitForMessageExecution(targetAgent, options.messageId, { from, waitMs, resolve, pollIntervalMs,
      signal: options.signal, pendingDeliveryState: options.defaultDeliveryState ?? 'enqueued' });
  }

  if (waitMs <= 0) {
    const immediateCheck = resolve(targetAgent);
    const isCausallyRunning = !initialTargetRunning && immediateCheck.status === 'running';
    return {
      deliveryState: options.defaultDeliveryState !== undefined ? options.defaultDeliveryState : 'enqueued',
      executionState: isCausallyRunning ? 'running' : 'unverified',
      finalStatus: immediateCheck.status,
      executionError: null
    };
  }

  const startTime = Date.now();
  let deliveryState = 'enqueued';
  let executionState = 'pending';
  let finalStatus = 'idle';
  let executionError = null;

  while (Date.now() - startTime < waitMs) {
    options.signal?.throwIfAborted();
    try {
      const statusRes = resolve(targetAgent);
      // 只认派发后新增的 turn/end：派发前的历史错误不代表本次投递失败
      const { turnEndCount: currentTurnEndCount } = extractCausalCounters(targetAgent);

      if (statusRes.status === 'error' && currentTurnEndCount > initialTurnEndCount) {
        deliveryState = 'failed';
        executionState = 'crashed';
        executionError = statusRes.error;
        finalStatus = 'error';
        break;
      }

      const isCausallyRunning = checkCausalRunning({
        statusRes,
        targetAgent,
        initialTargetRunning,
        initialStepCount,
        initialStepStartCount
      });

      if (isCausallyRunning) {
        deliveryState = 'delivered';
        executionState = 'running';
        finalStatus = 'running';
        break;
      }
    } catch {
      break;
    }

    await new Promise(r => setTimeout(r, pollIntervalMs));
  }

  if (executionState !== 'crashed' && executionState !== 'running') {
    options.signal?.throwIfAborted();
    const finalCheck = resolve(targetAgent);
    const { turnEndCount: currentTurnEndCount } = extractCausalCounters(targetAgent);
    const isCausallyRunningFinal = checkCausalRunningFinal({
      finalCheck,
      targetAgent,
      initialTargetRunning,
      initialStepCount,
      initialStepStartCount,
      initialTurnCount
    });

    if (finalCheck.status === 'error' && currentTurnEndCount > initialTurnEndCount) {
      deliveryState = 'failed';
      executionState = 'crashed';
      executionError = finalCheck.error;
      finalStatus = 'error';
    } else if (isCausallyRunningFinal) {
      deliveryState = 'delivered';
      executionState = 'running';
      finalStatus = 'running';
    } else {
      deliveryState = 'enqueued';
      executionState = 'pending';
      finalStatus = finalCheck.status;
    }
  }

  return {
    deliveryState,
    executionState,
    finalStatus,
    executionError
  };
}

/**
 * 复合派发与握手因果验证原语 (Composite Native Dispatch and Handshake Verification)
 *
 * 原子装配消息、快照初始因果基线、原生通道派发并根据呼叫策略执行因果等待验证。
 * 支持双重载入参：
 * 1. dispatchAndVerifyNativeMessage(targetAgent, userMessage, options)
 * 2. dispatchAndVerifyNativeMessage(options)
 *
 * @param {object} targetAgentOrOptions 目标 Agent 实例或配置对象
 * @param {object} [maybeUserMessage] DSH 原生 UserMessage 对象
 * @param {object} [maybeOptions] 配置对象
 * @returns {Promise<{
 *   deliveryMode: 'steer' | 'followup',
 *   deliveryState: 'delivered' | 'enqueued' | 'failed',
 *   executionState: 'running' | 'pending' | 'crashed' | 'unverified',
 *   finalStatus: 'running' | 'idle' | 'error',
 *   executionError: any
 * }>}
 */
export async function dispatchAndVerifyNativeMessage(targetAgentOrOptions, maybeUserMessage, maybeOptions) {
  // 重载判定：优先检查是否传了 maybeUserMessage（位置参数传参），或 targetAgentOrOptions 具有 Agent 方法且不是单纯 options 对象
  const isPositional = Boolean(
    maybeUserMessage !== undefined ||
    (targetAgentOrOptions && !targetAgentOrOptions.targetAgent && !targetAgentOrOptions.userMessage && !targetAgentOrOptions.message && isAgentInstance(targetAgentOrOptions))
  );

  const options = isPositional
    ? (maybeOptions || {})
    : (targetAgentOrOptions || {});

  const targetAgent = isPositional
    ? targetAgentOrOptions
    : options.targetAgent;

  const userMessage = isPositional
    ? maybeUserMessage
    : (options.userMessage || options.message);

  const callType = options.callType || 'task_soft';
  const resolve = typeof options.resolveStatus === 'function'
    ? options.resolveStatus
    : resolveNativeSessionStatus;
  const pollIntervalMs = typeof options.pollIntervalMs === 'number' ? options.pollIntervalMs : 15;

  // 派发前快照因果基线，供等待原语判定增量推进
  options.signal?.throwIfAborted();
  // Without a message ID only session-level counters are available as evidence.
  const initialCounters = userMessage?.id ? undefined : extractCausalCounters(targetAgent);
  const initialTargetRunning = targetAgent?.status === 'running' || targetAgent?.phase?.kind === 'running';
  const initialEventCount = sessionEventCount(targetAgent);

  const startTime = Date.now();
  let deliveryMode = options.mode !== 'followup' && targetAgent?.status === 'running' && typeof targetAgent.steer === 'function' ? 'steer' : 'followup';
  let dispatchError;
  try {
    deliveryMode = dispatchNativeMessage(targetAgent, userMessage, options.mode);
  } catch (error) {
    if (!options.requireReceipt) throw error;
    dispatchError = error;
  }
  if (options.requireReceipt) {
    let received;
    try { received = hasNativeMessageReceipt(targetAgent, userMessage?.id, initialEventCount); }
    catch (error) { dispatchError ??= error; }
    if (!received) {
      throw Object.assign(new Error('Delivery is unknown: the receiver did not record this message ID. Do not resubmit automatically.', { cause: dispatchError }), { code: 'DELIVERY_UNKNOWN' });
    }
  }
  const durationMs = Date.now() - startTime;

  if (typeof options.onDispatched === 'function') {
    try {
      options.onDispatched({ deliveryMode, durationMs, targetAgent, userMessage, initialEventCount });
    } catch {}
  }

  if (callType === 'task_report' || callType === 'notice') {
    const immediateStatus = targetAgent?.status === 'running' ? 'running' : resolve(targetAgent).status;
    return {
      deliveryMode,
      deliveryState: 'delivered',
      executionState: 'unverified',
      finalStatus: immediateStatus,
      executionError: null
    };
  }

  // Progress in the old turn is not evidence that a queued message ran.
  const waitMs = initialTargetRunning && deliveryMode === 'followup' && options.mode === 'followup'
    ? 0 : clampWaitMs(options.waitMs, targetAgent);

  if (waitMs <= 0) {
    if (options.requireReceipt && userMessage?.id) {
      try {
        const fact = inspectMessageExecution(snapshotSessionEvents(targetAgent).slice(initialEventCount), userMessage.id);
        const failure = messageExecutionFailure(fact, resolve, targetAgent);
        if (failure) return { deliveryMode, ...failure };
      } catch { /* receipt is already known; a failed probe is not a failed send */ }
    }
    const immediateCheck = resolve(targetAgent);
    return {
      deliveryMode,
      deliveryState: options.requireReceipt ? 'delivered' : options.defaultDeliveryState || 'delivered',
      executionState: options.defaultDeliveryState === 'enqueued' ? 'pending' : 'unverified',
      finalStatus: immediateCheck.status,
      executionError: null
    };
  }

  let causalResult;
  try {
    causalResult = await waitForCausalExecution({
      targetAgent,
      waitMs,
      resolveStatus: resolve,
      initialTargetRunning,
      initialCounters,
      // Attribute execution to this message only, never to other progress on the target.
      messageId: userMessage?.id,
      fromIndex: initialEventCount,
      defaultDeliveryState: 'delivered',
      pollIntervalMs,
      signal: options.signal
    });
  } catch (error) {
    if (!options.requireReceipt) throw error;
    // Cancellation or a probe error after receipt must not turn an accepted message into a retry.
    causalResult = { executionState: 'unverified', finalStatus: 'idle', executionError: error };
  }

  return {
    deliveryMode,
    ...causalResult,
    ...(options.requireReceipt && causalResult.deliveryState !== 'failed' && { deliveryState: 'delivered' })
  };
}
