/**
 * DSH Native Tools Registry Module
 *
 * Encapsulates registration, schemas, dual-layer output rendering,
 * and dispatch execution for native collaboration tools:
 * - board_post, board_list, board_clear
 * - session_call, session_query, session_create, session_wait, session_read
 */

import { executeSessionCall } from './session-call.mjs';
import { CALL_TYPES, DEFAULT_CALL_TYPE } from './native-message-transport.mjs';
import { executeSessionQuery } from './session-directory.mjs';
import { DshHostGateway } from './dsh-host-gateway.mjs';
import { TurnObservation } from './turn-observation.mjs';
import { PeerSessionFactory } from './session-create.mjs';
import { derivesFrom } from './report-route.mjs';
import { resolveLocale, getCatalog, resolveMessages } from './locales/index.mjs';
import { BoardToolsAdapter } from './board-tools-adapter.mjs';

const noopLogger = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {}
});

function renderToolMessage(value, fallbackFn) {
  if (value?.message) return value.message + (value.deliveryId ? `\ndeliveryId: ${value.deliveryId}` : '');
  return typeof fallbackFn === 'function' ? fallbackFn() : '';
}

// RC2 hands raw JSON to an ordinary ToolDefinition. Check the primitive
// constraints used by these six definitions before any service is called.
function assertArguments({ name, parameters }, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`[InvalidParameter] ${name}: expected an object.`);
  }
  const extraKeys = Object.keys(args).filter(key => !Object.hasOwn(parameters.properties, key));
  if (extraKeys.length > 0) {
    throw new Error(`[InvalidParameter] ${name}: undeclared parameter(s) not allowed: ${extraKeys.join(', ')}.`);
  }
  for (const key of parameters.required ?? []) {
    if (!Object.hasOwn(args, key)) throw new Error(`[InvalidParameter] ${name}: missing ${key}.`);
  }
  for (const [key, value] of Object.entries(args)) {
    const field = parameters.properties[key];
    const valid = field.type === 'array' ? Array.isArray(value) && value.length <= field.maxItems
      && value.every(item => typeof item === 'string' && item.trim() && !(item.length > field.items.maxLength))
      : field.type === 'integer' ? Number.isInteger(value) && value >= field.minimum && value <= field.maximum
      : field.type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : typeof value === field.type && !(value.length < field.minLength || value.length > field.maxLength);
    if (!valid || (field.enum && !field.enum.includes(value))) throw new Error(`[InvalidParameter] ${name}: invalid ${key}.`);
  }
}

/**
 * 构造原生工具定义列表
 *
 * @param {any} ctx Cordis 根上下文
 * @param {object} options
 * @param {any} [options.boardStore] 黑板存储实例
 * @param {BoardToolsAdapter} [options.boardToolsAdapter] 黑板工具适配器实例
 * @param {any} [options.config] 插件配置
 * @param {any} [options.logger] 日志记录器
 * @returns {any[]}
 */
