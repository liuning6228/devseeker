/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Webview ↔ Extension 双向消息协议（单一真源）
 *
 * 位置：src/shared/ 给 extension host 与 webview-ui 共同引用
 * （webview-ui 通过相对路径 ../../src/shared 引入，不建立跨包 npm 依赖）
 *
 * 约束：
 * - 所有类型必须可 JSON 序列化（穿越 postMessage 边界）
 * - 新增事件必须同步更新 DESIGN §M1.6 / §M11
 * - 修改协议时递增 PROTOCOL_VERSION（扩展端与 webview 版本不匹配时应弹兼容性警告）
 */

/** 协议版本号。主版本变更时，旧版 webview 应提示用户升级扩展。 */
export const PROTOCOL_VERSION = '1.0.0';

/**
 * Phase 3 · 会话恢复重推 diff 的合成 toolCallId 前缀（`restore-{sessionId}-{index}`）。
 * 宿主在 webview 重载/切换会话后用该前缀重推变更快照；消息流中无对应工具卡，
 * webview 据此识别并存入独立的恢复快照状态（restoredDiffs），而非按 toolCallId 丢弃。
 */
export const RESTORE_DIFF_TOOLCALL_PREFIX = 'restore-';

/** Step 4: 上下文条目（context_stats.items 中的单个条目） */
export interface ContextItemEntry {
  id: string;
  type: 'file' | 'symbol' | 'memory';
  name: string;
  /** 相对路径（file/symbol）或分类（memory） */
  path: string;
  /** 预估 token 消耗 */
  estimatedTokens: number;
  /** 是否最近引用的 */
  recent?: boolean;
}

/** Step 7: @ 上下文选择器搜索结果条目 */
export interface ContextSearchItem {
  id: string;
  name: string;
  path: string;
  /**
   * `agent` 为团队模式下的成员（FR-4.1）。
   * 这类项**由前端本地生成**，不走 `context_search` 后端搜索。
   */
  type: 'file' | 'symbol' | 'memory' | 'agent';
  /** 符号类型（仅 type=symbol） */
  kind?: string;
  /** 文件行号（仅 type=symbol） */
  line?: number;
  /** 最近使用时间戳（用于排序） */
  lastUsed?: number;
}

/** Step 22: 记忆条目 */
export interface MemoryEntry {
  id: string;
  title: string;
  content: string;
  category: string;
  keywords: string[];
  updatedAt: number;
}

/** Step 12: Skill 命令信息 */
export interface SkillInfo {
  name: string;
  description: string;
  /** 参数模板（如 /commit -m "message"） */
  argsTemplate?: string;
  /** 分类 */
  category: 'workflow' | 'code' | 'review' | 'test' | 'deploy' | 'other';
  /** 使用次数（extension 端统计） */
  usageCount?: number;
}

// ─────────── TaskEvent（TaskLoop → Webview） ───────────

/**
 * 子代理进度事件（UI 专用，不进 history / 不发回 LLM）。
 * 由 Agent 工具把 runSubagent 的内部 TaskEvent 归一化后上报，
 * 经 subagent_event 嵌套转发到 webview，由子代理卡片渲染。
 */
export type SubagentProgressEvent =
  | {
      type: 'subagent_start';
      agentType: string;
      description: string;
      /** 子代理启动时间戳（已用时 / ETA 计算基准） */
      startTime: number;
      /** 轮次预算（def.maxTurns），用于进度与 ETA 估算；缺省则不展示 */
      maxTurns?: number;
    }
  /** 子代理正文增量（text_delta 映射，bridge 侧已做合并节流） */
  | { type: 'subagent_text'; text: string }
  /**
   * 子代理同轮重试撤销（TaskEvent.stream_restart 映射）：
   * 卡片已累积的 `textTail` 必须清空，否则会残留作废那一份的尾部。
   */
  | { type: 'subagent_restart'; attempt: number }
  /** 子代理进入新一轮 LLM 交互（turn_start 映射）：UI 进度按「轮次/预算」口径展示 */
  | { type: 'subagent_turn'; turn: number }
  | { type: 'subagent_tool_start'; name: string; toolId: string; startTime?: number }
  | { type: 'subagent_tool_end'; name: string; toolId: string; ok: boolean; durationMs?: number }
  /** 子代理自身 LLM 调用的 token 消耗（用于成本记账） */
  | { type: 'subagent_usage'; promptTokens: number; completionTokens: number; cachedTokens?: number }
  | {
      type: 'subagent_end';
      ok: boolean;
      summary: string;
      toolCalls: number;
      durationMs?: number;
      /** true = 未全部完成（如 max_turns 轮次用尽降级回传部分成果）；UI 显示「部分完成」 */
      partial?: boolean;
    };

