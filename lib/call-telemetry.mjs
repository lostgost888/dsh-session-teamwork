/**
 * DSH In-Memory Call Telemetry Ring Buffer
 *
 * Provides a bounded FIFO ring buffer for session_call telemetry,
 * workspace-scoped filtering, and session lifecycle cascade cleanup.
 * Pure in-memory data structure with zero disk I/O and zero external dependencies.
 */

import { normalizeWorkspace } from './workspace.mjs';
import { readHostService, readProperty } from './host-services.mjs';
import {
  isHumanReadableTitle,
  computeSessionShortId,
  resolveCanvasSessionDisplayTitle
} from './session-directory.mjs';
import { resolveLocale, getCatalog } from './locales/index.mjs';

const TEMPORARY_REPORT_BLOCK = 'REPORT_TARGET_ERROR';

/**
 * 内存环形调用记录缓冲区
 * 遵循确定性上限与 FIFO 淘汰机制，保证零磁盘 I/O 与受控内存占用。
 */
export class CallTelemetryRingBuffer {
  #reportSessions = new WeakMap();

  /**
   * @param {number} [capacity=200] 缓冲区最大容量，限制在 10 ~ 2000
   */
  constructor(capacity = 200) {
    const parsed = typeof capacity === 'number' && !Number.isNaN(capacity) ? Math.floor(capacity) : 200;
    this._capacity = Math.min(Math.max(parsed, 10), 2000);
    this._buffer = [];
    this._pendingTasks = [];
  }

  /**
   * 获取当前缓冲区最大容量
   * @returns {number}
   */
  capacity() {
    return this._capacity;
  }

  /**
   * 获取当前缓冲区已存条目数量
   * @returns {number}
   */
  size() {
    return this._buffer.length;
  }

  /**
   * 清空缓冲区全部条目
   */
  clear() {
    this._buffer = [];
    this._pendingTasks = [];
  }