export function buildToolDefinitions(ctx, options = {}) {
  const { boardStore, config = {}, logger = noopLogger } = options;
  const boardToolsAdapter = options.boardToolsAdapter
    || (boardStore ? new BoardToolsAdapter(boardStore, { ctx, config, logger }) : null);
  const currentLocale = resolveLocale(ctx, config);
  const catalog = getCatalog(currentLocale);
  const observation = options.observation ?? new TurnObservation(ctx);

  const tools = [
    // 1. board_post
    {
      name: 'board_post',
      description: catalog.tools.board_post.description,
      isConcurrencySafe: () => false,
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: catalog.tools.board_post.parameters.topic
          },
          content: {
            type: 'string',
            minLength: 1,
            maxLength: 65536,
            description: catalog.tools.board_post.parameters.content
          },
          tags: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 32 },
            maxItems: 10,
            description: catalog.tools.board_post.parameters.tags
          },
          ttl: {
            type: 'integer',
            minimum: 0,
            maximum: 86400,
            default: 3600,
            description: catalog.tools.board_post.parameters.ttl
          },
          metadata: {
            type: 'object',
            description: catalog.tools.board_post.parameters.metadata
          }
        },
        required: ['topic', 'content'],
        additionalProperties: false
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            postId: { type: 'string' },
            topic: { type: 'string' },
            authorSessionId: { type: 'string' },
            createdAt: { type: 'string' },
            expiresAt: { type: 'string' },
            scope: { type: 'string' },
            message: { type: 'string' },
            error: { type: 'string' }
          },
          additionalProperties: false
        },
        render(_args, value) {
          return [{
            type: 'text',
            text: renderToolMessage(value, () => value?.success ? resolveMessages(ctx, config).boardPostSuccess(value?.postId) : resolveMessages(ctx, config).boardPostFailure(value?.error))
          }];
        }
      },
      execute: (args, exec) => {
        return boardToolsAdapter.executePost({ args, exec, ctx });
      }
    },

    // 2. board_list
    {
      name: 'board_list',
      description: catalog.tools.board_list.description,
      isConcurrencySafe: () => true,
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: catalog.tools.board_list.parameters.id
          },
          topic: {
            type: 'string',
            description: catalog.tools.board_list.parameters.topic
          },
          topic_prefix: {
            type: 'string',
            description: catalog.tools.board_list.parameters.topic_prefix
          },
          tag: {
            type: 'string',
            description: catalog.tools.board_list.parameters.tag
          },
          active_only: {
            type: 'boolean',
            default: true,
            description: catalog.tools.board_list.parameters.active_only
          },
          cross_workspace: {
            type: 'boolean',
            default: false,
            description: catalog.tools.board_list.parameters.cross_workspace
          },
          titles_only: {
            type: 'boolean',
            default: true,
            description: catalog.tools.board_list.parameters.titles_only
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 20,
            description: catalog.tools.board_list.parameters.limit
          }
        },
        additionalProperties: false
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            error: { type: 'string' },
            count: { type: 'number' },
            scope: { type: 'string' },
            titlesOnly: { type: 'boolean' },
            posts: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  topic: { type: 'string' },
                  content: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                  authorSessionId: { type: 'string' },
                  authorTitle: { type: 'string' },
                  authorWorkspace: { type: 'string' },
                  createdAt: { type: 'string' },
                  expiresAt: { type: 'string' },
                  status: { type: 'string' },
                  scope: { type: 'string' }
                },
                additionalProperties: true
              }
            }
          },
          additionalProperties: false
        },
        render(_args, value) {
          return [{
            type: 'text',
            text: JSON.stringify(value, null, 2)
          }];
        }
      },
      execute: (args, exec) => {
        return boardToolsAdapter.executeList({ args, exec, ctx });
      }
    },

    // 3. board_clear
    {
      name: 'board_clear',
      description: catalog.tools.board_clear.description,
      isConcurrencySafe: () => false,
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: catalog.tools.board_clear.parameters.id
          },
          topic: {
            type: 'string',
            description: catalog.tools.board_clear.parameters.topic
          },
          mode: {
            type: 'string',
            enum: ['dismiss', 'purge'],
            default: 'dismiss',
            description: catalog.tools.board_clear.parameters.mode
          }
        },
        additionalProperties: false
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            clearedCount: { type: 'number' },
            action: { type: 'string' },
            message: { type: 'string' },
            error: { type: 'string' }
          },
          additionalProperties: false
        },
        render(_args, value) {
          return [{
            type: 'text',
            text: renderToolMessage(value, () => value?.success ? resolveMessages(ctx, config).boardClearSuccess(value?.clearedCount, value?.action) : resolveMessages(ctx, config).boardClearFailure(value?.error))
          }];
        }
      },
      execute: (args, exec) => {
        return boardToolsAdapter.executeClear({ args, exec, ctx });
      }
    },

    // 4. session_call
    {
      name: 'session_call',
      description: catalog.tools.session_call.description,
      isConcurrencySafe: () => false,
      parameters: {
        type: 'object',
        properties: {
          target_session_id: {
            type: 'string',
            minLength: 8,
            maxLength: 128,
            description: catalog.tools.session_call.parameters.target_session_id
          },
          message: {
            type: 'string',
            minLength: 1,
            maxLength: 4000,
            description: catalog.tools.session_call.parameters.message
          },
          delivery_mode: { type:'string', enum:['auto','followup','steer'], default:'auto', description:catalog.tools.session_call.parameters.delivery_mode },
          call_type: {
            type: 'string',
            enum: [...CALL_TYPES],
            default: DEFAULT_CALL_TYPE,
            description: catalog.tools.session_call.parameters.call_type
          },
          context_post_ids: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 5,
            description: catalog.tools.session_call.parameters.context_post_ids
          },
          wait_ms: {
            type: 'integer',
            minimum: 0,
            maximum: 5000,
            description: catalog.tools.session_call.parameters.wait_ms
          }
        },
        required: ['target_session_id', 'message'],
        additionalProperties: false
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            targetSessionId: { type: 'string' },
            targetTitle: { type: 'string' },
            targetStatus: { type: 'string' },
            deliveryMode: { type: 'string' },
            deliveryId: { type:'string' },
            callType: { type: 'string' },
            callerSessionId: { type: 'string' },
            fallbackPostId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            contextPostIds: {
              type: 'array',
              items: { type: 'string' }
            },
            deliveryState: { type: 'string' },
            executionState: { type: 'string' },
            reportSettlement: { type: 'string', enum: ['submitted', 'settled', 'unmatched', 'unrecorded'] },
            message: { type: 'string' },
            error: {
              oneOf: [
                { type: 'string' },
                { type: 'object' },
                { type: 'null' }
              ]
            }
          },
          additionalProperties: false
        },
        render(_args, value) {
          const err = typeof value?.error === 'object' && value?.error !== null ? (value.error.message || JSON.stringify(value.error)) : value?.error;
          return [{
            type: 'text',
            text: renderToolMessage(value, () => value?.success ? resolveMessages(ctx, config).sessionCallSuccess(value?.targetSessionId, value?.deliveryMode, value?.callType, value?.executionState, value?.deliveryState, value?.reportSettlement) : resolveMessages(ctx, config).sessionCallFailure(err))
          }];
        }
      },
      execute: async (args, exec) => {
        return executeSessionCall({ ctx, args, exec, options: { logger, config, boardStore, reportTool, retain: options.retain, observation } });
      }
    },

    // 5. session_query
    {
      name: 'session_query',
      description: catalog.tools.session_query.description,
      isConcurrencySafe: () => true,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: catalog.tools.session_query.parameters.query
          },
          cwd: { type:'string', minLength:1, description:catalog.tools.session_query.parameters.cwd },
          include_turns: { type:'boolean', default:false, description:catalog.tools.session_query.parameters.include_turns },
          running_only: {
            type: 'boolean',
            default: false,
            description: catalog.tools.session_query.parameters.running_only
          },
          cross_workspace: {
            type: 'boolean',
            default: false,
            description: catalog.tools.session_query.parameters.cross_workspace
          },
          top_level_only: {
            type: 'boolean',
            default: true,
            description: catalog.tools.session_query.parameters.top_level_only
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 50,
            description: catalog.tools.session_query.parameters.limit
          }
        },
        additionalProperties: false
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            count: { type: 'integer' },
            totalCount: { type: 'integer' },
            activeCount: { type: 'integer' },
            idleCount: { type: 'integer' },
            errorCount: { type: 'integer' },
            scope: { type: 'string' },
            sessions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  sessionId: { type: 'string' },
                  title: { type: 'string' },
                  status: { type: 'string', enum: ['running', 'idle', 'error'] },
                  error: {
                    oneOf: [
                      { type: 'object' },
                      { type: 'string' },
                      { type: 'null' }
                    ]
                  },
                  workspace: { type: 'string' },
                  workspaceId: { type: 'string' },
                  turns: { type:'integer' },
                  turn: { type:'integer' },
                  cwd: { type: 'string' },
                  dispatchable: { type: 'boolean' },
                  notDispatchableReason: { type: 'string' },
                  isCurrent: { type: 'boolean' }
                },
                required: ['sessionId', 'title', 'status', 'workspace', 'isCurrent']
              }
            }
          },
          required: ['totalCount', 'activeCount', 'idleCount', 'sessions']
        },
        render(_args, value) {
          const sessions = Array.isArray(value?.sessions) ? value.sessions : [];
          const total = typeof value?.totalCount === 'number' ? value.totalCount : sessions.length;
          const active = typeof value?.activeCount === 'number' ? value.activeCount : sessions.filter(s => s.status === 'running').length;
          const idle = typeof value?.idleCount === 'number' ? value.idleCount : sessions.filter(s => s.status === 'idle').length;

          const counts = { total, active, idle };
          const msg = resolveMessages(ctx, config);
          if (sessions.length === 0) {
            return [{
              type: 'text',
              text: msg.sessionQueryEmpty(counts)
            }];
          }

          return [{
            type: 'text',
            text: msg.sessionQueryOverview(sessions, counts)
          }];
        }
      },
      execute: async (args, exec) => {
        return executeSessionQuery({ ctx, args, exec });
      }
    },

    // 6. session_create
    {
      name: 'session_create',
      description: catalog.tools.session_create.description,
      isConcurrencySafe: () => false,
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 60,
            description: catalog.tools.session_create.parameters.title
          },
          initial_message: {
            type: 'string',
            maxLength: 4000,
            description: catalog.tools.session_create.parameters.initial_message
          },
          call_type: {
            type: 'string',
            enum: [...CALL_TYPES],
            default: DEFAULT_CALL_TYPE,
            description: catalog.tools.session_create.parameters.call_type
          },
          context_post_ids: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 5,
            description: catalog.tools.session_create.parameters.context_post_ids
          },
          model: {
            type: 'string',
            description: catalog.tools.session_create.parameters.model
          },
          reasoning_effort: {
            type: 'string',
            description: catalog.tools.session_create.parameters.reasoning_effort
          },
          preset: {
            type: 'string',
            description: catalog.tools.session_create.parameters.preset
          },
          workspace: {
            type: 'string',
            description: catalog.tools.session_create.parameters.workspace
          },
          wait_ms: {
            type: 'integer',
            minimum: 0,
            maximum: 5000,
            description: catalog.tools.session_create.parameters.wait_ms
          }
        },
        additionalProperties: false
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            sessionId: { type: 'string' },
            title: { type: 'string' },
            workspace: { type: 'string' },
            workspaceId: { type: 'string' },
            deliveryId: { type:'string' },
            status: { type: 'string' },
            generation: { type: 'number' },
            bootstrapPostId: {
              oneOf: [
                { type: 'string' },
                { type: 'null' }
              ]
            },
            contextPostIds: {
              type: 'array',
              items: { type: 'string' }
            },
            deliveryState: { type: 'string' },
            executionState: { type: 'string' },
            error: {
              oneOf: [
                { type: 'string' },
                { type: 'object' },
                { type: 'null' }
              ]
            },
            message: { type: 'string' }
          },
          additionalProperties: false
        },
        render(_args, value) {
          const err = typeof value?.error === 'object' && value?.error !== null ? (value.error.message || JSON.stringify(value.error)) : value?.error;
          const hasTask = Boolean(typeof _args?.initial_message === 'string' && _args.initial_message.trim());
          return [{
            type: 'text',
            text: renderToolMessage(value, () => value?.success ? resolveMessages(ctx, config).sessionCreateSuccess(value?.sessionId, value?.title, value?.status, value?.generation, value?.executionState, value?.deliveryState, hasTask) : resolveMessages(ctx, config).sessionCreateFailure(err))
          }];
        }
      },
      execute: async (args, exec) => {
        const effectiveStore = boardStore || boardToolsAdapter?.store || null;
        const factory = new PeerSessionFactory(ctx, { boardStore: effectiveStore, config });
        return factory.create({ args, exec, options: { config, reportTool, retain: options.retain, observation } });
      }
    }
  ];

  for (const name of ['session_wait','session_read']) {
    const { description, parameters:p } = catalog.tools[name];
    const read = name === 'session_read';
    const tool = {
      name, description, isConcurrencySafe: () => read,
      parameters: {
        type:'object', additionalProperties:false, required:['target_session_id'],
        properties:{
          target_session_id:{type:'string',minLength:1,maxLength:160,description:p.target_session_id},
          delivery_id:{type:'string',minLength:1,maxLength:128,description:p.delivery_id},
          ...(read ? {max_chars:{type:'integer',minimum:1,maximum:20000,default:4000,description:p.max_chars}} : {
            timeout_ms:{type:'integer',minimum:0,maximum:120000,default:30000,description:p.timeout_ms},
            until:{type:'string',enum:['next'],description:p.until}
          })
        }
      },
      output:{
        schema:{type:'object',additionalProperties:false,required:['state'],properties:{
          state:{type:'string'}, turn:{type:'integer'}, turns:{type:'integer'}, endReason:{type:'string'}, running:{type:'boolean'},
          ...(read && {text:{type:'string'},truncated:{type:'boolean'}})
        }},
        render:(_args,value) => [{type:'text',text:JSON.stringify(value)}]
      },
      execute:async (args,exec) => read ? observation.read(args,exec,tool) : observation.wait(args,exec,tool)
    };
    tools.push(tool);
  }
  const reportTool = tools.find(tool => tool.name === 'session_call');
  for (const tool of tools) {
    if (tool.parameters?.additionalProperties === false && typeof tool.execute === 'function') {
      const originalExecute = tool.execute;
      tool.execute = (args, exec) => {
        if (options.signal?.aborted) throw new Error('[dsh-session-teamwork] disposed');
        exec?.signal?.throwIfAborted?.();
        assertArguments(tool, args);
        if (options.signal && ['session_create','session_call','session_wait','session_read'].includes(tool.name)) {
          const signal = exec?.signal ? AbortSignal.any([exec.signal, options.signal]) : options.signal;
          return originalExecute(args, { ...exec, signal });
        }
        return originalExecute(args, exec);
      };
    }
  }

  return tools;
}