export type TaskEvent =
  | { type: 'task_start'; taskId: string; userInput: string }
  | { type: 'turn_start'; taskId: string; turn: number }
  | { type: 'text_delta'; taskId: string; text: string }
  /**
   * 同轮重试撤销（M6-6 · N-01）：Provider 在断开重试 / 降级非流式前声明「本轮此前交付的
   * 正文、推理与工具占位全部作废」。消费方（webview 正文缓冲、子代理采集器、tool 卡）
   * 收到后必须清空本轮已累积内容，重建的正文随后照常增量到达。
   */
  | { type: 'stream_restart'; taskId: string; attempt: number }
  | { type: 'reasoning_delta'; taskId: string; text: string }
  | { type: 'tool_start'; taskId: string; toolCallId: string; name: string }
  | { type: 'tool_args_delta'; taskId: string; toolCallId: string; partial: string }
  | {
      type: 'tool_exec_start';
      taskId: string;
      toolCallId: string;
      name: string;
      args: unknown;
      /** Step 9: Extension 侧开始执行时间戳，用于精确计时 */
      startTime: number;
    }
  | {
      type: 'tool_exec_output';
      taskId: string;
      toolCallId: string;
      /** 增量输出（仅新增部分，非全量），webview 端自行追加到已有 contentPreview */
      contentPreview: string;
      /** true 表示增量数据，webview 应追加而非替换 */
      isDelta?: boolean;
    }
  | {
      type: 'tool_exec_end';
      taskId: string;
      toolCallId: string;
      name: string;
      ok: boolean;
      contentPreview: string;
      errorCode?: string;
      /** Step 9: Extension 侧结束执行时间戳，用于精确计时 */
      endTime: number;
    }
  | {
      type: 'usage';
      taskId: string;
      promptTokens: number;
      completionTokens: number;
      cachedTokens?: number;
    }
  | {
      type: 'task_end';
      taskId: string;
      reason: 'completed' | 'aborted' | 'error' | 'max_turns';
      errorCode?: string;
      errorMessage?: string;
    }
  /** W8.3 · Context 压缩统计（每次向 LLM 提交前发一次） */
  | {
      type: 'context_stats';
      taskId: string;
      level: 'none' | 'light' | 'medium' | 'heavy';
      originalTokens: number;
      compressedTokens: number;
      savingsPercent: number;
      /** inputBudget = contextWindow - outputReserve */
      inputBudget: number;
      /** Step 4: 上下文中引用的文件/符号/记忆列表（可选） */
      items?: ContextItemEntry[];
    }
  /**
   * M7-1 · 运行中 steering：用户在新消息到达时任务仍在跑，指令入队而非打断。
   * `queued` = 入队后队列长度，UI 据此显示"已入队（第 N 条），将在下一轮生效"。
   */
  | {
      type: 'steering_queued';
      taskId: string;
      text: string;
      queued: number;
    }
  /** M7-1 · 追加指令已写入 history，将在紧接着的这轮请求中生效 */
  | {
      type: 'steering_applied';
      taskId: string;
      count: number;
      text: string;
    }
  /** Phase 5 Phase D · 后台子代理完成事件 */
  | {
      type: 'subagent_completed';
      taskId: string;
      /** 后台子代理 agentId */
      agentId: string;
      /** 子代理最终摘要 */
      summary: string;
      /** 工具调用次数 */
      toolCalls: number;
      /** 子代理类型（用于 UI 展示） */
      agentType?: string;
      /** 是否失败 */
      failed?: boolean;
      /** true = 未全部完成（max_turns 降级回传部分成果）；UI 显示「部分完成」 */
      partial?: boolean;
    }
  /** F1 · 模糊度检测结果（TaskLoop 自动触发，不阻塞执行） */
  | {
      type: 'ambiguity_detected';
      taskId: string;
      score: number;
      signals: Array<{ type: string; severity: number; question: string }>;
      message: string;
    }
  /**
   * 子代理过程事件（Agent 工具 → UI 卡片）。
   * parentToolCallId 关联主会话中 Agent 工具调用的 toolCallId，
   * webview 据此把子代理进度归位到对应卡片；主消息流与 LLM history 不受影响。
   */
  | {
      type: 'subagent_event';
      taskId: string;
      /** 主会话中触发本次子代理的 Agent 工具调用 id */
      parentToolCallId: string;
      /** 子代理类型（Browser / Research / preset 名 / 团队成员等，用于展示） */
      agentType: string;
      /**
       * v2.7.4 · 本次运行的稳定 agentId（`agent-<8hex>`）。
       *
       * 团队成员详情视图要按「成员 agentId」归档执行过程；`agentType` 是类型名
       * （同一成员多次派发相同），不能作为运行实例的键。缺省（旧宿主）时前端回落 agentType。
       */
      agentId?: string;
      progress: SubagentProgressEvent;
    };

// ─────────── Webview → Extension ───────────

