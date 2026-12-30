/**
 * Simplified Chinese (zh) Localization Catalog for dsh-session-teamwork
 */
import { formatReminderItems, formatSessionQueryTable, formatTaskCallers } from './table.mjs';

export default {
  locale: 'zh',
  tools: {
    board_post: {
      name: 'board_post',
      description: '向公共黑板发布共享事实、状态或公告数据。其他会话可通过 board_list 按需读取。若需直接通知目标会话，请在发布后调用 session_call 并附带返回的 postId。',
      parameters: {
        topic: '主题或业务分类，例如 task:audit、spec:api。',
        content: '发布的主体内容，支持 Markdown、纯文本或 JSON 字符串，最大 64KB。',
        tags: "标签列表，用于分类与检索。例如 ['p0', 'blocked']。",
        ttl: '生存时间，单位为秒。默认 3600 秒即 1 小时，最大 86400 秒即 24 小时。设为 0 表示使用默认值。',
        metadata: '可选结构化元数据键值对，用于存储关联文件路径、版本号等。'
      }
    },
    board_list: {
      name: 'board_list',
      description: '查询公共黑板上的有效公告与共享状态。默认仅返回标题与元数据摘要 titles_only: true；支持通过 id 精确查阅单条详情，自动包含正文。默认仅限当前工程工作区。',
      parameters: {
        id: '按条目唯一 ID 精确检索，例如 post-1725300000000-abcd。指定 id 时 titles_only 默认自动分流为 false 以便直取正文。',
        topic: '按完整主题过滤，例如 task:audit。',
        topic_prefix: '按主题前缀过滤，例如 task:。',
        tag: '按单个标签过滤。',
        active_only: '是否仅返回未过期且未归档的活跃记录。默认为 true。',
        cross_workspace: '是否查询所有工作区的条目。默认为 false，即仅限当前工作区。',
        titles_only: '是否仅返回标题与元数据摘要，不含 content 正文。未指定 id 时默认为 true，指定 id 时默认为 false。',
        limit: '返回条数限制。默认 20，最大 100。'
      }
    },
    board_clear: {
      name: 'board_clear',
      description: '清理或归档黑板上的指定条目或主题。',
      parameters: {
        id: '目标条目 ID，例如 post-1725300000000-abcd。',
        topic: '按主题批量清理，例如 task:audit。未指定 id 时生效。',
        mode: "清理模式：'dismiss' 归档保留记录，或 'purge' 物理删除。默认 'dismiss'。"
      }
    },
    session_call: {
      name: 'session_call',
      description: '向指定存活会话发起单播调用。根据目标状态自动选择 steer 运行中引导或 followup 空闲唤醒。支持呼叫类别 notice 单向通报、task_soft 通知任务、task_hard 履约任务、task_report 任务汇报，并支持关联公共黑板条目 context_post_ids。',
      parameters: {
        target_session_id: '目标会话 Session ID。规范形态为 session-<uuid>，裸 uuid 与其等价且同样接受。支持精确匹配或大于等于 8 位的唯一前缀，不支持通配符。',
        message: '任务指令、过程汇报或通知内容，最大 4000 字符。',
        delivery_mode: 'auto 按状态选择；followup 排到后续轮次，steer 只插入已验证的运行轮次。不自动重投。',
        call_type: '呼叫类别与收敛语义：notice 单向通报，无需回复；task_soft 通知任务，回答前注入待办提示，不拦截轮次结束；task_hard 履约任务，必须回执，未回执时轮次收尾被停机守卫拦截；task_report 任务汇报与收口归档，注销待办。默认 task_soft。',
        context_post_ids: '引用的公共黑板条目 ID 列表。',
        wait_ms: '可选轻量握手等待毫秒数，默认 300 毫秒。设为 0 表示即时返回不等待。'
      }
    },
    session_query: {
      name: 'session_query',
      description: '查询当前存活会话。默认仅返回当前工作区的会话；跨工作区查询请设置 cross_workspace: true。状态规范化为 running 或 idle。',
      parameters: {
        query: '搜索关键词，匹配 Session ID 或 Title。',
        cwd: '仅筛选实际工作目录与该绝对路径相同的获准会话，不扩大查询范围。',
        include_turns: '可选返回可验证的轮次摘要，不包含正文。',
        running_only: '是否仅返回处于 running 状态的会话。默认为 false。',
        cross_workspace: '是否查询所有工作区的会话。默认为 false，即仅限当前工作区。',
        top_level_only: '是否仅列出顶层会话，排除子代理与临时会话。默认为 true。',
        limit: '返回条数限制。默认 50，最大 100。'
      }
    },
    session_wait: {
      name: 'session_wait',
      description: '被动等待同区获准会话的当前轮结束或观察指定投递。不发信、不恢复会话，超时不取消目标，不结算任务。',
      parameters: {
        target_session_id: '完整目标会话 ID，不支持短前缀。',
        delivery_id: '本次投递的 deliveryId；按实际消费轮次等待，与 until 互斥。',
        timeout_ms: '最长等待毫秒数，默认 30000，0 只查，最多 120000。',
        until: 'next 表示等下一轮开始并结束；默认只观察当前轮。'
      }
    },
    session_read: {
      name: 'session_read',
      description: '只读取本人创建、同区且实例连续的获准会话中，指定投递唯一对应的公开助手文本。混合输入、用户接管或未完成时不给正文。不替代 task_report。',
      parameters: {
        target_session_id: '完整目标会话 ID，不支持短前缀。',
        delivery_id: '投递返回的 deliveryId。当前没有独立的最近回复授权，省略则拒绝。',
        max_chars: '按 Unicode 码点截断，默认 4000，最多 20000。'
      }
    },
    session_create: {
      name: 'session_create',
      description: '创建同级会话。会话运行在调用方工作区，除非通过 workspace 显式指定已注册的工作区；工作区子目录不是合法目标。用户要求新建会话、新开 session 或平级会话时使用。独立会话可长期并行运行，不同于临时子任务 subagent。默认继承当前会话的模型参数与预设配置，除非手动指定。',
      parameters: {
        title: '同级会话标题，不包含特权前缀与换行符。',
        initial_message: '初始任务指令，会话创建后立即自动投递并启动第一轮。',
      call_type: "初始消息的呼叫类别，默认 task_soft；需要对方回执时用 task_hard，只打招呼用 notice。",
        context_post_ids: '可选关联的黑板条目 ID 列表，将自动挂载至初始任务指令首部。',
        model: '可选模型完整路径 provider/model；默认继承当前会话模型。',
        reasoning_effort: '可选覆写目标会话所使用的推理强度，例如 low、medium、high。默认继承当前会话推理强度，除非手动指定。',
        preset: '可选指定挂载的智能体预设 ID。默认继承当前会话或全局默认预设，除非手动指定。',
        workspace: '可选指定目标工作区路径。默认继承调用方工作区，显式指定时跨工作区创建 (ADR-0010)。',
        wait_ms: '可选轻量启动握手等待毫秒数，默认 300 毫秒。设为 0 表示即时返回不等待。'
      }
    }
  },
  prompts: {
    usageSection: () => [
      '## 会话协作',
      '',
      '实时与其他存活会话协同：',
      '1. 发现会话：使用 `session_query` 查询存活会话，默认限定当前工作区，跨工作区发现请设置 `cross_workspace: true`。',
      '2. 单播调用：使用 `session_call` 向指定会话 `target_session_id` 发送任务、汇报或通知，不支持 * 或 all 等通配符。',
      '3. 创建同级会话：使用 `session_create` 在当前工作区创建独立同级会话。',
      '4. 共享黑板：使用 `board_post` 发布里程碑、任务或共享状态。使用 `board_list` 查询黑板条目，使用 `board_clear` 撤销或清理条目。',
      '',
      '`session_call` 调用意图与收敛规则：',
      '- `task_soft`：通知任务。派发建议、前置准备或轻量任务，接收方应通过单次 `task_report` 结算；会话在每步前收到系统上下文提示，但轮次结束不被拦截。',
      '- `task_hard`：履约任务。派发必须回执的任务，接收方轮次结束时若未通过 `task_report` 闭环，将被停机守卫拦截并追问。',
      '- `task_report`：任务汇报，交付结论或答复。结算并闭环未完结任务（FIFO 1:1），接收方知悉归档，无需回复。',
      '- `notice`：单向状态通报或客观知悉。纯通知属性，阅后即止，无汇报义务，接收方不调用 `session_call` 回复。',
      '- 通信自主收敛守则：由双方模型根据类别语义与业务上下文自主收敛，严禁单纯回复“收到”或“明白”等无实质内容的客套回复。',
      '',
      '意图分流规则：',
      '- 使用 `session_create`：创建同级会话。用户要求新建会话、新开 session 或平级会话时使用。独立会话可长期并行运行，不同于临时子任务 subagent。默认继承当前会话的模型参数与预设配置，除非手动指定。',
      '- 使用 `subagent`：仅用于会话内部的临时子任务委派，调用方会话需要同步等待或收集其结果。'
    ].join('\n'),
    authorReminder: (posts) => {
      const data = formatReminderItems(posts, 3, '、');
      if (!data) return '';
      const countStr = data.extra > 0 ? ` 等共 ${data.count} 条` : '';
      return `你在公共黑板上有 ${data.count} 条尚未清理的有效条目，包括 ${data.items}${countStr}，任务完成后请调用 board_clear 及时清理。`;
    },
    taskReminder: (tasks) => {
      if (!Array.isArray(tasks) || tasks.length === 0) return '';
      const callers = formatTaskCallers(tasks, '、');
      if (!callers) return '[Pending Tasks] 原发起方 ID 不明，请勿猜测汇报对象。';
      const count = tasks.length;
      const countStr = count > 1 ? `（共 ${count} 项）` : '';
      return `[Pending Tasks] 你有来自 ${callers} 的未结办协作任务${countStr}，任务完成后请通过 session_call(call_type='task_report') 及时向发起方回传结果。`;
    },
    taskHardTurnReminder: (tasks) => {
      if (!Array.isArray(tasks) || tasks.length === 0) return '';
      const callers = formatTaskCallers(tasks, '、');
      if (!callers) return '[Task Hard Obligation] 原发起方 ID 不明，请勿向本会话或猜测的对象汇报。';
      const count = tasks.length;
      const countStr = count > 1 ? `（共 ${count} 项）` : '';
      return `[Task Hard Obligation] 本会话守卫提醒：你尚有履约任务未回执${countStr}。原发起方及汇报对象：${callers}。按原任务的发起方 ID 调用 session_call(call_type='task_report')，每项一次；本提醒无需回复。`;
    }
  },
  messages: {
    boardPostSuccess: (postId) => `[Board] 已发布条目 #${postId}`,
    boardPostFailure: (error) => `[Board] 发布失败: ${error}`,
    boardClearSuccess: (count, action) => `已${action === 'delete' || action === 'purge' ? '删除' : '归档'} ${count} 条黑板条目。`,
    boardClearFailure: (error) => `[Board] 清理失败: ${error}`,
    sessionCallSuccess: (targetSessionId, deliveryMode, callType, executionState, deliveryState, reportSettlement) => {
      const isRunning = executionState === 'running';
      const isPending = executionState === 'pending' || deliveryState === 'enqueued';
      const stateNote = isRunning ? '目标已开始处理本条消息' : (isPending ? '已入信箱，尚未确认目标处理本条消息' : '已投递');
      const reportNote = reportSettlement === 'submitted' ? '汇报已送达，待对方接收后结算；若被撤销会重新提醒，无需重发'
        : reportSettlement === 'unmatched' ? '对方没有可结算的已接收任务，本次汇报未结算任何任务'
        : '已完成任务汇报，无需回复';
      const convergenceNote = (callType === 'task_soft' || callType === 'task_hard')
        ? (isPending ? '已入信箱等待调度，建议后续调用 session_query 确认进展' : '已派发任务等待目标回传，无需重复轮询')
        : (callType === 'task_report' ? reportNote : '单向通报阅后即止，无需回复');
      return `[Session] 已通过单播 ${deliveryMode} 投递至目标会话 [${targetSessionId}]，类型为 ${callType}（${stateNote}；${convergenceNote}）`;
    },
    sessionCallFailure: (error) => `[Session] 呼叫失败: ${error || '未知错误'}`,
    reportUnavailable: (code, reason) => {
      const hint = !reason ? '' : reason.startsWith('PTC_') ? ` [${reason}] 宿主未公开 PTC 绑定查询，无法核实程序内的汇报工具。`
        : ` [${reason}] 请核对 Agy Link 的加载状态、MCP 桥接和工具白名单。`;
      return `[${code}] ${code === 'REPORT_FORBIDDEN' ? '双方权限不允许任务汇报' : code === 'REPORT_UNSUPPORTED' ? '目标没有可用的任务汇报工具' : '无法核实目标的任务汇报通路'}。任务未发送、未入账。${hint}仅需知会时可选 notice。`;
    },
    dispatchFailure: (error) => `[Session] 单播分发失败: ${error}`,
    deliveryDropped: (target, code, initial = false) => `[Session] ${initial ? '同级会话已创建；' : ''}会话 [${target}] 未接收${initial ? '初始' : '本条'}消息：${code === 'DELIVERY_REJECTED' ? '投递被拒收' : '投递已取消'}。未产生任务或结算。请先核对该会话，不要自动重发${initial ? '或重建' : ''}。`,
    deliveryUnknown: (target) => `[Session] 无法确认 [${target}] 是否收到，请先检查目标会话，不要自动重发。`,
    reportContent: (target, text) => `目标会话 [${target}] 处于错误状态，汇报转存:\n\n${text}`,
    reportFallback: (id) => id
      ? `[Session] 汇报已转存至公共黑板 #${id}，未确认目标收到，任务未结算。`
      : '[Session] 目标不可用，无法确认汇报已转存，任务未结算。',
    sessionCreateSuccess: (sessionId, title, status, generation, executionState, deliveryState, hasInitialMessage) => {
      const isRunning = executionState === 'running';
      const isError = status === 'error' || executionState === 'crashed';
      const stateNote = isError ? '启动崩溃' : (isRunning ? '目标已开始处理首条消息' : (hasInitialMessage ? '首条消息已入信箱，尚未确认处理' : (status === 'idle' ? '就绪待命' : '排队中')));
      const convergenceSuffix = (!isError && hasInitialMessage) ? '；初始任务已派发，等待目标回传，无需重复轮询' : '';
      return `[Session] 成功创建同级会话 [${sessionId}] "${title}"，状态为 ${status}（${stateNote}，代际 ${generation}${convergenceSuffix}）`;
    },
    sessionCreateFailure: (error) => `[Session] 创建同级会话失败: ${error || '未知错误'}`,
    sessionQueryEmpty: (counts) => `### 会话概览\n\n未找到匹配的会话。\n\n**总计:** ${counts.total} | **运行中:** ${counts.active} | **就绪:** ${counts.idle}`,
    sessionQueryOverview: (rows, counts) => formatSessionQueryTable(
      rows,
      counts,
      { title: '会话概览', sessionId: '会话 ID', sessionTitle: '标题', status: '状态', workspace: '工作区', current: '当前会话', untitled: '无标题', yes: '是', no: '否' },
      { total: '总计', active: '运行中', idle: '就绪' }
    )
  }
};