  /**
   * 写入一条调用记录，满容时按 FIFO 弹出最旧条目
   *
   * @param {object} entry 调用条目原始字段
   * @returns {import('../types/call-telemetry.js').CallTelemetryRecord}
   */
  record(entry) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('[InvalidParameter] CallTelemetryRingBuffer.record: entry must be an object.');
    }

    const now = typeof entry.timestamp === 'number' && entry.timestamp > 0 ? entry.timestamp : Date.now();
    const id = typeof entry.id === 'string' && entry.id.trim()
      ? entry.id.trim()
      : `call-${now}-${Math.random().toString(36).slice(2, 8)}`;

    let snippet = typeof entry.messageSnippet === 'string' ? entry.messageSnippet : '';
    if (!snippet && typeof entry.messagePayload === 'string') {
      snippet = entry.messagePayload.replace(/[\r\n\t ]+/g, ' ').trim();
    }
    if (snippet.length > 120) {
      snippet = snippet.slice(0, 117) + '...';
    }

    let payload = typeof entry.messagePayload === 'string' ? entry.messagePayload : '';
    if (payload.length > 8192) {
      payload = payload.slice(0, 8189) + '...';
    }

    const record = {
      id: id.slice(0, 128),
      callerSessionId: String(entry.callerSessionId || 'unknown-caller').slice(0, 128),
      callerTitle: String(entry.callerTitle || 'Session').slice(0, 128),
      callerWorkspace: normalizeWorkspace(entry.callerWorkspace || ''),
      targetSessionId: String(entry.targetSessionId || 'unknown-target').slice(0, 128),
      targetTitle: String(entry.targetTitle || 'Session').slice(0, 128),
      targetWorkspace: normalizeWorkspace(entry.targetWorkspace || ''),
      callType: ['notice', 'task_soft', 'task_hard', 'task_report'].includes(entry.callType) ? entry.callType : 'task_soft',
      deliveryMode: ['steer', 'followup'].includes(entry.deliveryMode) ? entry.deliveryMode : 'followup',
      timestamp: now,
      durationMs: typeof entry.durationMs === 'number' && entry.durationMs >= 0 ? entry.durationMs : 0,
      contextPostIds: Array.isArray(entry.contextPostIds)
        ? entry.contextPostIds.map(String).map(s => s.trim()).filter(Boolean).slice(0, 50)
        : [],
      messageSnippet: snippet,
      messagePayload: payload,
      callerNonTopLevel: entry.callerNonTopLevel === true,
      targetNonTopLevel: entry.targetNonTopLevel === true,
      status: entry.status === 'settled' ? 'settled' : 'active'
    };

    if (this._buffer.length >= this._capacity) {
      this._buffer.shift();
    }
    this._buffer.push(record);

    // 追踪待办任务：义务只落在收件方身上（它欠一条回执），发起方不欠任何东西。
    // 结项严格先进先出：一次 task_report 落定同一发起方—接收方配对里最早入队的一条。
    const isTaskObligation = record.callType === 'task_soft' || record.callType === 'task_hard';
    if (isTaskObligation) {
      const task = {
        callId: record.id,
        callerSessionId: record.callerSessionId,
        callerTitle: record.callerTitle,
        targetSessionId: record.targetSessionId,
        callType: record.callType,
        ...(entry.pendingMessageId && { pendingMessageId: entry.pendingMessageId }),
        timestamp: record.timestamp
      };
      if (entry.callerSession && entry.targetSession) {
        this.#reportSessions.set(task, [new WeakRef(entry.callerSession), new WeakRef(entry.targetSession)]);
      }
      this._pendingTasks.push(task);
    } else if (record.callType === 'task_report') {
      // 回执由收件方发给发起方，因此配对方向是反的：记录的发起方等于待办的接收方。
      // 唯一配对由账本的 (sender, receiver) 匹配函数判定，这里是纯先进先出：回执取走
      // 配对里最早入队的一条，不论它是硬任务还是软任务。
      // 已提交、待发起方接收的汇报占住各自的任务，后续汇报顺延到下一条。
      const settled = this._pendingTasks.find((t) => !t.reportMessageId
        && this.matchesPair(t, record.callerSessionId, record.targetSessionId));
      if (settled && !settled.pendingMessageId) {
        if (entry.pendingMessageId) {
          // 入箱不等于收到：发起方消费这条汇报后才结案，撤销则恢复义务。
          settled.reportMessageId = entry.pendingMessageId;
          // 汇报已能送出，先前的阻塞原因作废；若被撤销，会重新核查通路。
          delete settled.blockedReason;
          const task = this._buffer.find(r => r.id === settled.callId);
          if (task) delete task.blockedReason;
          record.reportSettlement = 'submitted';
        } else {
          this.settleTask(settled);
          record.reportSettlement = 'settled';
        }
      } else {
        record.reportSettlement = 'unmatched';
        // 无在账任务可结：不报错（故事 6），但要留痕，否则中继场景的落空回执没法排查。
        this.lastUnmatchedReport = {
          callerSessionId: record.callerSessionId,
          targetSessionId: record.targetSessionId,
          timestamp: record.timestamp
        };
      }
    }

    return record;
  }

  /**
   * 按条件查询调用记录
   *
   * @param {import('../types/call-telemetry.js').CallTelemetryFilter} [filter]
   * @returns {import('../types/call-telemetry.js').CallTelemetryRecord[]}
   */
  query(filter = {}) {
    const {
      workspace,
      crossWorkspace = false,
      limit = 50,
      since,
      sessionId,
      status
    } = filter;

    const effectiveCrossWs = Boolean(crossWorkspace);
    const effectiveWs = workspace ? normalizeWorkspace(workspace) : '';
    const effectiveLimit = typeof limit === 'number' && limit > 0
      ? Math.min(limit, this._capacity)
      : 50;

    const matched = [];
    for (let i = 0; i < this._buffer.length; i++) {
      const rec = this._buffer[i];
      if (!effectiveCrossWs && effectiveWs) {
        if (rec.callerWorkspace !== effectiveWs && rec.targetWorkspace !== effectiveWs) {
          continue;
        }
      }
      if (typeof since === 'number' && since > 0) {
        if (rec.timestamp < since) {
          continue;
        }
      }
      if (sessionId) {
        const sid = String(sessionId).toLowerCase();
        if (rec.callerSessionId.toLowerCase() !== sid && rec.targetSessionId.toLowerCase() !== sid) {
          continue;
        }
      }
      if (status && rec.status !== status) {
        continue;
      }
      matched.push(rec);
    }

    return matched.slice(-effectiveLimit);
  }

  /**
   * 级联将指定会话涉及的所有调用标记为已落定 settled
   *
   * @param {string} sessionId 会话 ID
   * @returns {number} 受影响的记录数量
   */
  settleSession(sessionId) {
    if (!sessionId) return 0;
    const targetId = String(sessionId).toLowerCase();
    let affected = 0;
    for (let i = 0; i < this._buffer.length; i++) {
      const rec = this._buffer[i];
      if (rec.callerSessionId.toLowerCase() === targetId || rec.targetSessionId.toLowerCase() === targetId) {
        if (rec.status !== 'settled') {
          rec.status = 'settled';
          affected++;
        }
      }
    }
    return affected;
  }

  /**
   * 一条回执记录（发信方 sent 回执给收信方 receiver）是否能结掉某条在账待办。
   *
   * 待办登记在收件方身上：它欠发起方一条回执。回执方向恰好相反，所以匹配时把两端
   * 对调比较。抽取成单一判定，免得账本里散落几份手写的方向推导。
   *
   * @param {object} task 在账待办
   * @param {string} sender 回执的发起方会话 ID
   * @param {string} receiver 回执的接收方会话 ID
   * @returns {boolean}
   */
  matchesPair(task, sender, receiver) {
    return task.callerSessionId.toLowerCase() === String(receiver ?? '').toLowerCase()
      && task.targetSessionId.toLowerCase() === String(sender ?? '').toLowerCase();
  }

  /**
   * 查询指定会话欠着的未结待办。
   *
   * 义务由收件方承担：只有收件方欠回执，也只有它会被守卫追着要汇报；发起方只是在
   * 等结果，不承担任何回传义务。
   *
   * @param {string} sessionId 会话 ID
   * @returns {Array<object>} 未结待办列表
   */
  getPendingTasksForSession(sessionId) {
    if (!sessionId) return [];
    const norm = String(sessionId).trim().toLowerCase();
    return this._pendingTasks.filter(t => t.targetSessionId.toLowerCase() === norm);
  }

  settleTask(task) {
    this._pendingTasks.splice(this._pendingTasks.indexOf(task), 1);
    const record = this._buffer.find(r => r.id === task.callId);
    if (record) {
      record.status = 'settled';
      delete record.blockedReason;
    }
  }

  /**
   * 一条同伴消息在其收件会话被消费。
   * 任务消息被收件方消费后开始计义务；汇报消息被发起方消费后原任务结案。
   */
  consume(sessionId, messageId) {
    if (!messageId || !sessionId) return;
    const id = String(sessionId).toLowerCase();
    const task = this._pendingTasks.find(t => t.targetSessionId.toLowerCase() === id && t.pendingMessageId === messageId);
    if (task) delete task.pendingMessageId;
    const reported = this._pendingTasks.find(t => t.callerSessionId.toLowerCase() === id && t.reportMessageId === messageId);
    if (reported) this.settleTask(reported);
  }

  /**
   * 宿主撤销、或在未消费且未归队时落定了一条同伴消息。
   * 任务消息：未送达，任务以 reason 终结。汇报消息：发起方没有收到，恢复原义务，不自动重发。
   */
  discard(sessionId, messageId, reason = 'DELIVERY_CANCELLED') {
    if (!messageId || !sessionId) return;
    const id = String(sessionId).toLowerCase();
    const reported = this._pendingTasks.find(t => t.callerSessionId.toLowerCase() === id && t.reportMessageId === messageId);
    if (reported) {
      delete reported.reportMessageId;
      this.lastUndeliveredReport = { callerSessionId: reported.targetSessionId, targetSessionId: reported.callerSessionId,
        callId: reported.callId, reason, timestamp: Date.now() };
    }
    const index = this._pendingTasks.findIndex(t => t.targetSessionId.toLowerCase() === id && t.pendingMessageId === messageId);
    if (index < 0) return;
    const [task] = this._pendingTasks.splice(index, 1);
    const record = this._buffer.find(r => r.id === task.callId);
    if (record) { record.status = 'settled'; record.blockedReason = reason; }
  }

  // A report always settles the oldest task for this pair. While it is
  // blocked, chasing a later task could settle the wrong obligation.
  blockReports(sessionId, callerId, reason) {
    const core = id => id.trim().toLowerCase().replace(/^session-/, '');
    if (typeof callerId !== 'string' || !core(callerId)) return;
    const pending = this.getPendingTasksForSession(sessionId);
    const key = core(callerId);
    const ids = [...new Set(pending.map(t => core(t.callerSessionId)))];
    const matches = ids.includes(key) ? [key] : ids.filter(id => key.length >= 8 && id.startsWith(key));
    if (matches.length !== 1) return;
    const head = pending.find(t => core(t.callerSessionId) === matches[0] && !t.reportMessageId);
    if (!head || head.pendingMessageId) return;
    // A later transient failure cannot downgrade a denial into an auto-retry.
    if (reason === TEMPORARY_REPORT_BLOCK && head.blockedReason) return;
    this.#setReportBlock(head, reason);
  }

  #setReportBlock(task, reason) {
    const record = this._buffer.find(r => r.id === task.callId);
    if (reason) {
      task.blockedReason = reason;
      if (record) record.blockedReason = reason;
    } else {
      delete task.blockedReason;
      if (record) delete record.blockedReason;
    }
  }

  matchesReportSessions(task, sender, recipient) {
    const pair = this.#reportSessions.get(task);
    return !pair || Boolean(sender && recipient && pair[0].deref() === sender && pair[1].deref() === recipient);
  }

  refreshReportBlocks(sessionId, verify) {
    const reachable = new Map();
    // Recheck the FIFO head before reminder filtering hides its entire pair.
    for (const task of this.getPendingTasksForSession(sessionId)) {
      if (task.reportMessageId) continue;
      const caller = task.callerSessionId.toLowerCase();
      const isHead = !reachable.has(caller);
      if (isHead) reachable.set(caller, false);
      if (task.pendingMessageId || (task.blockedReason && task.blockedReason !== TEMPORARY_REPORT_BLOCK)) continue;
      // A withdrawn report may restore an earlier head. Its validated route
      // lets us recheck a transient block that was recorded on the former head.
      if (!isHead && (!reachable.get(caller) || task.blockedReason !== TEMPORARY_REPORT_BLOCK)) continue;
      const reason = verify(task);
      if (isHead) reachable.set(caller, !reason);
      if (reason || task.blockedReason) this.#setReportBlock(task, reason);
    }
  }

  getRemindableTasks(sessionId, claimed) {
    // 汇报已提交、等待发起方接收的任务不再催办。
    const tasks = this.getPendingTasksForSession(sessionId).filter(t => !t.reportMessageId);
    const blocked = new Set(tasks.filter(t => t.blockedReason).map(t => t.callerSessionId.toLowerCase()));
    return tasks.filter(t => {
      const key = t.callerSessionId.toLowerCase();
      if (t.pendingMessageId && !claimed?.has(t.pendingMessageId)) blocked.add(key);
      return !blocked.has(key);
    });
  }

  getPendingTaskReminder(targetSessionId, ctx, config) {
    const tasks = this.getRemindableTasks(targetSessionId);
    if (tasks.length === 0) return '';
    const locale = resolveLocale(ctx, config);
    return formatPendingTaskReminderText(tasks, locale);
  }

  cleanupReplacedSession(session) {
    if (!session) return;
    // A late disposal for an old instance must not touch the replacement's work.
    for (const task of [...this._pendingTasks]) {
      if (this.#reportSessions.get(task)?.some(ref => ref.deref() === session)) this.settleTask(task);
    }
  }

  cleanupSession(sessionId, action = 'settle') {
    if (!sessionId) return 0;
    const targetId = String(sessionId).toLowerCase();
    this._pendingTasks = this._pendingTasks.filter(
      t => t.callerSessionId.toLowerCase() !== targetId && t.targetSessionId.toLowerCase() !== targetId
    );
    if (action === 'purge' || action === 'delete') {
      const prevLen = this._buffer.length;
      this._buffer = this._buffer.filter(
        rec => rec.callerSessionId.toLowerCase() !== targetId && rec.targetSessionId.toLowerCase() !== targetId
      );
      return prevLen - this._buffer.length;
    }
    return this.settleSession(sessionId);
  }
}