export type WebviewInboundMessage =
  | { type: 'ready' }
  | { type: 'send_user_input'; text: string; images?: string[] }
  | { type: 'abort' }
  /**
   * FR-10.1 AC-10.1.3 / FR-10.2 · 暂停横幅上的两个按钮。
   *
   * - `resume_task`：恢复工作并消费积压消息（R1）；
   * - `terminate_task`：结束任务，未消费消息标记为「已降级」且不丢失（R2）。
   */
  | { type: 'resume_task' }
  | { type: 'terminate_task' }
  /**
   * FR-10.1 R1 / AC-10.1.2 · 打断：**本轮结束后**暂停，不硬杀正在执行的工具。
   *
   * 与 `abort`（立即停止）是两个动作：Stop 追求马上停手，打断追求"工作区无半成品"。
   */
  | { type: 'pause_task' }
  | { type: 'open_settings' }
  | { type: 'new_session' }
  | { type: 'load_session'; sessionId: string }
  | { type: 'delete_session'; sessionId: string }
  | { type: 'set_preferred_provider'; providerId: string | null }
  | { type: 'set_mode'; mode: 'agent' | 'plan' | 'debug' | 'ask' }
  /**
   * v2.1.2 · 协作模式切换（设计 §8.2）。
   *
   * 与 `set_mode` 分工：`set_mode` 管**工作模式**（agent/plan/debug/ask，
   * 决定主 loop 的工具白名单）；本消息管**协作模式**（qa/expert/team，
   * 决定 `can()` 能力矩阵与发送守卫）。
   *
   * 之前缺失这条链路，导致 `readCollabConfig().mode` 永远停在默认 `'qa'`，
   * 所有协作权限判定都跑在“只读问答”上。
   */
  | { type: 'collab_mode_switch'; mode: CollabMode }
  /** W7b4b · ask_user_question 用户回复 */
  | {
      type: 'ask_question_response';
      requestId: string;
      answers: Array<{ question: string; selected: string[]; other?: string }>;
      cancelled?: boolean;
    }
  /** W7b4b · Revert Step 按钮（回滚到指定 step checkpoint） */
  | { type: 'revert_step'; checkpointId: string }
  /** W15.6 · Hunk 级 Revert（DiffPreview 中单个 hunk 的 Reject 按钮） */
  | {
      type: 'revert_hunk';
      /** 文件绝对路径或相对路径（extension 侧需 resolve） */
      relPath: string;
      /** hunk 的 unified diff 文本（含 @@ 头和行内容） */
      hunkUnified: string;
      /** 标识，回执时带回 */
      nonce: string;
    }
  /** W7c2 · 黄条"立即建索引"按钮 → 触发 devSeeker.reindex 命令 */
  | { type: 'reindex' }
  /** W9.14 · Markdown file:/// 链接点击 → host 打开文件并可选跳行 */
  | {
      type: 'open_file';
      path: string;
      lineStart?: number;
      lineEnd?: number;
    }
  /** W11.4 · 用户点击「打开预览」按钮 → host 调 vscode.env.openExternal */
  | {
      type: 'open_preview';
      url: string;
    }
  /** W-UI5 · 将工具卡中的 bash 命令发送到 VS Code 原生终端（预填不回车） */
  | {
      type: 'open_terminal';
      command: string;
      cwd?: string;
    }
  /** W15.4b · 查询 Inline Edit 历史（webview → extension） */
  | {
      type: 'get_inline_edit_history';
      /** 可选：按文件路径筛选 */
      filePath?: string;
      /** 可选：限制返回条数 */
      limit?: number;
    }
  /** 模型配置：Webview 请求打开配置面板 */
  | { type: 'open_model_config' }
  /** 模型配置：Webview 提交单字段变更（即改即写） */
  | {
      type: 'update_model_config';
      track: 'llm' | 'vllm';
      level: 1 | 2 | 3;
      field: 'provider' | 'apiKey' | 'model' | 'baseUrl' | 'reasoningModel' | 'apiKeys' | 'contextWindow';
      value: string | string[];
    }
  /** 动态模型获取：Webview 请求从 Provider API 拉取可用模型列表 */
  | {
      type: 'fetch_provider_models';
      track: 'llm' | 'vllm';
      level: 1 | 2 | 3;
    }
  /** 连接测试：Webview 请求对某级 Provider 发一次真实探测 */
  | {
      type: 'test_provider';
      track: 'llm' | 'vllm';
      level: 1 | 2 | 3;
    }
  /** W-UI2 · Accept 单文件 diff → 通知 extension 清除 inline diff 装饰 */
  | { type: 'accept_diff'; relPath: string }
  /** W-UI2 · Accept 所有文件 diff → 通知 extension 清除所有 inline diff 装饰 */
  | { type: 'accept_all_diffs' }
  /** W-UI2 · Reject 单文件 diff → 通知 extension 回滚该文件到修改前 */
  | { type: 'reject_diff'; relPath: string; checkpointId?: string }
  /** W-UI2 · Reject 所有文件 diff → 通知 extension 回滚所有文件到修改前 */
  | { type: 'reject_all_diffs'; files: Array<{ relPath: string; checkpointId?: string }> }
  /** 审批响应（Webview → Extension） */
  | { type: 'approval_response'; requestId: string; decision: 'allow_once' | 'remember' | 'deny' | 'redirect_terminal' }
  /** Plan 模式下用户点击"切换到 Agent 执行"按钮 → 切回 Agent + 注入 planDoc */
  | { type: 'switch_to_agent_after_plan' }
  /** 清空所有会话历史 */
  | { type: 'clear_history' }
  /** 记忆管理 */
  | { type: 'open_memory' }
  /** Step 13: 批量删除会话 */
  | { type: 'delete_sessions'; sessionIds: string[] }
  /** Step 13: 更新会话标签 */
  | { type: 'update_session_tags'; sessionId: string; tags: string[] }
  /** Step 7: @ 上下文选择器搜索请求 */
  | { type: 'context_search'; query: string; category: 'file' | 'symbol' | 'memory' | 'all' }
  /** Step 12: 获取 Skill 命令列表 */
  | { type: 'get_skills' }
  /** Step 12: 执行 Skill 命令 */
  | { type: 'execute_skill'; name: string; args?: string }
  /** Step 22: 获取记忆列表 */
  | { type: 'get_memories'; category?: string; query?: string; limit?: number }
  /** Step 22: 删除记忆 */
  | { type: 'delete_memory'; memoryId: string }
  /** Step 22: 创建记忆 */
  | { type: 'create_memory'; title: string; content: string; category: string; keywords: string[] }
  /** 导出当前会话 */
  | { type: 'export_session' }
  /** 检查更新 */
  | { type: 'check_updates' }
  /** 关于 */
  | { type: 'about' }
  /** 联网搜索配置：Webview 提交单字段变更 */
  | {
      type: 'update_search_config';
      field: 'tavilyKeys' | 'bochaKeys' | 'defaultProvider';
      value: string | string[];
    }
  /** 索引配置：Webview 提交单字段变更（嵌入引擎 / 密钥 / 端点 / 模型 / 维度 / 批次 / 超时） */
  | {
      type: 'update_embed_config';
      field:
        | 'embedProvider'
        | 'embedApiKey'
        | 'embedBaseUrl'
        | 'embedModel'
        | 'embedDimension'
        | 'embedBatchSize'
        | 'embedTimeoutMs';
      value: string | number;
    }
  /** 技能配置：读取（设置页「技能」Tab 挂载时请求） */
  | { type: 'get_skills_config' }
  /** 技能配置：提交单字段变更 */
  | {
      type: 'update_skills_config';
      field: 'enableGlobal' | 'globalDir' | 'defaultScope';
      value: string | boolean;
    }
  /** 在系统文件管理器中打开用户级技能目录（不存在则创建） */
  | { type: 'open_skills_dir' }
  /** 重新加载技能目录（手动新增/修改 SKILL.md 后无需重载窗口） */
  | { type: 'reload_skills' }
  /** 索引探活：按当前配置构造 embedder 嵌入 1 条，结果回推 embed_probe_result */
  | { type: 'probe_embed' }
  /** 审批策略：设置页「审批」Tab 提交变更（即改即写 .devseeker/approval-policy.yaml） */
  | {
      type: 'update_approval_policy';
      values: {
        /** 默认表字段：auto=自动执行，confirm=需审批（UI 开关仅暴露这两个语义） */
        read_only?: 'auto' | 'confirm';
        workspace_write?: 'auto' | 'confirm';
        network?: 'auto' | 'confirm';
        /** Bash 只读命令（命令安全级别 safe）自动执行 */
        bash_read?: boolean;
        /** Bash 写命令（命令安全级别 risky）自动执行 */
        bash_write?: boolean;
      };
    }
  /** 昵称：设置页「通用」提交昵称变更（持久化到 globalState，空串回退默认名） */
  | { type: 'set_nickname'; nickname: string }
  /** 设置页「通用」提交最大循环轮次（写入 devSeeker.maxTurns，宿主夹取后回推 max_turns） */
  | { type: 'set_max_turns'; maxTurns: number }
  /** 首启向导：请求当前首启状态（判定源统一在 extension 侧 globalState，非 localStorage） */
  | { type: 'get_first_run_status' }
  /** 首启向导完成/跳过：持久化完成标记 + 昵称（空串回退默认名），不再弹向导 */
  | { type: 'complete_onboarding'; nickname: string }
  /**
   * 设置 → 通用 →「能力开关」：拨动一个开关。
   *
   * `field` 只允许 `completions` / `wikiLlmSummary` / `telemetry`；非法值一律拒绝。
   * 宿主写盘后必回推 `general_prefs`（不做乐观 UI：Switch 的 checked 只信任回推值）。
   */
  | { type: 'update_general_pref'; field: GeneralPrefKey; value: boolean }
  /** 设置 → 协作：写单个字段（值由宿主夹取后回推 collab_config） */
  | { type: 'update_collab_config'; field: CollabConfigKey; value: number | boolean }
  /** 新建团队（同时创建主智能体，FR-2.6） */
  | { type: 'team_create'; sessionId: string; name: string }
  /** 用户发出「开始组建」信号：requirement → planning */
  | { type: 'team_start_planning'; sessionId: string; teamId: string }
  /** 用户对方案的回复（自由文本，由宿主分类） */
  | { type: 'team_submit_feedback'; sessionId: string; teamId: string; text: string }
  /** 拉取团队列表 */
  | { type: 'get_teams'; sessionId: string }
  /** 拉取某窗口的消息（点开窗口时） */
  | {
    type: 'get_thread_messages';
    threadKey: string;
    /** v2.2.1 · 增量：只取 seq 大于它的（空洞补拉） */
    afterSeq?: number;
    /** v2.2.1 · 向更早方向分页：只取 seq 小于它的 */
    beforeSeq?: number;
    /** v2.2.1 · 本页条数（默认 200） */
    limit?: number;
  }
  /**
   * v2.3.8 · 打开「人 ↔ 单个 agent」的对话窗口（`user--<agentId>`）。
   *
   * 宿主确保该线程存在（不存在则建），随后回推 `open_thread` + 线程消息。
   */
  | { type: 'open_agent_chat'; sessionId: string; agentId: string; agentName?: string }
  /**
   * v2.8.8 · 打开团队评审群（主 agent + 全部子 agent，只读）。
   * 宿主确保该群存在并同步成员，随后回推 `open_thread` + 线程消息。
   */
  | { type: 'open_review_group'; sessionId: string; teamId: string }
  /**
   * v2.3.8 · 用户在某个窗口里发言。
   *
   * 宿主按 `threadKey` 反解投递对象：
   * - `dm--user--<agentId>` → 该 agent（leader 走邮箱，子代理走 resume）；
   * - `group--<gid>` → 写群线程 + 投给 Leader 邮箱（由 Leader 转达）。
   */
  | { type: 'send_thread_message'; threadKey: string; text: string }
  /**
   * v2.4.0 · 窗口缓冲落盘（webview 淘汰的内存条目交给宿主写文件）。
   *
   * 只用于「重载后秒开」的本地缓存；权威数据仍在 SQLite。
   */
  | {
    type: 'save_thread_spill';
    sessionId: string;
    threadKey: string;
    messages: readonly ThreadMessagePayload[];
  }
  /** v2.4.0 · 读回落盘缓存（打开窗口时内存无缓冲才用） */
  | { type: 'load_thread_spill'; sessionId: string; threadKey: string }
  /** 导出协作记录为 JSONL（FR-9.3） */
  | { type: 'export_collab'; sessionId: string }
  /**
   * v2.2.0 · 删除团队（FR-13 多团队）。
   *
   * 宿主会级联清理：团队行 + 该团队参与的线程 + 进度快照。
   * 任务执行中会被拒绝（避免删掉正在跑的东西）。
   */
  | { type: 'delete_team'; sessionId: string; teamId: string };

