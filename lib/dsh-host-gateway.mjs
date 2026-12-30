/**
 * DSH Host Gateway Module
 *
 * Encapsulates Cordis host service discovery, root agent creation,
 * model option inheritance/overrides, preset resolution, title event persistence,
 * and workspace attachment safeguards.
 */

import { registryView, sessionWorkspace, sameBinding, verifyBinding } from './workspace-identity.mjs';
import { isAbsoluteWorkspace, isSameWorkspace, resolveRootContext } from './workspace.mjs';
import { getArchivedSessionIds, resolveAgentsService } from './session-directory.mjs';
import { classifySession } from './session-eligibility.mjs';
import { readHostService, readProperty } from './host-services.mjs';

const noopLogger = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {}
});

/**
 * 解析日志服务实例
 *
 * @param {any} [ctx] Cordis 根上下文
 * @param {object} [options]
 * @returns {any}
 */
function resolveLogger(ctx, options = {}) {
  return (typeof ctx?.logger === 'function' ? ctx.logger('dsh-session-teamwork') : null)
    || (typeof ctx?.get === 'function' ? (typeof ctx.get('logger') === 'function' ? ctx.get('logger')('dsh-session-teamwork') : ctx.get('logger')) : null)
    || (options.logger || noopLogger);
}

/**
 * 解析 Cordis 宿主服务实例（多层回退探测）
 *
 * @param {any} ctx Cordis 上下文
 * @param {string} name 服务名称
 * @returns {any}
 */
export function resolveCordisService(ctx, name) {
  return readHostService(ctx, name);
}

/**
 * 解析根上下文中的 agents 服务实例，优先绑定 ctx.root 解耦作用域
 *
 * @param {any} ctx Cordis 上下文
 * @param {any} [exec] 执行上下文
 * @returns {any} agents 服务实例
 */
export function resolveRootAgentsService(ctx, exec) {
  const agents = readHostService(resolveRootContext(ctx), 'agents') || resolveAgentsService(ctx, exec);
  // The host ties AgentHandle ownership to the accessing fiber.
  return ctx?.get?.('agents', false) || agents;
}

/**
 * 解析宿主兜底模型配置 (ctx.agentDefaultModel)
 *
 * @param {any} ctx Cordis 上下文
 * @param {any} [logger] 日志服务
 * @returns {{ provider?: string, model?: string, reasoningEffort?: string }}
 */
export function resolveDefaultModelSelection(ctx, logger = noopLogger) {
  const defaultModelService = resolveCordisService(ctx, 'agentDefaultModel');

  if (defaultModelService) {
    if (typeof defaultModelService.currentSelection === 'function') {
      try {
        const sel = defaultModelService.currentSelection();
        if (sel && typeof sel === 'object') return { ...sel };
      } catch (err) {
        logger.debug?.(`[dsh-host-gateway] defaultModelService.currentSelection failed: ${err?.message || err}`);
      }
    }
    if (defaultModelService.selection && typeof defaultModelService.selection === 'object') {
      return { ...defaultModelService.selection };
    }
    if (defaultModelService.current && typeof defaultModelService.current === 'object') {
      return { ...defaultModelService.current };
    }
    if (typeof defaultModelService === 'object' && (defaultModelService.provider || defaultModelService.model)) {
      return { ...defaultModelService };
    }
  }
  return {};
}

/**
 * 解析调用方 Agent 的模型选项 (callerAgent.options)
 *
 * @param {any} callerAgent 调用方 Agent
 * @returns {Record<string, any>}
 */
