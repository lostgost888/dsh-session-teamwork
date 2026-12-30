/**
 * DSH Cross-Session Call Service
 *
 * In-process unicast dispatch with status-aware channel selection (steer/followup).
 */
import { SessionDirectory, isTopLevelIdentity, resolveNativeSessionStatus } from './session-directory.mjs';
import { DshHostGateway } from './dsh-host-gateway.mjs';
import { getCallTelemetry } from './call-telemetry.mjs';
import { taskPreflight } from './report-route.mjs';
import { currentTurn, trackable } from './turn-observation.mjs';
import { readHostService } from './host-services.mjs';
import { resolveMessages } from './locales/index.mjs';
import {
  CALL_TYPES,
  DEFAULT_CALL_TYPE,
  buildTransportPayload,
  buildNativeUserMessage,
  sanitizeContextPostIds,
  sanitizePostIds,
  dispatchNativeMessage,
  dispatchAndVerifyNativeMessage,
  getDeliveryDropCode
} from './native-message-transport.mjs';

export {
  buildTransportPayload,
  buildNativeUserMessage,
  sanitizeContextPostIds,
  sanitizePostIds,
  dispatchNativeMessage
};

const noopLogger = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {}
});

/**
 * 记录跨会话调用轨迹快照
 */
function recordCallTelemetrySnapshot(telemetryCtx, callMeta, dispatchMeta) {
  try {
    const ringBuffer = getCallTelemetry(telemetryCtx.ctx, telemetryCtx.options);
    if (!ringBuffer || typeof ringBuffer.record !== 'function') return;

    const directory = telemetryCtx.directory;
    const callerIdentity = callMeta.callerAgent ? directory.resolveIdentity(callMeta.callerAgent) : null;
    const targetIdentity = directory.resolveIdentity(callMeta.targetAgent);
    const callerNonTopLevel = !isTopLevelIdentity(callerIdentity);
    const targetNonTopLevel = !isTopLevelIdentity(targetIdentity);
    const rawMessage = callMeta.rawMessage;
    const shortPayload = (typeof rawMessage === 'string' ? rawMessage.replace(/[\r\n\t ]+/g, ' ').trim() : '');
    const messageSnippet = shortPayload.length > 120 ? shortPayload.slice(0, 117) + '...' : shortPayload;

    return ringBuffer.record({
      callerSessionId: callMeta.callerSessionId,
      callerSession: callMeta.callerAgent.session,
      callerTitle: callMeta.callerTitle,
      callerWorkspace: callerIdentity ? callerIdentity.workspace : '',
      targetSessionId: callMeta.targetAgent.id,
      targetSession: callMeta.targetAgent.session,
      targetTitle: callMeta.targetTitle,
      targetWorkspace: targetIdentity.workspace || '',
      callType: callMeta.callType,
      deliveryMode: dispatchMeta.mode,
      pendingMessageId: dispatchMeta.pendingMessageId,
      timestamp: Date.now() - (dispatchMeta.durationMs || 0),
      durationMs: dispatchMeta.durationMs || 0,
      contextPostIds: callMeta.cleanPostIds,
      messageSnippet,
      messagePayload: rawMessage,
      callerNonTopLevel,
      targetNonTopLevel,
      status: 'active'
    });
  } catch (telemetryErr) {
    telemetryCtx.logger?.debug?.(`[dsh-session-teamwork] Call telemetry recording failed: ${telemetryErr?.message || telemetryErr}`);
  }
}

/**
 * 执行 session_call 单播投递
 *
 * @param {any} ctxOrOptions Cordis 根上下文或包裹参数对象
 * @param {import('../types/session-call.js').SessionCallArgs} [rawArgs] session_call 入参
 * @param {any} [rawExec] 工具执行上下文，包含调用方 agent 实例
 * @param {any} [rawOptions] 扩展配置选项
 * @returns {Promise<import('../types/session-call.js').SessionCallResult>}
 */