const contextTelemetryMap = new WeakMap();
let defaultRingBuffer = null;

/**
 * 获取或按上下文解析 CallTelemetryRingBuffer 实例
 *
 * @param {any} ctxOrOptions Cordis 根上下文或配置对象
 * @param {any} [rawOptions] 备选配置对象
 * @returns {CallTelemetryRingBuffer}
 */
export function getCallTelemetry(ctxOrOptions, rawOptions) {
  if (ctxOrOptions instanceof CallTelemetryRingBuffer) {
    return ctxOrOptions;
  }
  const provided = readHostService(ctxOrOptions, 'callTelemetry');
  if (provided instanceof CallTelemetryRingBuffer) {
    return provided;
  }
  const options = (rawOptions || readProperty(ctxOrOptions, 'options') || ctxOrOptions || {});
  if (options.callTelemetry instanceof CallTelemetryRingBuffer) {
    return options.callTelemetry;
  }

  const ctx = readProperty(ctxOrOptions, 'ctx') || ctxOrOptions;
  if (ctx && typeof ctx === 'object') {
    const service = readHostService(ctx, 'callTelemetry');
    if (service instanceof CallTelemetryRingBuffer) return service;
    if (!contextTelemetryMap.has(ctx)) {
      contextTelemetryMap.set(ctx, new CallTelemetryRingBuffer(options.telemetryCapacity || 200));
    }
    return contextTelemetryMap.get(ctx);
  }

  if (!defaultRingBuffer) {
    defaultRingBuffer = new CallTelemetryRingBuffer(200);
  }
  return defaultRingBuffer;
}

export function formatPendingTaskReminderText(pendingTasks, locale = 'zh') {
  if (!Array.isArray(pendingTasks) || pendingTasks.length === 0) return '';
  const catalog = getCatalog(locale);
  if (typeof catalog.prompts?.taskReminder === 'function') {
    return catalog.prompts.taskReminder(pendingTasks);
  }
  return '';
}

export {
  isHumanReadableTitle,
  computeSessionShortId,
  resolveCanvasSessionDisplayTitle
};

/**
 * 动态按需桥接全景拓扑快照聚合逻辑，阻断与 Web 路由层的静态循环依赖。
 * 静态加载 call-telemetry.mjs 时不会触发 web-telemetry-route.mjs 及其业务数据源求值。
 *
 * @param {any} ctx Cordis 根上下文
 * @param {import('../types/call-telemetry.js').GetCanvasTelemetryOptions} [options]
 * @returns {Promise<import('../types/call-telemetry.js').CanvasTelemetrySnapshot>}
 */
export async function getCanvasTelemetry(ctx, options = {}) {
  const { getCanvasTelemetry: impl } = await import('./web-telemetry-route.mjs');
  return impl(ctx, options);
}