export function resolveCallerAgentOptions(callerAgent) {
  if (!callerAgent) return {};
  if (typeof callerAgent.model?.current === 'function') return pickModelSelection(callerAgent.model.current());
  const base = {
    ...(callerAgent.options || {}),
    ...(callerAgent.agentOptions || {}),
    ...(callerAgent.session?.agentOptions || {})
  };
  if (callerAgent.provider && !base.provider) base.provider = callerAgent.provider;
  if (callerAgent.model && !base.model) base.model = callerAgent.model;
  if (callerAgent.reasoningEffort !== undefined && base.reasoningEffort === undefined) {
    base.reasoningEffort = callerAgent.reasoningEffort;
  }
  const session = callerAgent.session;
  const requestConfig = typeof session?.requestHeader === 'function'
    ? (session.requestHeader() || {}).config
    : undefined;
  if (requestConfig) {
    if (requestConfig.provider) base.provider = requestConfig.provider;
    if (requestConfig.model) base.model = requestConfig.model;
    if (requestConfig.reasoningEffort !== undefined) base.reasoningEffort = requestConfig.reasoningEffort;
  }
  return base;
}

/**
 * 解析同级会话的目标有效模型选项：
 * 继承 callerAgent.options -> 回退 ctx.agentDefaultModel -> 支持 args.model 覆写与 provider 解析
 *
 * @param {object} [params]
 * @param {any} [params.ctx] Cordis 上下文
 * @param {any} [params.callerAgent] 调用方 Agent
 * @param {string} [params.model] 覆写的模型规格 (支持 'provider/model', 'provider:model' 或纯 'model')
 * @param {string} [params.reasoningEffort] 可选覆写的推理强度
 * @returns {Record<string, any>}
 */
export function resolveEffectiveModel({ ctx, callerAgent, model, reasoningEffort } = {}) {
  const defaultSelection = resolveDefaultModelSelection(ctx);
  const callerOptions = resolveCallerAgentOptions(callerAgent);

  let provider = callerOptions.provider || defaultSelection.provider;
  let modelName = callerOptions.model || defaultSelection.model;
  let effort = callerOptions.reasoningEffort !== undefined
    ? callerOptions.reasoningEffort
    : defaultSelection.reasoningEffort;

  const otherOptions = { ...defaultSelection, ...callerOptions };
  delete otherOptions.provider;
  delete otherOptions.model;
  delete otherOptions.reasoningEffort;

  if (typeof model === 'string' && model.trim()) {
    const trimmed = model.trim();
    const delimMatch = trimmed.match(/^([^/:]+)[/:](.+)$/);
    if (delimMatch) {
      const explicitProvider = delimMatch[1].trim();
      const explicitModel = delimMatch[2].trim();
      if (explicitProvider) provider = explicitProvider;
      if (explicitModel) modelName = explicitModel;
    } else {
      modelName = trimmed;
    }

    if (reasoningEffort !== undefined) {
      effort = reasoningEffort;
    } else if (modelName !== callerOptions.model || provider !== callerOptions.provider) {
      effort = undefined;
    }
  } else if (reasoningEffort !== undefined) {
    effort = reasoningEffort;
  }

  const result = {
    ...otherOptions
  };
  if (provider !== undefined) result.provider = provider;
  if (modelName !== undefined) result.model = modelName;
  if (effort !== undefined) result.reasoningEffort = effort;

  return result;
}

/** 向后兼容别名 */
export const resolvePeerAgentOptions = resolveEffectiveModel;

/**
 * 从模型解析结果中挑出可落盘的 provider/model/reasoningEffort 三键
 *
 * resolveEffectiveModel 会平铺调用方其余选项，整体透传会把调用方 cwd/preset 带进目标会话。
 * 本投影只喂模型事件、selectForNextRequest 对齐与冷恢复的 agentOptions；
 * 创建路径的 createRootAgent 载荷不受影响，仍由创建方决定 cwd/preset。
 *
 * @param {any} source
 * @returns {{provider?: string, model?: string, reasoningEffort?: string}}
 */
function pickModelSelection(source) {
  const selection = {};
  if (source?.provider !== undefined) selection.provider = source.provider;
  if (source?.model !== undefined) selection.model = source.model;
  if (source?.reasoningEffort !== undefined) selection.reasoningEffort = source.reasoningEffort;
  return selection;
}

function sameSelection(actual, expected) {
  return actual?.provider === expected?.provider && actual?.model === expected?.model
    && actual?.reasoningEffort === expected?.reasoningEffort;
}

const sandboxRank = new Map([['read-only', 0], ['workspace-write', 1], ['danger-full-access', 2]]);

