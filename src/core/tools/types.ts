/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 工具层类型
 *
 * 来源：DESIGN §M9.2
 */

import type { ToolSchema } from '../../providers/types.js';

/** 工具安全分级（DESIGN §M9.5） */
export type ToolSafetyLevel =
  | 'read_only' //       read_file / list_dir / grep_code / search_*
  | 'workspace_write' // create_file / search_replace / delete_file
  | 'destructive' //     rm / drop / reset —— 必须 dangerous=true
  | 'network' //         fetch_content / search_web
  | 'external'; //       run_in_terminal / MCP / skill

/**
 * 工具执行上下文。
 * 随 TaskLoop 注入，给工具访问工作区、取消信号、日志等。
 */
import type { FileStateCache } from './file-state-cache.js';
import type { TaskEvent } from '../../shared/protocol.js';

/**
 * 子代理能力策略（由 runner 按 def 注入到子代理 loop 的 ToolContext）。
 *
 * 设计目标：子代理**自动执行、不弹审批**；约束在工具层硬执行——
 * 不改工作区 + 不越出角色范围，而不是靠用户看着。
 * 主 Agent 不设置此字段（undefined = 无约束）。
 */
export interface DelegateCapabilityPolicy {
  /** 子代理角色名（Browser / Verify / Debug...，用于拒绝提示与审计） */
  role: string;
  /** 是否允许 bash 修改工作区。子代理为只读角色 → 恒 false（保留字段以便未来扩展） */
  allowBashWrite: boolean;
  /** read_file 允许的路径前缀（相对 workspaceRoot，带 / 为目录，否则精确文件）；缺省 = 全工作区 */
  readPathPrefixes?: readonly string[];
  /** 网络工具允许的 host 白名单（支持子域后缀匹配）；缺省 = 不限 */
  urlHostWhitelist?: readonly string[];
}

export interface ToolContext {
  /** 工作区根路径（绝对路径）。若未打开工作区则为 undefined */
  workspaceRoot: string | undefined;
  /** 取消信号：工具必须遵守 */
  signal: AbortSignal;
  /** 本轮任务唯一 id */
  taskId: string;
  /** 调用的具体 tool_call_id（来自 LLM） */
  toolCallId: string;
  /**
   * 调用方 agentId（v2.1.3 · 设计 §7.2 前提）。
   *
   * - 主 loop 为 `'leader'`；
   * - 子代理为 `agent-<hex>`（由 `Agent` 工具生成并透传）。
   *
   * 为什么必须有：`send_message` 的发送者、@ 义务的 issuer、发送守卫的
   * 频率计账都需要真实身份。之前缺失导致所有 agent 间消息 sender 一律记为
   * `leader`，子→子消息归属完全错位。
   */
  agentId?: string;
  /** §8.11.2 · 文件变更冲突检测缓存；undefined 时不检测 */
  fileStateCache?: FileStateCache;
  /**
   * 可选的实时输出回调。
   * 工具可在执行期间调用此函数推送中间输出（如 bash 的终端行输出）。
   * 回调的字符串会被累积到 tool_exec_end 的 contentPreview 中，
   * 同时通过 tool_exec_output 事件实时推送到 UI。
   */
  emitOutput?: (output: string) => void;
  /**
   * 可选的嵌套子任务事件回调（Agent 工具转发 SubAgent 内部进度）。
   * 与 emitOutput 分工：emitOutput 是「本工具的文本输出」，会累积进本卡片
   * contentPreview；emitChildEvent 是「派生出的子任务结构化事件」，由 webview
   * 子代理卡片渲染，不污染本卡片结果区、不进 history。
   */
  emitChildEvent?: (ev: TaskEvent) => void;
  /**
   * 可选：向主 loop 注入「下一轮上下文便签」（如后台子代理完成回报）。
   * 与 emitOutput/emitChildEvent 的关键区别：这是**进入 LLM 上下文**的旁路
   * （history + 下一轮请求），用于把异步结果喂回主 Agent，而非只给 UI 看。
   */
  injectContext?: (text: string) => void;
  /** 子代理能力策略（主 Agent 不设；见 DelegateCapabilityPolicy） */
  delegate?: DelegateCapabilityPolicy;
  /**
   * 内部工具调用标记（如自动 Review / 验证子代理）：不应触发用户可见的
   * 「成员认领 / 可继续注册」等外部副作用。
   */
  internal?: boolean;
}

/**
 * 统一工具接口。
 *
 * 契约：
 * - execute 必须是 pure async 函数，不得 throw 非 AgentError 的异常
 * - 超时/取消由外层 ToolRunner 包装，工具实现 respect signal
 * - dangerous=true 的工具必须等待 UI 用户确认（MVP 可走自动拒绝）
 */