export async function executeSessionCall(ctxOrOptions, rawArgs = {}, rawExec = {}, rawOptions = {}) {
  let ctx, args, exec, options;
  if (ctxOrOptions && Object.prototype.hasOwnProperty.call(ctxOrOptions, 'ctx')) {
    ctx = ctxOrOptions.ctx;
    args = ctxOrOptions.args !== undefined ? ctxOrOptions.args : {};
    exec = ctxOrOptions.exec || {};
    options = ctxOrOptions.options || ctxOrOptions;
  } else {
    ctx = ctxOrOptions;
    args = rawArgs !== undefined ? rawArgs : {};
    exec = rawExec || {};
    options = rawOptions || {};
  }

  const logger = (typeof ctx?.logger === 'function' ? ctx.logger('dsh-session-teamwork') : null)
    || (typeof ctx?.get === 'function' ? (typeof ctx.get('logger') === 'function' ? ctx.get('logger')('dsh-session-teamwork') : ctx.get('logger')) : null)
    || (options.logger || noopLogger);

  if (!args || typeof args !== 'object') {
    throw new Error('[InvalidParameter] session_call: arguments must be an object.');
  }

  const rawTarget = typeof args.target_session_id === 'string' ? args.target_session_id.trim() : '';
  if (!rawTarget) {
    throw new Error('[InvalidParameter] session_call: target_session_id is required.');
  }

  const rawMessage = typeof args.message === 'string' ? args.message : '';
  if (!rawMessage.trim()) {
    throw new Error('[InvalidParameter] session_call: non-empty message parameter is required.');
  }
  if (rawMessage.length > 4000) {
    throw new Error('[InvalidParameter] session_call: message exceeds maximum length of 4000 characters.');
  }

  if (args.call_type !== undefined) {
    if (typeof args.call_type !== 'string' || !CALL_TYPES.includes(args.call_type)) {
      throw new Error(`[InvalidParameter] session_call: invalid call_type "${args.call_type}". Supported types: ${CALL_TYPES.join(', ')}.`);
    }
  }
  const callType = args.call_type || DEFAULT_CALL_TYPE;
  const mode = args.delivery_mode ?? 'auto';
  if (!['auto','followup','steer'].includes(mode)) throw new Error('[InvalidParameter] session_call: invalid delivery_mode.');

  const callerAgent = exec?.agent;
  const callerSessionId = callerAgent?.id || 'unknown-caller';

  const directory = new SessionDirectory(ctx, { logger });
  const gateway = new DshHostGateway(ctx, { logger, retain: options.retain });
  const { targetAgent, targetTitle } = await directory.resolveTarget(rawTarget, {
    callerSessionId,
    callerAgent,
    exec,
    liveOnly: mode === 'steer',
    gateway
  });

  const agents = gateway.resolveRootAgentsService(exec);
  const sender = gateway.assertCaller(agents, callerAgent);
  const receiver = gateway.assertCaller(agents, targetAgent);
  if (sender.policy.mode === 'read-only') throw new Error('[PermissionDenied] A writable caller is required.');
  gateway.assertTargetAccess(sender, targetAgent, receiver.cwd);
  exec.signal?.throwIfAborted();
  const steering = mode === 'steer' || (mode === 'auto' && targetAgent.status === 'running' && typeof targetAgent.steer === 'function');
  const steerTurn = steering ? currentTurn(targetAgent) : undefined;
  if (mode === 'steer' && (!steerTurn || typeof targetAgent.steer !== 'function')) throw new Error('[DeliveryMode] No active steer channel.');
  if (mode === 'followup' && typeof targetAgent.followup !== 'function') throw new Error('[DeliveryMode] No followup channel.');
  if (mode === 'followup' && targetAgent.status === 'running' && (!options.observation || typeof ctx.on !== 'function' || !trackable(targetAgent.session))) {
    throw new Error('[DeliveryMode] Queued consumption cannot be verified.');
  }
  if (steering && ['task_soft','task_hard'].includes(callType) && getCallTelemetry(ctx, options)
      .getPendingTasksForSession(targetAgent.id).some(t => t.callerSessionId === callerSessionId && t.pendingMessageId)) {
    throw new Error('[DeliveryOrder] Earlier task not consumed. Use followup or wait for its report.');
  }
  const callerTitle = callerAgent
    ? directory.resolveDisplayTitle(callerAgent)
    : 'Session';

  const cleanPostIds = sanitizePostIds(args.context_post_ids);

  // 目标处于错误态时，汇报消息转存黑板，其他调用直接拦截
  const targetHealth = resolveNativeSessionStatus(targetAgent);

  if (targetHealth.status === 'error') {
    if (callType === 'task_report') {
      getCallTelemetry(ctx, options).blockReports(callerSessionId, targetAgent.id, 'REPORT_TARGET_ERROR');
      const boardStore = options.boardStore || readHostService(ctx, 'boardStore');
      let fallbackPostId = null;
      const messages = resolveMessages(ctx, options.config);
      if (boardStore && typeof boardStore.post === 'function') {
        try {
          const now = Date.now();
          const callerWs = sender.workspace.path;
          const bp = await boardStore.post({
            id: `post-${now}-${Math.random().toString(36).slice(2, 8)}`,
            topic: 'report:fallback',
            content: messages.reportContent(targetAgent.id, rawMessage),
            tags: ['report', 'fallback'],
            authorSessionId: callerSessionId,
            authorTitle: callerTitle,
            authorWorkspace: callerWs,
            ...(sender.workspace.id && { workspaceId: sender.workspace.id }),
            scope: callerWs,
            status: 'active',
            createdAt: new Date(now).toISOString(),
            createdAtMs: now,
            expiresAt: new Date(now + 3600000).toISOString(),
            expiresAtMs: now + 3600000,
            metadata: {
              targetSessionId: targetAgent.id,
              targetTitle,
              crashedError: targetHealth.error
            }
          });
          if (typeof bp?.id === 'string' && bp.id.trim()) {
            await boardStore.flushAtomic?.();
            fallbackPostId = bp.id;
          }
        } catch {
          logger.warn?.('[dsh-session-teamwork] Report fallback post failed.');
        }
      }
      return {
        success: fallbackPostId !== null,
        targetSessionId: targetAgent.id,
        targetTitle,
        targetStatus: 'error',
        deliveryMode: 'followup',
        callType: 'task_report',
        callerSessionId,
        contextPostIds: cleanPostIds,
        deliveryState: 'failed',
        executionState: 'unverified',
        fallbackPostId,
        ...(!fallbackPostId && { error: { code: 'REPORT_FALLBACK_FAILED', message: messages.reportFallback(null) } }),
        message: messages.reportFallback(fallbackPostId)
      };
    }

    return {
      success: false,
      targetSessionId: targetAgent.id,
      targetTitle,
      targetStatus: 'error',
      deliveryMode: 'followup',
      callType,
      callerSessionId,
      contextPostIds: cleanPostIds,
      deliveryState: 'failed',
      executionState: 'crashed',
      error: {
        category: 'PREFLIGHT',
        code: 'PREFLIGHT_TARGET_IN_ERROR',
        message: targetHealth.error?.message || 'Target session is in error state',
        details: targetHealth.error
      },
      message: `[Session] 目标会话处于错误异常状态，前置拒绝投递: ${targetHealth.error?.message || '未知错误'}`
    };
  }

  {
    const error = taskPreflight(callType, gateway, agents, callerAgent, targetAgent, options);
    if (error) return {
      success: false, targetSessionId: targetAgent.id, targetTitle, targetStatus: targetHealth.status,
      callerSessionId, callType, contextPostIds: cleanPostIds, deliveryState: 'failed',
      executionState: 'unverified', error, message: error.message
    };
  }

  const userMessage = buildNativeUserMessage({
    rawMessage,
    form: 'notice',
    callerSessionId,
    callerTitle,
    callType,
    contextPostIds: cleanPostIds
  });

  let deliveryMode = steering ? 'steer' : 'followup';
  let dispatchResult;
  let deliveryId;
  let recorded;
  let dropCode;
  try {
    dispatchResult = await dispatchAndVerifyNativeMessage(targetAgent, userMessage, {
      callType,
      mode,
      requireReceipt: true,
      signal: exec.signal,
      waitMs: args.wait_ms,
      defaultDeliveryState: 'enqueued',
      resolveStatus: resolveNativeSessionStatus,
      onDispatched: ({ deliveryMode: mode, durationMs, initialEventCount }) => {
        deliveryMode = mode;
        deliveryId = options.observation?.receipt(callerAgent, targetAgent, userMessage.id, initialEventCount, steerTurn);
        const consumed = targetAgent.session.snapshotEvents().slice(initialEventCount).some(e => e.type === 'user/message' && e.data?.id === userMessage.id);
        logger.debug?.(`[dsh-session-teamwork] Successfully dispatched native notice to ${targetAgent.id} via ${mode}`);
        recorded = recordCallTelemetrySnapshot(
          { ctx, options, logger, directory },
          { callerAgent, callerSessionId, callerTitle, targetAgent, targetTitle, callType, cleanPostIds, rawMessage },
          { mode, durationMs, pendingMessageId: consumed ? undefined : userMessage.id }
        );
        // An observer may cancel the message while it is being sent, before this entry existed.
        dropCode = !consumed && getDeliveryDropCode(targetAgent, userMessage.id, initialEventCount);
        if (dropCode) {
          getCallTelemetry(ctx, options)?.discard(targetAgent.id, userMessage.id, dropCode);
          options.observation?.discard(targetAgent, userMessage.id);
        }
      }
    });
    deliveryMode = dispatchResult.deliveryMode;
  } catch (dispatchErr) {
    const unknown = dispatchErr?.code === 'DELIVERY_UNKNOWN';
    const message = unknown ? resolveMessages(ctx, options.config).deliveryUnknown(targetAgent.id)
      : resolveMessages(ctx, options.config).dispatchFailure(dispatchErr?.message || String(dispatchErr));
    return {
      success: false,
      targetSessionId: targetAgent?.id || rawTarget,
      targetTitle,
      targetStatus: 'error',
      deliveryMode,
      callType,
      callerSessionId,
      contextPostIds: cleanPostIds,
      deliveryState: unknown ? 'unknown' : 'failed',
      executionState: unknown ? 'unverified' : 'crashed',
      error: { message: dispatchErr?.message || String(dispatchErr), code: unknown ? 'DELIVERY_UNKNOWN' : 'DISPATCH_ERROR' },
      message
    };
  }

  const deliveryState = dispatchResult.deliveryState;
  const executionState = dispatchResult.executionState;
  const finalTargetStatus = dispatchResult.finalStatus;
  const executionError = dispatchResult.executionError;

  if (executionState === 'crashed') {
    return {
      success: false,
      targetSessionId: targetAgent.id,
      targetTitle,
      targetStatus: 'error',
      deliveryMode,
      ...(deliveryId && { deliveryId }),
      callType,
      callerSessionId,
      contextPostIds: cleanPostIds,
      deliveryState: deliveryState,
      executionState: 'crashed',
      error: executionError,
      message: `[Session] 目标会话启动首帧发生崩溃: ${executionError?.message || '未知错误'}${executionError?.messageQueued ? '；本条消息仍在目标队列中，请勿重发' : ''}`
    };
  }

  const deliveryEnded = deliveryState === 'failed' && executionError?.category === 'DELIVERY';
  if (deliveryEnded || dropCode) {
    const code = deliveryEnded ? executionError.code : dropCode;
    getCallTelemetry(ctx, options)?.discard(targetAgent.id, userMessage.id, code);
    options.observation?.discard(targetAgent, userMessage.id);
    const message = resolveMessages(ctx, options.config).deliveryDropped(targetAgent.id, code);
    return {
      success: false, targetSessionId: targetAgent.id, targetTitle, targetStatus: finalTargetStatus, deliveryMode,
      ...(deliveryId && { deliveryId }), callType, callerSessionId, contextPostIds: cleanPostIds,
      deliveryState: 'failed', executionState: 'unverified',
      error: { category: 'DELIVERY', code, message }, message
    };
  }

  const reportSettlement = callType === 'task_report' ? (recorded?.reportSettlement ?? 'unrecorded') : undefined;
  return {
    success: true,
    targetSessionId: targetAgent.id,
    targetTitle,
    targetStatus: finalTargetStatus,
    deliveryMode,
    ...(deliveryId && { deliveryId }),
    callType,
    callerSessionId,
    contextPostIds: cleanPostIds,
    deliveryState,
    executionState,
    ...(reportSettlement && { reportSettlement }),
    message: resolveMessages(ctx, options?.config).sessionCallSuccess(targetAgent.id, deliveryMode, callType, executionState, deliveryState, reportSettlement)
  };
}