// ─────────── Todo（W7e4 ·   todo_write 对齐） ───────────

/** 单条待办 */
export interface TodoItem {
  id: string;
  content: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETE' | 'CANCELLED';
}

/** Extension → Webview 推送 todo 列表 */
export interface TodoListPayload {
  todos: TodoItem[];
}

// ─────────── 模型配置 ───────────

/** 单级模型配置（UI 展示用，apiKey 脱敏） */
export interface ModelLevelConfigPayload {
  provider: string;
  model: string;
  apiKeySet: boolean;       // true = 已配置（不传明文 key）
  baseUrl: string;
  reasoningModel: string;
  apiKeysCount: number;     // 备用 Key 数量
  /** 上下文窗口（token 数）显式配置值；空字符串 = 自动推断（映射表 / Provider 默认） */
  contextWindow: string;
  /** 当前生效的上下文窗口（用户值 > 模型映射 > Provider 默认），供 UI 占位提示 */
  contextWindowEffective: number;
}

/** 模型配置推送 payload */
export interface ModelConfigPayload {
  llm: {
    level1: ModelLevelConfigPayload;
    level2?: ModelLevelConfigPayload;
    level3?: ModelLevelConfigPayload;
  };
  vllm: {
    level1: ModelLevelConfigPayload;
    level2?: ModelLevelConfigPayload;
    level3?: ModelLevelConfigPayload;
  };
  /** 可选的 Provider 类型列表（UI 下拉选项） */
  providerTypes: string[];
  /** 每个 Provider 的默认 model 列表（UI 下拉选项） */
  providerDefaults: Record<string, { model: string; reasoningModel?: string; baseUrl: string }>;
  /** 每个 Provider 的可选模型列表（含 free 标注） */
  providerModels: Record<string, Array<{ id: string; label: string; free?: boolean }>>;
  /** 每个 Provider 的推理模型列表（仅含支持 reasoning/thinking 的模型） */
  providerReasoningModels: Record<string, Array<{ id: string; label: string; free?: boolean }>>;
  /** 当前生效的 Provider ID（状态指示） */
  activeProviderId?: string;
  activeProviderOk?: boolean;
}

/**
 * 「设置 → 通用 → 能力开关」的开关集合。
 *
 * 放在 shared 而非 `ui/`：宿主与 webview 都必须能看到同一份字段名，
 * 否则 webview 发 `completions`、宿主读 `completion` 这种拼写漂移只能靠运行时才发现。
 */
export interface GeneralPrefsPayload {
  /** 行内代码补全总开关（`devSeeker.general.completions`） */
  completions: boolean;
  /** Repo Wiki 是否允许调模型生成模块摘要（`devSeeker.general.wikiLlmSummary`） */
  wikiLlmSummary: boolean;
  /** 匿名使用统计（`devSeeker.telemetry.enabled`，存量键不改名） */
  telemetry: boolean;
}

export type GeneralPrefKey = keyof GeneralPrefsPayload;

// ─────────── 多智能体协作（FR-12） ───────────

/** 协作模式：智能问答 / 专家 / 团队 */
export type CollabMode = 'qa' | 'expert' | 'team';

/**
 * 协作配置快照（宿主 → webview）。
 *
 * 只在三处推送：ready、进入设置页、写盘确认。
 * 宿主侧不做内存镜像，读取始终走 `readCollabConfig()`（同 general-prefs 纪律）。
 */
export interface CollabConfigSnapshot {
  /** 总开关。false 时所有协作路径短路，行为与 v1.4.2 逐字节等价 */
  readonly enabled: boolean;
  /** 默认模式 */
  readonly mode: CollabMode;
  /** 单团队子智能体数量上限（不含主智能体），合法区间 1–50 */
  readonly maxSubAgents: number;
}

/**
 * 协作配置可写字段。
 *
 * 新增设置项时**只在此追加一个值**，不新增消息类型（避免 10+ 个相似 inbound 消息）。
 */
export type CollabConfigKey = 'enabled' | 'team.maxSubAgents';

// ─────────── 团队组建（FR-2） ───────────

export type TeamPhasePayload = 'requirement' | 'planning' | 'executing';

