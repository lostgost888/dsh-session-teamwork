/**
 * @module @lostgost/dsh-session-teamwork/session-call
 * 进程内会话单播通信契约与分发逻辑
 */

/** 单播呼叫意图类型：单向通知、通知任务、履约任务、任务汇报，取自运行时枚举单一来源 */
export type CallType = (typeof import('../lib/native-message-transport.mjs').CALL_TYPES)[number];

/** 两态分发模式：运行态 steer 引导，空闲态 followup 唤醒 */
export type DeliveryMode = 'steer' | 'followup';

/** 会话规范化状态 */
export type SessionStatus = 'running' | 'idle' | 'error';

/** 投递状态维度 */
export type DeliveryState = 'delivered' | 'enqueued' | 'failed' | 'unknown';

/** 物理执行确认状态维度：running 仅表示目标已消费本条消息 */
export type ExecutionState = 'running' | 'pending' | 'crashed' | 'unverified';

/** task_report 的结算状态：submitted 待发起方接收，settled 已结案，unmatched 无可结任务 */
export type ReportSettlement = 'submitted' | 'settled' | 'unmatched' | 'unrecorded';

/**
 * session_call 工具调用入参
 */
export interface SessionCallArgs {
  delivery_mode?: DeliveryMode | 'auto';
  /** 目标会话 Session ID，规范形态 session-<uuid>，裸 uuid 与其等价，支持精确匹配或至少 8 位唯一前缀，不支持通配符 */
  target_session_id: string;
  /** 任务指令、汇报或通知内容，最大 4000 字符 */
  message: string;
  /** 呼叫意图分类：'notice' | 'task_soft' | 'task_hard' | 'task_report'，默认为 'task_soft' */
  call_type?: CallType;
  /** 引用的公共黑板条目 ID 列表 */
  context_post_ids?: string[];
  /** 可选覆盖轻量握手等待毫秒数，默认 300 毫秒 */
  wait_ms?: number;
}

/**
 * session_call 执行结果
 */
export interface SessionCallResult {
  deliveryId?: string;
  /** 操作是否成功；fallbackPostId 非空只表示转存成功，不表示目标收到。 */
  success: boolean;
  /** 实际命中的目标会话 Session ID */
  targetSessionId?: string;
  /** 目标会话人类可读标题 */
  targetTitle?: string;
  /** 目标会话执行状态：'running' | 'idle' | 'error' */
  targetStatus?: SessionStatus;
  /** 投递状态 */
  deliveryState?: DeliveryState;
  /** 物理执行确认状态 */
  executionState?: ExecutionState;
  /** 仅 task_report：汇报的结算状态 */
  reportSettlement?: ReportSettlement;
  /** 本次采用的原生分发模式：'steer' | 'followup' */
  deliveryMode?: DeliveryMode;
  /** 呼叫意图类型 */
  callType?: CallType | string;
  /** 发起方会话 Session ID */
  callerSessionId?: string;
  /** 成功挂载关联的黑板条目 ID 列表 */
  contextPostIds?: string[];
  /** 目标异常时转存的黑板条目 ID */
  fallbackPostId?: string | null;
  /** 执行结果描述 */
  message?: string;
  /** 失败原因描述 */
  error?: string | { message?: string; code?: string; [key: string]: unknown } | null;
}

/**
 * 进程内 UserMessage 语义载荷结构
 */
export interface NativeUserMessage {
  /** 消息唯一全局 UUID */
  id: string;
  /** 发信角色，必须为 'user' 以便 LLM 执行循环正常消费 */
  role: 'user';
  /** 结构化消息内容块 */
  content: Array<{
    type: 'text';
    text: string;
  }>;
  /** 语义源标识 */
  source: {
    kind: 'plugin:dsh-session-teamwork' | 'plugin';
    plugin?: string;
    delivery?: 'peer' | 'guard';
    form: 'notice';
    summary: string;
  };
}

/**
 * 根据目标 Agent 运行状态分发消息
 * running 状态使用 steer，idle 状态使用 followup
 *
 * @param targetAgent 目标 Agent 运行时实例
 * @param userMessage 构造好的原生 DSH 消息载荷
 * @returns 实际触发的分发模式：'steer' | 'followup'
 * @throws 当目标 Agent 未提供有效的原生接收方法时抛出异常
 */
export declare function dispatchNativeMessage(
  targetAgent: any,
  userMessage: NativeUserMessage | any,
  mode?: DeliveryMode | 'auto'
): DeliveryMode;

/**
 * 执行 session_call 单播投递
 *
 * 校验规则与流程：
 * 1. 校验目标 Session ID，规范形态 session-<uuid> 与裸 uuid 等价，不支持通配符与自身调用，前缀至少 8 位且唯一
 * 2. 检索目标存活会话
 * 3. 根据目标状态分发，running 使用 steer，idle 使用 followup
 *
 * @param ctxOrOptions Cordis 根上下文或包裹参数对象
 * @param rawArgs session_call 入参
 * @param rawExec 工具执行上下文
 * @param rawOptions 扩展配置选项
 * @returns 单播调用结果 Promise
 */
export declare function executeSessionCall(
  ctxOrOptions: any,
  rawArgs?: SessionCallArgs,
  rawExec?: any,
  rawOptions?: any
): Promise<SessionCallResult>;

/**
 * buildTransportPayload 选项参数
 */
export interface TransportPayloadOptions {
  /** 发件人 Session ID */
  callerSessionId?: string;
  /** 发件人人类可读标题 */
  callerTitle?: string;
  /** 呼叫意图分类 */
  callType?: CallType | string;
  /** 关联黑板条目 ID 列表 */
  cleanPostIds?: string[];
}

/**
 * 构造客观传输层语义载荷 (Transport Semantic Header)
 *
 * @param rawMessage 原始正文
 * @param options 报头选项
 * @returns 注入客观报头后的完整消息载荷
 */
export declare function buildTransportPayload(
  rawMessage: string,
  options?: TransportPayloadOptions
): string;
/**
 * 清洗并去重关联黑板条目 ID 列表
 */
export declare function sanitizePostIds(postIds?: unknown): string[];
export declare function sanitizeContextPostIds(postIds?: unknown): string[];

export type { NativeUserMessageOptions } from '../lib/native-message-transport.js';

export declare function buildNativeUserMessage(options: import('../lib/native-message-transport.js').NativeUserMessageOptions): NativeUserMessage;