/**
 * 解析冷恢复所需的 agentOptions
 *
 * 宿主恢复 Agent 时只从 options.agentOptions 取 provider/model，缺省即为 undefined，
 * deployment persona 的 {{model}} 模板随即无值可填，装配失败的 Agent 还会常驻成坏实例。
 * 只要模型三键：resolveEffectiveModel 会平铺调用方其余选项，整体透传会把调用方的
 * cwd/preset 带进目标会话。model 解析不到时返回 undefined，
 * 让调用方整体省略 agentOptions，挂载门只有这一处。
 *
 * @param {object} [params]
 * @param {any} [params.ctx] Cordis 上下文
 * @param {any} [params.callerAgent] 调用方 Agent
 * @returns {{provider?: string, model?: string, reasoningEffort?: string} | undefined}
 */
export function resolveResumeAgentOptions({ ctx, callerAgent } = {}) {
  const selection = pickModelSelection(resolveEffectiveModel({ ctx, callerAgent }));
  // 只有 model 就位才算可生存：{{model}} 取的就是 agent.options.model，provider 单独存在仍装配失败
  return selection.model === undefined ? undefined : selection;
}

/**
 * 解析会话预设 (preset) 与 setup 组合钩子
 *
 * @param {object} [params]
 * @param {any} [params.ctx] Cordis 上下文
 * @param {any} [params.callerAgent] 调用方 Agent
 * @param {any} [params.args] 工具入参
 * @param {any} [params.options] 扩展选项
 * @param {any} [params.logger] 日志服务
 * @returns {Promise<{ presetId?: string, setup?: (agentCtx: any) => Promise<void> | void }>}
 */
export async function resolvePresetSetup({ ctx, callerAgent, args = {}, options = {}, logger = noopLogger } = {}) {
  const sessionController = resolveCordisService(ctx, 'sessionController');
  const agentPresets = resolveCordisService(ctx, 'agentPresets') || resolveCordisService(callerAgent?.ctx, 'agentPresets');

  let candidatePresetId = args.preset || options.preset;
  if (!candidatePresetId && callerAgent) {
    candidatePresetId = callerAgent.options?.preset
      || callerAgent.agentOptions?.preset
      || callerAgent.session?.metadata?.agentPreset
      || callerAgent.session?.header?.agentPreset
      || (agentPresets && typeof agentPresets.composedPreset === 'function' && callerAgent.ctx
          ? agentPresets.composedPreset(callerAgent.ctx)
          : undefined)
      || (sessionController?.agents && typeof sessionController.agents.presetForSession === 'function' && callerAgent.session
          ? sessionController.agents.presetForSession(callerAgent.session)
          : undefined);
  }

  let resolvedPresetId = candidatePresetId;
  let setupFn = null;

  if (sessionController?.agents && typeof sessionController.agents.composeAgent === 'function') {
    try {
      const composition = await sessionController.agents.composeAgent(candidatePresetId);
      if (composition) {
        if (composition.agentPreset) resolvedPresetId = composition.agentPreset;
        if (typeof composition.setup === 'function') {
          setupFn = composition.setup;
        }
      }
    } catch (err) {
      logger.debug?.(`[dsh-host-gateway] sessionController.agents.composeAgent failed: ${err?.message || err}`);
    }
  }

  if (!setupFn && agentPresets) {
    if (typeof agentPresets.resolve === 'function') {
      try {
        const resolved = await agentPresets.resolve(candidatePresetId);
        if (resolved?.id) {
          resolvedPresetId = resolved.id;
        }
      } catch (err) {
        logger.debug?.(`[dsh-host-gateway] agentPresets.resolve failed: ${err?.message || err}`);
      }
    }

    setupFn = async (agentCtx) => {
      if (sessionController?.agents && typeof sessionController.agents.installSelection === 'function') {
        try {
          sessionController.agents.installSelection(agentCtx);
        } catch (err) {
          logger.debug?.(`[dsh-host-gateway] sessionController.agents.installSelection failed: ${err?.message || err}`);
        }
      }
      if (typeof agentPresets.mount === 'function') {
        try {
          await agentPresets.mount(agentCtx, resolvedPresetId);
        } catch (err) {
          logger.debug?.(`[dsh-host-gateway] agentPresets.mount failed: ${err?.message || err}`);
        }
      } else if (typeof agentPresets.composeFrom === 'function' && callerAgent?.ctx) {
        try {
          agentPresets.composeFrom(agentCtx, callerAgent.ctx);
        } catch (err) {
          logger.debug?.(`[dsh-host-gateway] agentPresets.composeFrom failed: ${err?.message || err}`);
        }
      }
    };
  }

  const customSetup = typeof options.setup === 'function' ? options.setup : null;
  let finalSetup = setupFn;
  if (customSetup) {
    if (setupFn) {
      finalSetup = async (agentCtx) => {
        await setupFn(agentCtx);
        await customSetup(agentCtx);
      };
    } else {
      finalSetup = customSetup;
    }
  }

  return {
    presetId: resolvedPresetId,
    setup: finalSetup
  };
}