/**
 * 注册插件全量原生工具至 Cordis 工具注册表
 *
 * @param {any} ctx Cordis 根上下文
 * @param {object} options
 * @param {any} [options.boardStore] 黑板存储实例
 * @param {BoardToolsAdapter} [options.boardToolsAdapter] 黑板工具适配器实例
 * @param {any} [options.config] 插件配置
 * @param {any} [options.logger] 日志记录器
 */
export function registerNativeTools(ctx, options = {}) {
  const logger = options.logger || noopLogger;
  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('[dsh-session-teamwork] tools.register unavailable');
  }
  const tools = buildToolDefinitions(ctx, options);
  // The root may be PTC. Check contributions, not just the selected root.
  const registry = ctx.tools.registrations ?? ctx.tools;
  for (const tool of tools) {
    const existing = typeof ctx.tools.getRegistration === 'function' ? ctx.tools.getRegistration(tool.name) : registry.get?.(tool.name);
    if (existing) throw new Error(`[dsh-session-teamwork] Tool conflict: ${tool.name}`);
  }
  const disposers = [];
  try {
    for (const tool of tools) {
      const dispose = ctx.tools.register(tool);
      if (typeof dispose === 'function') disposers.push(dispose);
      logger.debug?.(`[dsh-session-teamwork] Tool "${tool.name}" registered successfully.`);
    }
    // RC2 dispatch (including PTC inner calls) checks guards after policy.
    const gateway = new DshHostGateway(ctx, { logger });
    ctx.tools.guard(exec => {
      if (!tools.some(tool => derivesFrom(exec.definition, tool))) return;
      try {
        const { policy } = gateway.assertCaller(ctx.agents, exec.agent);
        const cross = exec.arguments?.cross_workspace === true || exec.arguments?.top_level_only === false;
        const read = ['board_list','session_query','session_wait','session_read'].includes(exec.name);
        if ((!read && policy.mode === 'read-only') || (cross && policy.mode !== 'danger-full-access')) {
          return '[dsh-session-teamwork] Insufficient workspace permission.';
        }
      } catch { return '[dsh-session-teamwork] Live session and workspace required.'; }
    });
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }
  return tools;
}