/** 团队成员（组织架构树渲染用） */
export interface TeamMemberPayload {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  /**
   * pending = 方案已列入但尚未创建；active = 已创建；
   * paused = 因切到专家模式暂停（FR-1.4 R2，切回团队恢复）
   */
  readonly state: 'pending' | 'active' | 'paused';
  /** v2.8.8 · 受限写作用域（相对工作区根）；缺省/空 = 只读 */
  readonly scope?: readonly string[];
}

/** 团队快照（宿主 → webview，组织架构视图渲染用） */
export interface TeamSnapshotPayload {
  readonly teamId: string;
  readonly name: string;
  /** 主智能体的 agentId（名称固定为团队名，参见 FR-2.8） */
  readonly leaderId: string;
  readonly phase: TeamPhasePayload;
  readonly memberIds: readonly string[];
  /** 成员详情；缺省时前端降级为只显数量 */
  readonly members?: readonly TeamMemberPayload[];
  /**
   * v2.9.2 · 该团队未完成的成员任务数（queued + running）。
   * 前端据此显示「团队成员执行中」，主 loop 结束但成员仍在跑时不显示为完成。
   */
  readonly pendingTaskCount?: number;
  /** 当前方案版本；无方案时缺省 */
  readonly planVersion?: number;
  /** 已配置的子智能体上限（UI 用于超限提示） */
  readonly maxSubAgents: number;
}

/** 方案成员（扁平结构，避免 shared 反向依赖 core） */
export interface OrgPlanMemberPayload {
  readonly name: string;
  readonly role: string;
  readonly duty: string;
  readonly reason: string;
}

/** 组织架构方案（以消息形式呈现，FR-2.2） */
export interface OrgPlanPayload {
  readonly version: number;
  readonly goal: string;
  readonly rationale: string;
  readonly parallelism: number;
  readonly members: readonly OrgPlanMemberPayload[];
}

/** 线程摘要（侧栏窗口列表用） */
export interface ThreadSummaryPayload {
  readonly threadKey: string;
  readonly kind: 'user-agent' | 'agent-agent' | 'group';
  /** 线程所属协作模式（团队模式的群聊只读） */
  readonly mode?: 'qa' | 'expert' | 'team';
  /** 显示标题，如「Alpha ↔ Agent-1」或「#dev」 */
  readonly title: string;
  readonly participantNames: readonly string[];
  /**
   * v2.7.4 · 参与者（含 id/role）：成员详情页要靠 `role='worker'` 的 id
   * 找到该成员这次运行的执行过程（subagent_event.agentId）。旧宿主不传时前端不展示。
   */
  readonly participants?: readonly { id: string; name: string; role: 'main' | 'worker' | 'user' }[];
  readonly messageCount: number;
  /** 最后一条正文摘要（≤ 60 字） */
  readonly lastText: string;
  readonly lastTs: number;
  /**
   * v2.2.1 · 是否还有更早的历史需要按需加载（FR-8.1 R2 / FR-8.2 R4）。
   *
   * `messageCount > THREAD_MESSAGE_PAGE` 时为 true。侧栏据此提示“按需加载”，
   * 而不是在快照里把全量消息推一遍。
   */
  readonly hasMore: boolean;
}

/** 线程消息（窗口详情视图用） */
export interface ThreadMessagePayload {
  readonly messageId: string;
  /** v2.2.1 · 单调递增序号（前端算空洞 / 排序用） */
  readonly seq: number;
  readonly senderId: string;
  readonly senderName: string;
  readonly text: string;
  readonly ts: number;
}

/** v2.2.1 · 线程消息分页响应（FR-8.2） */
export interface ThreadMessagesPayload {
  readonly threadKey: string;
  /**
   * v2.4.2 · 线程所属会话（必填）。
   *
   * 前端据此丢弃切会话后迟到的回包：否则旧会话的消息会被合并进
   * 新会话的缓冲，并按新会话落盘（与 `thread_spill` 同一套校验）。
   * 无法确定时显式传 `'default'`，由前端通配符规则接管。
   */
  readonly sessionId: string;
  /**
   * `replace` = 首屏 / 重载（清空后渲染）；
   * `append` = 增量（空洞补拉、载入更早），前端按 `seq` 去重合并。
   */
  readonly mode: 'replace' | 'append';
  readonly messages: readonly ThreadMessagePayload[];
  /** 该线程消息总条数（= `threads.seq`） */
  readonly totalCount: number;
  /** 更早的历史是否还有 */
  readonly hasMoreBefore: boolean;
}

/** 工作事件（时间线「工作」泳道） */
export interface WorkEventPayload {
  readonly eventId: string;
  readonly type: string;
  readonly ts: number;
  /** 展示标题，如「阶段变更」「裁决」 */
  readonly title: string;
  /** 副标题（因果链 / 目标等） */
  readonly detail?: string;
}

/** 进度快照（FR-7：5 字段，主智能体总结，非数据聚合） */
export interface ProgressSnapshotPayload {
  readonly teamId: string;
  /** 0–100，允许回退 */
  readonly percent: number;
  /** 一句话（≤60 字） */
  readonly summary: string;
  readonly updatedAt: number;
}

/**
 * v2.1.9 · 协作收件箱快照（宿主 → webview）。
 *
 * 为什么要推：主智能体空闲时，子代理发来的请示会静静躺在 `mailboxes`
 * 里，直到下一次任务第 1 轮才被消费。用户看侧栏只看到一条线程消息，
 * 不知道「Leader 还没看到」。按 FR-8.3「侧栏可见、不弹窗」给出计数。
 */
export interface CollabInboxPayload {
  readonly sessionId: string;
  /** Leader 邮箱中 `queued` 的条数（不含已取批的 delivered） */
  readonly leaderPending: number;
  readonly byThread: ReadonlyArray<{ threadKey: string; count: number }>;
}

/** 反馈处理结果（宿主 → webview，用于 Toast/追问卡片） */
type TeamFeedbackAction = 'create' | 'revise' | 'clarify' | 'hold';

export interface TeamFeedbackResultPayload {
  readonly teamId: string;
  readonly action: TeamFeedbackAction;
  /** action='clarify' 时的候选理解（最后一项固定为安全出口） */
  readonly candidates?: readonly string[];
  /** action='hold' 或拒绕时的说明 */
  readonly reason?: string;
}

/** 联网搜索配置推送 payload */
export interface SearchConfigPayload {
  /** Tavily API Keys（多个，每行一个） */
  tavilyKeys: string[];
  /** Bocha API Keys（多个，每行一个） */
  bochaKeys: string[];
  /** 默认搜索 Provider */
  defaultProvider: string;
}