/** 向后兼容别名 */
export const resolvePeerPresetAndSetup = resolvePresetSetup;

/**
 * 根智能体创建与元数据防御性隔离
 *
 * @param {any} gatewayOrCtx
 * @param {object} [params]
 * @returns {Promise<any>}
 */
export async function createRootAgent(gatewayOrCtx, params) {
  if (gatewayOrCtx instanceof DshHostGateway) {
    return gatewayOrCtx.createRootAgent(params);
  }
  if (!params && gatewayOrCtx && (gatewayOrCtx.sessionId || gatewayOrCtx.agentsService)) {
    const gw = new DshHostGateway(gatewayOrCtx.ctx);
    return gw.createRootAgent(gatewayOrCtx);
  }
  const gw = new DshHostGateway(gatewayOrCtx);
  return gw.createRootAgent(params);
}

/**
 * 标题持久化事件流分发 (ADR-0017)
 *
 * @param {any} gatewayOrCtx
 * @param {any} targetAgent
 * @param {string} title
 * @returns {Promise<boolean>}
 */
export async function appendTitleEvent(gatewayOrCtx, targetAgent, title) {
  if (gatewayOrCtx instanceof DshHostGateway) {
    return gatewayOrCtx.appendTitleEvent(targetAgent, title);
  }
  const gw = new DshHostGateway(gatewayOrCtx);
  return gw.appendTitleEvent(targetAgent, title);
}

/**
 * 工作区归属挂载
 *
 * @param {any} gatewayOrCtx
 * @param {string} sessionId
 * @param {string} workspacePath
 * @returns {Promise<boolean>}
 */
export async function attachWorkspace(gatewayOrCtx, sessionId, workspacePath) {
  if (gatewayOrCtx instanceof DshHostGateway) {
    return gatewayOrCtx.attachWorkspace(sessionId, workspacePath);
  }
  const gw = new DshHostGateway(gatewayOrCtx);
  return gw.attachWorkspace(sessionId, workspacePath);
}

/**
 * DshHostGateway 宿主网关
 *
 * 统一封装与 Cordis 宿主体系交互的探测、适配与防御隔离逻辑：
 * 1. 宿主服务探测 (agents, agentDefaultModel, sessionController, agentPresets, sessionTitle, workspaceRegistry)
 * 2. 模型选项解析 (resolveEffectiveModel)
 * 3. 预设配置解析与 setup 组合 (resolvePresetSetup)
 * 4. 根智能体创建与元数据隔离 (createRootAgent)
 * 5. 标题持久化事件分发 (appendTitleEvent)
 * 6. 工作区挂载 (attachWorkspace)
 */
