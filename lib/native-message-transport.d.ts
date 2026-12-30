/**
 * @module @lostgost/dsh-session-teamwork/lib/native-message-transport
 * Declarations for native message transport primitives.
 */

export interface CallTypeIntents {
  readonly notice: string;
  readonly task_soft: string;
  readonly task_hard: string;
  readonly task_report: string;
}

export type CallTypeName = keyof CallTypeIntents;

/** 现役呼叫类型清单；报头意图标记映射是模块内部实现，不对外导出 */
export declare const CALL_TYPES: readonly CallTypeName[];
/** 缺省呼叫类型：所有入口（含 session_create）缺省时都用它 */
export declare const DEFAULT_CALL_TYPE: CallTypeName;
export declare const DEFAULT_BOOTSTRAP_CALLER_ID: string;
export declare const PEER_SOURCE: 'plugin:dsh-session-teamwork';
export declare const RELAY_SOURCE: 'dsh-session-teamwork';

/** 校验呼叫类型；枚举外取值抛 [InvalidParameter]，缺省由调用方补齐 */
export declare function resolveCallType(callType?: string, context?: string): CallTypeName;

export declare function generateMessageId(): string;

export declare function sanitizeContextPostIds(postIds?: unknown): string[];
export declare function sanitizePostIds(postIds?: unknown): string[];
export declare function formatContextRefLine(postIds?: unknown): string;

export interface TransportPayloadOptions {
  callerSessionId?: string;
  callerTitle?: string;
  callType?: string;
  contextPostIds?: string[];
  cleanPostIds?: string[];
}

export declare function buildTransportPayload(rawMessage: string, options?: TransportPayloadOptions): string;

export interface NativeUserMessageOptions {
  rawMessage?: string;
  form?: 'notice' | 'session_create' | string;
  delivery?: 'peer' | 'guard';
  callerSessionId?: string;
  callerTitle?: string;
  callType?: string;
  contextPostIds?: string[];
  generateMessageId?: () => string;
}

export interface NativeUserMessage {
  id: string;
  role: 'user';
  content: Array<{ type: 'text'; text: string }>;
  source: {
    kind: 'plugin:dsh-session-teamwork';
    delivery: 'peer' | 'guard';
    form: string;
    summary: string;
  };
}

export declare function buildNativeUserMessage(options: NativeUserMessageOptions): NativeUserMessage;

export declare function isAgentInstance(target: any): boolean;
export declare function dispatchNativeMessage(targetAgent: any, userMessage: NativeUserMessage, mode?: 'auto' | 'steer' | 'followup'): 'steer' | 'followup';
export declare function hasNativeMessageReceipt(targetAgent: any, messageId: string, fromIndex?: number): boolean;
export declare function isDeliveryDropped(targetAgent: any, messageId: string, fromIndex: number): boolean;
export declare function getDeliveryDropCode(targetAgent: any, messageId: string, fromIndex: number): 'DELIVERY_REJECTED' | 'DELIVERY_CANCELLED' | null;
export declare function sessionEventCount(targetAgent: any): number;
export declare function readSessionEvents(targetAgent: any, fromIndex?: number): Promise<any[]>;
export declare function inspectMessageExecution(events: readonly any[], messageId: string): { consumed: boolean; returned?: boolean; dropped?: boolean; endReason?: string; error?: unknown };

/**
 * 目标会话因果计数器快照
 */
export interface CausalCounters {
  /** 会话事件流快照 */
  events: any[];
  /** phase.turn 当前值 */
  turn: number;
  /** phase.step 当前值 */
  step: number;
  /** 事件流中 step/start 事件数量 */
  stepStartCount: number;
  /** 事件流中 turn/end 事件数量 */
  turnEndCount: number;
}

export declare function extractCausalCounters(targetAgent: any): CausalCounters;

/**
 * 轮询中因果确权断言入参
 */
export interface CausalRunningParams {
  statusRes: { status: string; error?: unknown };
  targetAgent: any;
  initialTargetRunning?: boolean;
  initialStepCount?: number;
  initialStepStartCount?: number;
}