/** 审批策略配置推送 payload（Extension → Webview，设置页「审批」Tab 数据源） */
export interface ApprovalPolicyConfigPayload {
  /** 是否已存在 .devseeker/approval-policy.yaml（未手动配置时 UI 展示默认策略） */
  fileExists: boolean;
  /** 生效默认表（yaml defaults 未配置项回退内置默认） */
  defaults: {
    read_only: 'auto' | 'confirm' | 'deny';
    workspace_write: 'auto' | 'confirm' | 'deny';
    destructive: 'auto' | 'confirm' | 'deny';
    network: 'auto' | 'confirm' | 'deny';
    external: 'auto' | 'confirm' | 'deny';
  };
  /** Bash 只读命令（safe）是否自动执行（yaml overrides 含 bash command_safety=safe 规则） */
  bashRead: boolean;
  /** Bash 写命令（risky）是否自动执行（yaml overrides 含 bash command_safety=risky 规则） */
  bashWrite: boolean;
}

/** 代码库索引（Embedding）配置推送 payload。数字字段 0/空串 = 未显式配置（使用各引擎默认值）。 */
export interface EmbedConfigPayload {
  /** 嵌入引擎：local-bert / dashscope / openai-compatible / ollama / bm25 */
  embedProvider: string;
  /**
   * 实际生效的引擎（可能与 embedProvider 不同：未显式选择引擎但填了 API Key
   * 会被提升为 dashscope；平台缺 ONNX 原生库会降级 bm25）。UI 据此提示用户。
   */
  effectiveEmbedProvider?: string;
  /** effectiveEmbedProvider 是否由「填了 API Key」自动提升而来 */
  promotedByApiKey?: boolean;
  /** 独立嵌入 API Key 是否已显式配置（明文不回传；false = 回退 qwenVl.apiKey） */
  embedApiKeySet: boolean;
  /** 嵌入服务端点（可选，空 = 使用引擎默认） */
  embedBaseUrl: string;
  /** 模型名（可选，空 = 使用引擎默认，如 nomic-embed-text） */
  embedModel: string;
  /** 向量维度（0 = 未显式配置） */
  embedDimension: number;
  /** 批次大小（0 = 未显式配置） */
  embedBatchSize: number;
  /** 超时毫秒（0 = 未显式配置） */
  embedTimeoutMs: number;
}

/** 索引探活结果 payload（Extension → Webview）。 */
export interface EmbedProbeResultPayload {
  ok: boolean;
  message: string;
  /** 探测返回的向量维度（云端模式） */
  dimension?: number;
}

/** 技能配置快照（Extension → Webview，设置页「技能」Tab 数据源）。 */
export interface SkillsConfigPayload {
  /** 是否加载用户级技能目录（devSeeker.skills.enableGlobal） */
  enableGlobal: boolean;
  /** 自定义用户级技能目录；空 = 默认 `~/.devseeker/skills` */
  globalDir: string;
  /**
   * `create_skill` 未显式指定 scope 时的默认落盘位置设置值。
   * `auto` = 跟随 enableGlobal：用户级目录可用即落用户级目录。
   */
  defaultScope: 'auto' | 'workspace' | 'global';
  /** 解析后的实际默认落盘范围（auto 已按 enableGlobal 展开；只读回显） */
  effectiveDefaultScope: 'workspace' | 'global';
  /** 解析后的实际用户级目录（只读回显；关闭开关时也展示，便于用户找到文件） */
  resolvedDir: string;
}

// ─────────── Extension → Webview ───────────

export interface ProviderStatusPayload {
  ok: boolean;
  providerId?: string;
  errorMessage?: string;
  /** 路由候选列表（UI 展示下拉选择，平铺格式兼容旧 UI） */
  availableProviders?: Array<{ id: string; displayName?: string }>;
  /** P1-2: 按双轨分组的 Provider 列表（新版 UI 使用） */
  groupedProviders?: {
    llm: Array<{ id: string; displayName: string; level: number; keyPoolSize: number }>;
    vllm: Array<{ id: string; displayName: string; level: number; keyPoolSize: number }>;
  };
  /** 当前用户偏好（未设置则为 null） */
  preferredProvider?: string | null;
  /** 路由决策原因（debug 展示） */
  routeReason?: string;
}

export interface HistoryMessage {
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string;
}

/** 成本汇总（Extension → Webview 推送） */
export interface CostSummaryPayload {
  session: {
    CNY: number;
    USD: number;
    promptTokens: number;
    completionTokens: number;
    calls: number;
  };
  total: {
    CNY: number;
    USD: number;
    promptTokens: number;
    completionTokens: number;
    calls: number;
  };
  /** W7b3 今日累计成本（按币种，不含 token 细节） */
  today?: {
    CNY: number;
    USD: number;
  };
  byProvider: Array<{
    providerId: string;
    currency: 'CNY' | 'USD';
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    cost: number;
    calls: number;
  }>;
  /** Step 18: 历史费用趋势数据 */
  history?: Array<{ date: string; CNY: number }>;
  /** Step 18: 预算告警文本 */
  budgetAlertMessage?: string;
}

/** 会话清单条目（UI 侧边栏） */
export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /** Step 13: 用户自定义标签 */
  tags?: string[];
  /** Step 13: 会话预览（前 100 字符） */
  preview?: string;
}

/** 索引进度（Extension → Webview） */
export interface IndexProgressPayload {
  phase: 'scanning' | 'chunking' | 'embedding' | 'saving' | 'done' | 'idle';
  filesTotal: number;
  filesDone: number;
  chunksTotal: number;
  chunksDone: number;
  message?: string;
}

/** 索引状态快照（Extension → Webview） */
export interface IndexStatusPayload {
  ready: boolean;
  fileCount: number;
  modelId?: string;
  /** M7-6 · 当前是否具备向量召回（'off' = 已降级 BM25/graph 词法检索，面板需显式标注"当前无向量召回"） */
  vectorRecall?: 'on' | 'off';
  /** W7d2 · 当前工作区绝对路径（用于 ready=false 时黄条展示，帮助用户诊断"扫到 0 files"） */
  workspaceRoot?: string;
  /** W7d3 · 已跑过 reindex 但扫到 0 源码文件 → 黄条改显"此工作区无源码"而非"未索引" */
  scannedButEmpty?: boolean;
  /** 上次自动重建失败的原因（黄条直接展示，避免用户只看到"未索引"猜不出原因） */
  lastError?: string;
  /** Step 19: 索引大小（字节） */
  indexSize?: number;
  /** Step 19: 索引起始时间 */
  startTime?: number;
  /** Step 19: 当前索引状态 */
  status?: 'idle' | 'indexing' | 'completed' | 'error' | 'paused';
  /** Step 19: 当前正在处理的文件 */
  currentFile?: string;
  /** Step 19: 嵌入模型名称 */
  modelName?: string;
  /** Step 19: 向量维度 */
  embeddingDimension?: number;
}