export class DshHostGateway {
  /**
   * @param {any} [ctx] Cordis 根上下文
   * @param {object} [options] 配置选项
   * @param {any} [options.logger] 日志服务
   */
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.options = options || {};
    this.logger = resolveLogger(ctx, this.options);
  }

  /**
   * 探测 Cordis 宿主服务
   *
   * @param {string} name 服务标识
   * @returns {any}
   */
  resolveService(name) {
    return resolveCordisService(this.ctx, name);
  }

  /**
   * 解析根级 Agents 服务
   *
   * @param {any} [exec]
   * @returns {any}
   */
  resolveRootAgentsService(exec) {
    return resolveRootAgentsService(this.ctx, exec);
  }

  /**
   * 解析目标有效模型配置
   *
   * @param {object} [params]
   * @returns {Record<string, any>}
   */
  resolveEffectiveModel(params = {}) {
    return resolveEffectiveModel({ ctx: this.ctx, ...params });
  }

  /** Authorize the exact local caller before creating or opening a writable Agent. */
  assertCaller(agents, callerAgent) {
    if (!callerAgent?.id || callerAgent.session?.id !== callerAgent.id || agents.get?.(callerAgent.id) !== callerAgent) {
      throw new Error('[PermissionDenied] An exact live caller session is required.');
    }
    const eligibility = classifySession(callerAgent.session.header);
    if (!eligibility.dispatchable) {
      throw new Error(`[PermissionDenied] Only a top-level caller may operate on peer sessions (${eligibility.reason}).`);
    }
    if (getArchivedSessionIds(this.ctx).has(callerAgent.id.toLowerCase())) throw new Error('[PermissionDenied] Caller session is archived.');
    return this.sessionAccess(callerAgent.session);
  }

  sessionAccess(session, provisional) {
    const workingDirectory = this.resolveService('workingDirectory');
    const cwd = workingDirectory?.get?.(session);
    const policy = this.resolveService('sandboxPolicy')?.resolve?.({ session });
    const approval = this.resolveService('approval');
    if (!isAbsoluteWorkspace(cwd) || !isAbsoluteWorkspace(session?.header?.cwd) || typeof workingDirectory?.host !== 'function'
      || workingDirectory.host(session) || !sandboxRank.has(policy?.mode)
      || !isAbsoluteWorkspace(policy?.workspaceRoot)) {
      throw new Error('[PermissionDenied] Local directory and sandbox policy could not be verified.');
    }
    const approvalMode = approval?.overrideOf?.(session) ?? approval?.config?.policy;
    if (!['ask', 'never'].includes(approvalMode)) throw new Error('[PermissionDenied] Approval policy unavailable.');
    const workspace = provisional ? verifyBinding(this.ctx, provisional) : sessionWorkspace(registryView(this.ctx), session.id, cwd);
    return { cwd, workspace, policy, approval: approvalMode };
  }

  assertWorkspaceAccess(callerAccess, workspace) {
    verifyBinding(this.ctx, workspace);
    if (callerAccess.workspace.key !== workspace.key && callerAccess.policy.mode !== 'danger-full-access') {
      throw new Error('[PermissionDenied] A restricted caller cannot dispatch to another workspace.');
    }
  }

  /** Fresh sessions may keep an existing approval restriction, never a wider policy. */
  preserveApprovalRestriction(caller, callerAgent, targetAgent, workspace) {
    const target = this.sessionAccess(targetAgent.session, workspace);
    if (caller.approval !== 'never' || target.approval === 'never') return;
    const presets = this.resolveService('permissionPresets');
    const name = presets?.current?.(callerAgent.session);
    const spec = name && name !== 'custom' && name !== 'auto' ? presets.resolve?.(name) : undefined;
    if (spec?.approval === 'never' && spec.sandbox === target.policy.mode && typeof presets.set === 'function') {
      presets.set(targetAgent.session, name);
    } else {
      this.resolveService('approval')?.setPolicy?.(targetAgent, 'never');
    }
  }

  assertTargetAccess(callerAccess, targetAgent, expectedCwd, provisional) {
    const target = this.sessionAccess(targetAgent.session, provisional);
    this.assertWorkspaceAccess(callerAccess, target.workspace);
    const sourcePolicy = callerAccess.policy;
    const targetPolicy = target.policy;
    const inSourceRoots = path => [sourcePolicy.workspaceRoot, ...(sourcePolicy.additionalWritableRoots ?? [])].some(root => isSameWorkspace(root, path));
    if (!isSameWorkspace(expectedCwd, target.cwd)
      || sandboxRank.get(targetPolicy.mode) > sandboxRank.get(sourcePolicy.mode)
      || (sourcePolicy.mode !== 'danger-full-access' && targetPolicy.mode === 'workspace-write'
        && ![targetPolicy.workspaceRoot, ...(targetPolicy.additionalWritableRoots ?? []), ...(target.workspace.roots ?? [])].every(inSourceRoots))
      || (callerAccess.approval === 'never' && target.approval !== 'never')) {
      throw new Error('[PermissionDenied] The target session would widen the caller’s sandbox or approval policy.');
    }
  }

  async validateRc2Model(source, signal) {
    signal?.throwIfAborted();
    const selection = pickModelSelection(source);
    const llm = this.resolveService('llm');
    try {
      if (!selection.provider || !selection.model || !await llm?.isModelInCatalog?.(selection.provider, selection.model)
        || typeof llm.resolveCallConfig !== 'function') throw new Error('No matching advertised model route.');
      await llm.resolveCallConfig(selection, signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error(`[ModelUnavailable] Cannot use the requested model or reasoning effort: ${error.message}`, { cause: error });
    }
    signal?.throwIfAborted();
    return selection;
  }

  async resolveRc2Preset(candidate) {
    const service = this.resolveService('agentPresets');
    try {
      const resolved = await service?.resolve?.(candidate);
      if (!resolved?.id || (candidate && resolved.id !== candidate) || resolved.broken
        || typeof service.mount !== 'function' || typeof service.composedPreset !== 'function') {
        throw new Error('The requested preset is unavailable or not mountable.');
      }
      // The stock Web controller also installs the host-owned model-switch notice listener.
      const controller = this.resolveService('sessionController')?.agents;
      const composition = await controller?.composeAgent?.(resolved.id);
      if (composition && (composition.agentPreset !== resolved.id || typeof composition.setup !== 'function')) {
        throw new Error('The host resolved a different preset composition.');
      }
      return {
        presetId: resolved.id,
        setup: async (agentCtx) => {
          try {
            if (composition) await composition.setup(agentCtx);
            else await service.mount(agentCtx, resolved.id);
            if (service.composedPreset(agentCtx) !== resolved.id) throw new Error('Preset readback did not match.');
          } catch (error) {
            throw new Error(`[PresetUnavailable] ${error.message}`, { cause: error });
          }
        }
      };
    } catch (error) {
      throw new Error(`[PresetUnavailable] ${error.message}`, { cause: error });
    }
  }

  async prepareRc2Creation({ callerAgent, args, signal }) {
    if (args.model != null && !/^[^\s/:]+\/\S+$/.test(args.model.trim())) {
      throw new Error('[InvalidParameter] session_create: model must use provider/model.');
    }
    const source = callerAgent.model?.current?.() ?? resolveDefaultModelSelection(this.ctx);
    let selection = pickModelSelection(source);
    if (args.model != null) {
      const [provider, ...rest] = args.model.trim().split('/');
      const model = rest.join('/');
      if (provider !== selection.provider || model !== selection.model) selection = { provider, model };
    }
    if (args.reasoning_effort != null) selection.reasoningEffort = args.reasoning_effort.trim();
    const agentOptions = await this.validateRc2Model(selection, signal);
    const presets = this.resolveService('agentPresets');
    const inherited = presets?.composedPreset?.(callerAgent.ctx)
      ?? presets?.presetForSession?.(callerAgent.session) ?? callerAgent.session.header?.agentPreset;
    return { agentOptions, ...await this.resolveRc2Preset(args.preset?.trim() || inherited) };
  }

  async prepareRc2Resume(observation, callerAccess, signal) {
    const projected = observation.projections?.values;
    if (!projected) throw new Error('[ResumeUnavailable] Target session projections could not be verified.');
    const cwd = projected.workingDirectory ?? observation.header.cwd;
    const workspace = sessionWorkspace(registryView(this.ctx), observation.header.id, cwd);
    this.assertWorkspaceAccess(callerAccess, workspace);
    const sandbox = this.resolveService('sandboxPolicy');
    const approval = this.resolveService('approval');
    // RC2's public projections are Wire views; sandbox and approval overrides are not guaranteed to be exposed there.
    const mode = observation.events?.findLast(event => event.type === 'sandbox/mode')?.data.mode ?? sandbox?.defaultMode;
    const approvalMode = observation.events?.findLast(event => event.type === 'approval/policy')?.data.policy ?? approval?.config?.policy;
    if ((mode && (!sandboxRank.has(mode) || sandboxRank.get(mode) > sandboxRank.get(callerAccess.policy.mode)))
      || (callerAccess.approval === 'never' && approvalMode !== 'never') || projected.workingDirectoryHost) {
      throw new Error('[PermissionDenied] Stored target permissions cannot be used by the caller.');
    }
    const candidate = projected.agentPreset ?? observation.header.agentPreset;
    const recorded = projected.modelSelection?.next ?? projected.modelSelection?.lastUsed;
    const agentOptions = await this.validateRc2Model(recorded ?? resolveDefaultModelSelection(this.ctx), signal);
    const preset = await this.resolveRc2Preset(candidate);
    const check = (agent, currentAccess) => {
      if (!sameBinding(callerAccess.workspace, currentAccess.workspace) || !sameBinding(workspace, this.sessionAccess(agent.session).workspace)) {
        throw new Error('[PermissionDenied] Workspace changed during recovery.');
      }
      this.assertTargetAccess(currentAccess, agent, cwd);
      if (!sameSelection(agent.model?.current?.(), agentOptions)) throw new Error('[ResumeUnavailable] Target model changed during recovery.');
      if (this.resolveService('agentPresets')?.composedPreset?.(agent.ctx) !== preset.presetId) throw new Error('[ResumeUnavailable] Target preset changed during recovery.');
    };
    const setup = async (agentCtx, agent) => {
      const recordedPreset = this.resolveService('agentPresets')?.presetForSession?.(agent.session) ?? agent.session.header.agentPreset;
      if (recordedPreset !== candidate) throw new Error('[ResumeUnavailable] Stored target preset changed during recovery.');
      await preset.setup(agentCtx);
    };
    const recheck = current => {
      if (!sameBinding(callerAccess.workspace, current.workspace) || !sameBinding(workspace, sessionWorkspace(registryView(this.ctx), observation.header.id, cwd))) {
        throw new Error('[PermissionDenied] Workspace changed before recovery.');
      }
      this.assertWorkspaceAccess(current, workspace);
    };
    return { agentOptions, setup, check, recheck };
  }

  /**
   * 解析预设与 setup 组合
   *
   * @param {object} [params]
   * @returns {Promise<{ presetId?: string, setup?: Function }>}
   */
  async resolvePresetSetup(params = {}) {
    return resolvePresetSetup({ ctx: this.ctx, logger: this.logger, ...params });
  }

  /**
   * 创建受控平级根智能体
   *
   * @param {object} params
   * @returns {Promise<any>}
   */
  async createRootAgent(params = {}) {
    const {
      sessionId,
      workspace,
      cwd,
      generation = 1,
      creatorSessionId,
      agentOptions = {},
      presetId,
      setup,
      agentsService: explicitAgentsService,
      exec,
      onCreateStarted,
      onCreated
    } = params;

    const agentsService = explicitAgentsService || this.resolveRootAgentsService(exec);
    if (!agentsService || typeof agentsService.create !== 'function') {
      throw new Error('[ServiceUnavailable] session_create: agents.create service is unavailable.');
    }

    const initial = this.assertCaller(agentsService, exec?.agent);
    this.assertWorkspaceAccess(initial, workspace);
    if (initial.policy.mode === 'read-only') throw new Error('[PermissionDenied] A writable caller is required.');
    const signal = exec?.signal;
    signal?.throwIfAborted();
    onCreateStarted?.(sessionId);
    const handle = await agentsService.create({
      sessionId, agentOptions, signal,
      meta: { cwd, agentPreset: presetId },
      setup: async (agentCtx, target) => {
        if (target?.id !== sessionId || target.session?.header?.id !== sessionId
          || !classifySession(target.session.header).dispatchable) {
          throw new Error('[TargetForbidden] Agent factory did not create the requested top-level session.');
        }
        await setup?.(agentCtx);
        const caller = this.assertCaller(agentsService, exec?.agent);
        this.assertWorkspaceAccess(caller, workspace);
        this.preserveApprovalRestriction(caller, exec.agent, target, workspace);
        this.assertTargetAccess(caller, target, cwd, workspace);
        if (typeof target.model?.select !== 'function' || typeof target.model.current !== 'function') {
          throw new Error('[ModelUnavailable] The target Agent provides no RC2 model selector.');
        }
        target.model.select(agentOptions);
        if (!sameSelection(target.model.current(), agentOptions)) throw new Error('[ModelUnavailable] Model selection readback did not match.');
      }
    });
    onCreated?.(handle);
    if (handle?.agent?.id !== sessionId || typeof handle.dispose !== 'function' || agentsService.get(sessionId) !== handle.agent) {
      throw new Error('[TargetForbidden] Invalid published AgentHandle.');
    }
    const target = handle.agent;
    this.assertTargetAccess(this.assertCaller(agentsService, exec?.agent), target, cwd, workspace);
    if (!sameSelection(target.model.current(), agentOptions)) throw new Error('[ModelUnavailable] Published Agent model selection did not match.');
    if (this.resolveService('agentPresets')?.composedPreset?.(target.ctx) !== presetId) throw new Error('[PresetUnavailable] Published Agent preset did not match.');
    target.generation = generation;
    target.session.metadata = { ...(target.session.metadata || {}), generation, creatorSessionId, origin: 'peer_created', agentPreset: presetId };
    return target;
  }

  /**
   * 写入 session/title 日志事件，确保标题在 Web GUI 和投影服务中即时持久化呈现 (ADR-0017)
   *
   * @param {any} targetAgent
   * @param {string} title
   * @returns {Promise<boolean>}
   */
  async appendTitleEvent(targetAgent, title) {
    if (!targetAgent || !title) return false;
    const targetSession = targetAgent.session || targetAgent;
    let titleAppended = false;

    const sessionTitleService = this.resolveService('sessionTitle');
    if (sessionTitleService && typeof sessionTitleService.rename === 'function') {
      try {
        await sessionTitleService.rename(targetSession, title);
        titleAppended = true;
      } catch (err) {
        this.logger.debug?.(`[dsh-host-gateway] sessionTitle.rename fallback to session.append: ${err?.message || err}`);
      }
    }

    if (!titleAppended && targetSession && typeof targetSession.append === 'function') {
      try {
        await targetSession.append('session/title', {
          title,
          messageSeqs: [],
          source: { kind: 'user' }
        });
        titleAppended = true;
      } catch (err) {
        this.logger.debug?.(`[dsh-host-gateway] session.append session/title ignored: ${err?.message || err}`);
      }
    }

    return titleAppended;
  }

  /**
   * 挂载工作区，确保在 Web GUI 归属当前工程
   *
   * @param {string} sessionId 会话标识
   * @param {string} workspacePath 工作区目录
   * @returns {Promise<boolean>}
   */
  async attachWorkspace(sessionId, workspace) {
    if (!sessionId || !workspace) return false;
    try {
      const view = registryView(this.ctx);
      if (typeof workspace === 'string') {
        if (view.modern) return false;
        workspace = sessionWorkspace(view, sessionId, workspace);
      }
      const { ws, path } = verifyBinding(this.ctx, workspace);
      await ws.attachSession(sessionId);
      const actual = sessionWorkspace(registryView(this.ctx), sessionId, path);
      return ws.sessionIds.includes(sessionId) && sameBinding(actual, workspace);
    } catch (error) {
      this.logger.debug?.(`[dsh-host-gateway] Workspace attachment failed: ${error.message}`);
      return false;
    }
  }
}