/**
 * 窗口期满因果确权断言入参
 */
export interface CausalRunningFinalParams {
  finalCheck: { status: string; error?: unknown };
  targetAgent: any;
  initialTargetRunning?: boolean;
  initialStepCount?: number;
  initialStepStartCount?: number;
  initialTurnCount?: number;
}

export declare function checkCausalRunning(params: CausalRunningParams): boolean;
export declare function checkCausalRunningFinal(params: CausalRunningFinalParams): boolean;

export interface ClassifiedError {
  category: string;
  code: string;
  message: string;
  fatal?: boolean;
  details?: unknown;
}

export declare function classifyError(rawError: any): ClassifiedError;
export declare function resolveNativeSessionStatus(agent: any): {
  status: 'running' | 'idle' | 'error';
  error: ClassifiedError | null;
};
export declare function clampWaitMs(rawWaitMs: any, targetAgent: any): number;

/**
 * 因果执行等待原语入参
 */
export interface CausalWaitOptions {
  targetAgent?: any;
  /** 等待窗口毫秒数，0 表示零延时直采 */
  waitMs?: number;
  /** 状态解析函数，缺省回退原生三态推导 */
  resolveStatus?: (agent: any) => { status: string; error?: unknown };
  initialTargetRunning?: boolean;
  initialStepCount?: number;
  initialStepStartCount?: number;
  initialTurnCount?: number;
  initialTurnEndCount?: number;
  /** 初始因果计数器对象 */
  initialCounters?: Partial<CausalCounters>;
  /** 零等待或未推进时的默认投递状态（默认 'enqueued'） */
  defaultDeliveryState?: 'delivered' | 'enqueued' | 'failed';
  /** 给出时只认该消息在同一目标实例上的消费及其所在轮的结局 */
  messageId?: string;
  /** 消息判定的起始事件序号，缺省取 initialCounters.events 长度 */
  fromIndex?: number;
  /** 轮询间隔毫秒数 */
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface CausalWaitResult {
  deliveryState: 'delivered' | 'enqueued' | 'failed';
  executionState: 'running' | 'pending' | 'crashed' | 'unverified';
  finalStatus: 'running' | 'idle' | 'error';
  executionError: unknown;
}

export declare function waitForCausalExecution(
  targetAgentOrOptions?: any | CausalWaitOptions,
  maybeOptions?: CausalWaitOptions
): Promise<CausalWaitResult>;

export interface DispatchedEvent {
  initialEventCount: number;
  deliveryMode: 'steer' | 'followup';
  durationMs: number;
  targetAgent: any;
  userMessage: NativeUserMessage;
}

/**
 * 复合派发与因果验证原语入参
 */
export interface DispatchAndVerifyOptions {
  mode?: 'auto' | 'steer' | 'followup';
  targetAgent?: any;
  userMessage?: NativeUserMessage;
  message?: NativeUserMessage;
  callType?: 'notice' | 'task_soft' | 'task_hard' | 'task_report' | string;
  waitMs?: number;
  resolveStatus?: (agent: any) => { status: string; error?: unknown };
  pollIntervalMs?: number;
  signal?: AbortSignal;
  /** RC2: require a durable receiver event for this exact message before calling onDispatched. */
  requireReceipt?: boolean;
  /** 初始因果计数器对象 */
  initialCounters?: Partial<CausalCounters>;
  /** 默认投递状态 */
  defaultDeliveryState?: 'delivered' | 'enqueued' | 'failed';
  /** 派发完成后的事件回调 */
  onDispatched?: (event: DispatchedEvent) => void;
}

export interface DispatchAndVerifyResult extends CausalWaitResult {
  deliveryMode: 'steer' | 'followup';
}

export declare function dispatchAndVerifyNativeMessage(
  targetAgentOrOptions?: any | DispatchAndVerifyOptions,
  maybeUserMessage?: NativeUserMessage,
  maybeOptions?: DispatchAndVerifyOptions
): Promise<DispatchAndVerifyResult>;