/** Mode 状态（Extension → Webview） */
export interface ModeStatusPayload {
  current: 'agent' | 'plan' | 'debug' | 'ask';
  available: Array<{ id: 'agent' | 'plan' | 'debug' | 'ask'; label: string; description: string }>;
  /** 最近一次 mode 变更原因（例如 switch_mode 批准、用户手动切） */
  lastChangeReason?: string;
  /**
   * Plan 模式下 plan 文档已就绪，等待用户决定是否切回 Agent 执行。
   * true 时 UI 应展示"切换到 Agent 执行"按钮（位于对话头部）。
   * undefined/false 时不展示。
   */
  planReady?: boolean;
  /** Step 6: 模式切换详情（仅自动切换时附带，用于 webview banner 展示） */
  switchDetail?: {
    from: 'agent' | 'plan' | 'debug' | 'ask';
    to: 'agent' | 'plan' | 'debug' | 'ask';
    reason: string;
    suggestion?: string;
  };
}

// ─────────── W7b4b · ask_user_question ───────────

/** 单个 Question（DESIGN §M11.5） */
export interface AskQuestionOption {
  label: string;
  description: string;
}

export interface AskQuestionItem {
  /** 短标签（chip 展示，≤12 字符） */
  header: string;
  /** 完整问题文本 */
  question: string;
  /** 2-4 个选项 */
  options: AskQuestionOption[];
  /** true 多选；缺省单选 */
  multiSelect?: boolean;
  /** 是否显示"其他"自定义输入框；默认 true（除非显式 false） */
  allowOther?: boolean;
}

/** Extension → Webview：发起一次询问 */
export interface AskQuestionPayload {
  /** 由工具生成的请求 id；UI 回填同一 id */
  requestId: string;
  questions: AskQuestionItem[];
}

// ─────────── 审批请求（Extension → Webview 内联卡片） ───────────

/** 审批请求 Payload（Extension → Webview） */
export interface ApprovalRequestPayload {
  requestId: string;
  toolCallId: string;
  toolName: string;
  safetyLevel: string;
  /** 命令风险级别：safe / risky / undefined（非命令工具） */
  riskLevel?: 'safe' | 'risky';
  reason: string;
  command?: string;
  argsPreview: string;
  allowRemember?: boolean;
  /** M7-5 · 交接门（git push/vsce/publish/deploy）前置密钥扫描的 findings（markdown 表格行，已掩码） */
  securityFindings?: string[];
}

// ─────────── W7b4b · Diff 预览 ───────────

/** 单个文件变更预览（DESIGN §M11.1 Diff 预览） */
export interface ToolDiffPayload {
  /** 对应的 toolCallId（用来把 diff 绑到 ToolCard） */
  toolCallId: string;
  toolName: string;
  /** 相对路径（相对 workspaceRoot） */
  relPath: string;
  /** unified diff 文本（含 `--- before / +++ after / @@ hunks @@`） */
  unified: string;
  /** 新增/删除行数（UI 统计徽标） */
  added: number;
  removed: number;
  /** 关联 step checkpoint id（点 Revert 按钮时回传） */
  checkpointId?: string;
  /** 文件是否新创建 */
  created?: boolean;
  /** 文件是否被删除 */
  deleted?: boolean;
  /** Diff 文本是否因过大被截断（大文件保护） */
  truncated?: boolean;
  /** 截断前的实际 hunk 总数 */
  totalHunks?: number;
  /** 截断后保留的 hunk 数量 */
  shownHunks?: number;
}