export interface ITool<A = Record<string, unknown>, R extends ToolResult = ToolResult> {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>; // JSON Schema
  readonly safetyLevel: ToolSafetyLevel;
  /**
   * 是否由 MCP 适配器注册（外部工具）。
   * core 档位只对 MCP 工具豁免白名单，不能把所有 external 工具（如 browser_* 别名）
   * 一并放进默认工具面。
   */
  readonly isMcp?: boolean;
  /**
   * 可选：按**单次调用参数**细化安全级（聚合工具专用）。
   *
   * 静态 `safetyLevel` 必须是**最严的那一档**（本字段缺失/抛错/返回非法值时回退到它）。
   * 求值入口统一是 `tools/safety-level.ts#effectiveSafetyLevel`：
   * - `ToolRunner` 的审批决策；
   * - 审批卡展示的安全级；
   * 两处若直接用 `tool.safetyLevel`，聚合工具的只读操作会被要求确认，
   * 而一旦用户"记住"就把同一工具的写操作也放行了（R20）。
   */
  resolveSafetyLevel?(args: A): ToolSafetyLevel;
  readonly dangerous?: boolean;
  /**
   * 交互类工具标记：该工具的执行本身就是「向用户征询」（弹出交互卡片并等待回答）。
   *
   * 语义有两条，都源自「这段耗时属于人类而不属于机器」：
   *
   * 1. **永不进入审批门**。对「向用户提问」再叠加一次「是否允许提问」的审批是
   *    范畴错误——审批门的职责是让用户对 AI 的行为把关，而交互类工具的执行就是
   *    把关本身。叠加的后果是双重弹窗：用户先看到一个只有工具名 + JSON 参数预览的
   *    技术审批卡，既没有选项也没有输入框，很容易误点「拒绝」，此后真正的交互卡片
   *    永远不会出现，LLM 只能收到一条「被用户拒绝」然后自行猜测。
   *    注意：本标记只豁免 confirm 审批，不豁免 deny（安全策略硬拒绝仍然生效）。
   *
   * 2. **不设执行超时**（除调用方显式传入 RunToolOptions.timeoutMs）。用挂钟给人类
   *    思考计时是错的，而 ToolRunner 的 withTimeout 只是 race：超时后底层 Promise
   *    仍在跑、弹窗仍在 UI 上，用户随后提交的答案会 resolve 一个已被丢弃的 Promise，
   *    答案静默丢失且 LLM 已经带着「执行超时」往下走了。中止由 ctx.signal 负责。
   *
   * 实现交互类工具时必须保证：bridge 与 ctx.signal 竞速，signal abort 后能立即返回。
   */
  readonly interactive?: boolean;
  /**
   * 工具级默认执行超时（ms）。
   * 优先级：RunToolOptions.timeoutMs > tool.executionTimeoutMs > DEFAULT_TOOL_TIMEOUT_MS。
   * 用于 Agent / bash / search_web 等默认 30s 不够的长超时工具。
   */
  readonly executionTimeoutMs?: number;

  /**
   * 可选：超时后回查是否已实际生效。
   *
   * 背景：ToolRunner 的 withTimeout 只做竞速、**不取消**底层 execute 的 Promise（见本文件
   * interactive 注释）。本地 fs 写入类工具（write_file / append_file / search_replace）在
   * Windows 上可能因 Defender 实时扫描、tsc/vitest 监听器占用句柄、libuv 线程池争用而被
   * 推迟到超时判定之后才落盘 → 造成「报了 TOOL.EXEC.TIMEOUT，但文件其实写成了」的假阴性，
   * 诱导 LLM 无谓重试或误判状态。
   *
   * 实现者据 args / ctx / sinceMs（本次调用发起时的墙钟毫秒）判断操作是否已在该窗口内
   * 生效：已生效返回一个成功 ToolResult（附确认说明），无法确认返回 null（维持超时判定）。
   * 只对幂等、可通过文件系统状态回查的写类工具实现；纯读或有副作用无法回查的工具不应实现。
   */
  verifyTimeoutSuccess?(args: A, ctx: ToolContext, sinceMs: number): Promise<ToolResult | null>;

  execute(args: A, ctx: ToolContext): Promise<R>;
}

/**
 * 工具执行结果（序列化形式）。
 * 给 LLM 的最终字符串由 formatForLLM 产出。
 */
export interface ToolResult {
  ok: boolean;
  /** 给 LLM 看的文本内容 */
  content: string;
  /** 可选结构化数据（UI 渲染用，不发回 LLM） */
  display?: Record<string, unknown>;
  /** 错误码（失败时） */
  errorCode?: string;
}

/** 将 ITool 转为 Provider 需要的 ToolSchema */
export function toToolSchema(tool: ITool): ToolSchema {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}