export type WebviewOutboundMessage =
  | { type: 'task_event'; event: TaskEvent }
  /**
   * v2.6 · 任务暂停态（FR-10.1 AC-10.1.3 / FR-10.2）。
   *
   * 只用于驱动顶部暂停横幅：`paused=false` 表示恢复/终止，UI 收起横幅。
   * `queued` 是暂停期间积压的用户消息条数（FR-10.2 R3）。
   */
  | { type: 'task_paused'; paused: boolean; queued: number }
  | { type: 'provider_status'; payload: ProviderStatusPayload }
  | { type: 'history'; messages: HistoryMessage[]; sessionId?: string }
  | { type: 'cost_summary'; payload: CostSummaryPayload }
  /** 会话库降级警告（initDb 失败 → 成本/历史不落盘，UI 顶部一次性提示） */
  | { type: 'cost_persist_warning'; message: string }
  | { type: 'session_list'; sessions: SessionSummary[]; currentSessionId?: string }
  | { type: 'reindex_progress'; payload: IndexProgressPayload }
  | { type: 'index_status'; payload: IndexStatusPayload }
  | { type: 'mode_status'; payload: ModeStatusPayload }
  /** M7-7 · 用户可见文案语言透传（'auto' 已在扩展端解析为具体 locale 标签再下发） */
  | { type: 'locale'; locale: string }
  /** W7b4b · 发起 ask_user_question */
  | { type: 'ask_question'; payload: AskQuestionPayload }
  /** 审批请求（Extension → Webview 内联卡片） */
  | { type: 'approval_request'; payload: ApprovalRequestPayload }
  /** W7b4b · 清除 pending 的弹窗（Stop / 新会话 / dispose 等场景，panel 侧已释放 Promise，
   *   但 webview 侧的弹窗 UI 需要主动关掉，否则残留在界面上且用户点击后答案被丢弃） */
  | { type: 'dismiss_pending_dialogs' }
  /** W7b4b · 工具写入的 diff 快照（write_file / search_replace） */
  | { type: 'tool_diff'; payload: ToolDiffPayload }
  /** W7b4b · revert 完成回执 */
  | {
      type: 'revert_step_result';
      checkpointId: string;
      ok: boolean;
      message?: string;
    }
  /**
   * 拒绝（reject_diff / reject_all_diffs）的执行回执。
   * 以 relPath 为路由键：覆盖“无 checkpoint 无法回滚”的场景（checkpointId 路由无法覆盖）。
   * 卡片契约 K5：UI 声明（已拒绝）必须等于实际动作（是否真回滚）。
   */
  | { type: 'reject_result'; relPath: string; ok: boolean; message?: string }
  /** W15.6 · hunk revert 完成回执 */
  | {
      type: 'revert_hunk_result';
      nonce: string;
      ok: boolean;
      message?: string;
    }
  /** W7e4 · todo 列表推送 */
  | { type: 'todo_list'; payload: TodoListPayload }
  /** 模型配置推送（Extension → Webview） */
  | { type: 'model_config'; payload: ModelConfigPayload }
  /** 动态模型列表推送（Extension → Webview） */
  | {
      type: 'provider_models_fetched';
      track: 'llm' | 'vllm';
      level: 1 | 2 | 3;
      provider: string;
      models: Array<{ id: string; name: string }>;
    }
  /** 连接测试结果推送（Extension → Webview） */
  | {
      type: 'provider_test_result';
      track: 'llm' | 'vllm';
      level: 1 | 2 | 3;
      ok: boolean;
      latencyMs?: number;
      error?: string;
    }
  /** W11.4 · run_preview 请求通知 webview 显示「打开预览」按钮 */
  | {
      type: 'preview_request';
      url: string;
      name: string;
      taskId: string;
      toolCallId: string;
    }
  /** W12.1 · 从 extension 侧向 Composer 追加草稿文本（Inline Edit / Cmd+K） */
  | {
      type: 'prefill_input';
      /** 要追加到输入框的文本（末尾会拼接，如已有内容则用空行分隔） */
      text: string;
      /** 每次调用生成的单调 id，用于 webview 判定「这是一次新的 prefill」以避免重复应用 */
      nonce: number;
      /** W15.4 · 标记本次 prefill 来自 Inline Edit，Composer 可据此调整 UI 提示 */
      isInlineEdit?: boolean;
    }
  /** W15.4b · Inline Edit 历史推送（extension → webview，响应 get_inline_edit_history 请求） */
  | {
      type: 'inline_edit_history';
      records: Array<{
        filePath: string;
        startLine: number;
        endLine: number;
        snippetPreview: string;
        userPrompt?: string;
        timestamp: number;
      }>;
    }
  /** Step 7: @ 上下文选择器搜索结果 */
  | { type: 'context_search_result'; query: string; items: ContextSearchItem[] }
  /** Step 12: Skill 命令列表 */
  | { type: 'skill_list'; skills: SkillInfo[] }
  /** Step 22: 记忆列表结果 */
  | { type: 'memory_result'; items: MemoryEntry[] }
  /** Step 22: 记忆已删除 */
  | { type: 'memory_deleted'; memoryId: string }
  /** 联网搜索配置推送（Extension → Webview） */
  | { type: 'search_config'; payload: SearchConfigPayload }
  /** 索引配置推送（Extension → Webview） */
  | { type: 'embed_config'; payload: EmbedConfigPayload }
  /** 技能配置推送（Extension → Webview，设置页「技能」Tab 数据源） */
  | { type: 'skills_config'; payload: SkillsConfigPayload }
  /** 审批策略推送（Extension → Webview，设置页「审批」Tab 数据源） */
  | { type: 'approval_policy_config'; payload: ApprovalPolicyConfigPayload }
  /** 索引探活结果推送（Extension → Webview，回应 probe_embed） */
  | { type: 'embed_probe_result'; payload: EmbedProbeResultPayload }
  /** 昵称推送（Extension → Webview，首次设置后推送用户自定义昵称） */
  | { type: 'nickname'; nickname: string }
  /** 最大循环轮次推送（Extension → Webview，ready / 进入设置 / 写盘确认三处回推） */
  | { type: 'max_turns'; maxTurns: number }
  /** 首启状态推送（Extension → Webview，回应 get_first_run_status） */
  | { type: 'first_run_status'; isFirstRun: boolean }
  /** 设置 → 通用 →「能力开关」当前值（ready / 进入设置 / 写盘确认三处回推） */
  | { type: 'general_prefs'; payload: GeneralPrefsPayload }
  /** 设置 → 协作当前值（ready / 进入设置 / 写盘确认三处回推） */
  | { type: 'collab_config'; payload: CollabConfigSnapshot }
  /** 团队列表快照（ready / 新建 / 阶段变更后推送） */
  | {
      type: 'teams_snapshot';
      sessionId: string;
      teams: readonly TeamSnapshotPayload[];
      /**
       * v2.7.5 · 其它会话里仍在执行的团队（当前会话为空时给侧栏提示）。
       *
       * 背景：团队按会话归属；升级/重载窗口后第一条消息会新建会话，
       * 旧会话的团队在侧栏"消失"（数据仍在库里）。侧栏据此提示可一键切回。
       */
      otherExecutingTeams?: readonly {
        teamId: string;
        name: string;
        sessionId: string;
        sessionTitle?: string;
      }[];
    }
  /**
   * v2.7.5 · 宿主主动切换了协作模式（如重载后恢复了「有执行中团队」的会话）。
   * 前端据此同步模式选择器，避免"团队还在但 UI 显示专家模式"。
   */
  | { type: 'collab_mode_changed'; mode: CollabMode }
  /** 线程列表快照（有 agent 间消息时推送） */
  | { type: 'threads_snapshot'; sessionId: string; threads: readonly ThreadSummaryPayload[] }
  /** 某窗口的消息列表（回推 get_thread_messages） */
  | { type: 'thread_messages'; payload: ThreadMessagesPayload }
  /**
   * v2.3.8 · 要求前端打开某个窗口（建好后主动跳转）。
   * v2.4.1 · `threadKey` 为空串表示「主智能体 = 主对话」，前端应回到主对话
   * （而不是打开一个 `dm--user--<leaderId>` 会话面板）。
   */
  | { type: 'open_thread'; threadKey: string }
  /**
   * v2.4.0 · 落盘缓存回包（内存无缓冲时秒开用）。
   * v2.4.2 · 带上 `sessionId`：前端据此丢弃切会话后迟到的回包，
   * 否则旧会话的缓存会被灌进新会话的缓冲。
   */
  | { type: 'thread_spill'; threadKey: string; sessionId: string; messages: readonly ThreadMessagePayload[] }
  /** 方案出炉（Leader 输出后推送，前端渲染 org_plan 卡片） */
  /**
   * 方案卡片（v2.3.5 增 state）：
   * - `pending`（默认）新方案或恢复旧方案，展示“待审批”；
   * - `approved` 同一 team 的卡片改为“已批准”，**不新增第二张卡**。
   */
  | {
    type: 'team_plan_ready';
    teamId: string;
    plan: OrgPlanPayload;
    text: string;
    state?: 'pending' | 'approved';
  }
  /** 反馈处理结果（决定 create / revise / clarify / hold） */
  | { type: 'team_feedback_result'; payload: TeamFeedbackResultPayload }
  /** 团队进度（FR-7：只在关键节点推送） */
  | { type: 'progress_snapshot'; payload: ProgressSnapshotPayload }
  /** v2.1.9 · 协作收件箱（Leader 待处理消息数，侧栏徽标数据源） */
  | { type: 'collab_inbox'; payload: CollabInboxPayload }
  /** 工作事件列表（时间线「工作」泳道数据源） */
  | { type: 'work_events_snapshot'; sessionId: string; events: readonly WorkEventPayload[] }
  /** 导出完成（FR-9.3）：dir = 产物目录，供 UI 提示/打开 */
  | {
    type: 'export_collab_result';
    ok: boolean;
    dir?: string;
    message: string;
  };
