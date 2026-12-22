/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11/12 · TaskLoop 公共配置与结果类型（从 loop.ts 拆出，loop.ts 保持 re-export 兼容）。
 */

import type { IProvider } from '../../providers/base.js';
import type { Message, ToolCall } from '../../providers/types.js';
import type { RequestLimits } from '../../providers/request-budget.js';
import type { ToolApprovalGate, ToolRegistry } from '../tools/registry.js';
import type { ApprovalAuditSink } from '../tools/approval-audit.js';
import type { ITool, ToolResult, DelegateCapabilityPolicy } from '../tools/types.js';
import type { AgentSampling } from './agent-defaults.js';
import type { TaskBudgetConfig } from './task-convergence.js';
import type { TaskEvent } from './events.js';
import type { HookManager } from '../hooks/index.js';
import type { ContextManager, TokenUsageCalibrator } from '../context/index.js';
import type { GraphIndexLike, VerificationConfig } from '../verification/index.js';
import type { TodoItem } from '../../shared/protocol.js';

/** 工具过滤器（Mode 白名单专用）。返回 true 表示该工具在当前上下文可用。 */
export type TaskLoopToolFilter = (
  tool: Pick<ITool<unknown, ToolResult>, 'name' | 'safetyLevel'>,
) => boolean;

/** P0-1 · 单个工具调用的执行结果（供归并段统一处理） */
export interface ToolOutcome {
  call: ToolCall;
  args: Record<string, unknown>;
  /** 失败阶段：空参数 / Mode 过滤 / JSON 解析失败 / 重复调用拦截 / 已执行 */
  phase: 'empty-args' | 'filtered' | 'parse-error' | 'repeat-blocked' | 'executed';
  ok: boolean;
  content: string;
  errorCode?: string;
  /** phase='parse-error' 时的原始解析错误 */
  parseError?: string;
  /** 工具返回的结构化数据（不发回 LLM，仅程序侧消费，如子代理编辑清单） */
  display?: Record<string, unknown>;
}

/** P0-1 · 一轮内的执行分组：并行组（只读/网络）或串行单调用 */
export interface ToolExecGroup {
  kind: 'parallel' | 'serial';
  calls: ToolCall[];
}

export interface CompactionCheckpointDraft {
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly summary: string;
  readonly removedMessages: readonly Message[];
  /** v3.6.2 · 追加式压缩事件的 before/after 快照，用于真正回放。 */
  readonly beforeMessages?: readonly Message[];
  readonly afterMessages?: readonly Message[];
  readonly reason: 'semantic-byte' | 'semantic-turn' | 'mechanical-heavy' | 'mechanical-byte';
  readonly rangeStart?: number;
  readonly rangeEnd?: number;
  readonly providerId?: string;
  readonly model?: string;
  readonly usage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly cachedTokens?: number;
  };
  readonly beforeBytes?: number;
  readonly afterBytes?: number;
  /** 替换消息里的稳定标记，便于后续回放/投影识别。 */
  readonly marker?: string;
}

export interface TaskLoopConfig {
  provider: IProvider;
  toolRegistry: ToolRegistry;
  systemPrompt: string;
  /** 可选：工作区根路径（工具执行需要） */
  workspaceRoot?: string;
  /**
   * 可选：调用方 agentId（v2.1.3）。主 loop 为 `'leader'`，子代理为 `agent-<hex>`。
   * 透传到每次工具调用的 `ToolContext.agentId`，供 `send_message` 与发送守卫使用。
   */
  agentId?: string;
  /**
   * 可选：轮边界安全点回调（设计 §6.3 SP-1）。
   *
   * 返回非空文本时，作为一条 user 消息写入 history（与 `steerUser` 同型），
   * 并 emit `steering_applied`。协作关闭时由面板直接不提供该回调（零开销）。
   */
  onSafePoint?: (turn: number) => string | null;
  /**
   * 可选：轮结束回调（v2.6 · 中断恢复）。
   *
   * 在一轮真正收尾（assistant 文本 + tool 结果都已进 history）后调用，
   * 由面板把 history 快照落库。为什么需要：任务收尾才 `persistCurrentSession`
   * 时，扩展宿主被 kill 会丢掉本轮全部消息，重启后无法从中断点继续。
   *
   * 回调必须是同步、非阻塞的（面板侧自行做异步串行化），异常不得影响主循环。
   */
  onTurnEnd?: (turn: number) => void;
  /** 可选：最大循环次数，默认 150（rc.4 从 25 提升） */
  maxTurns?: number;
  /** Phase 2 · 任务级 token/时长预算与无进展收敛配置 */
  taskBudget?: TaskBudgetConfig;
  /** 可选：外部发射事件（UI 消费） */
  onEvent?: (event: TaskEvent) => void;
  /** 可选：恢复历史（session 加载时用） */
  initialMessages?: Message[];
  /** 可选：Hook 管理器（W5） */
  hookManager?: HookManager;
  /** 可选：工具审批门（所有 safetyLevel 触发） */
  approvalGate?: ToolApprovalGate;
  /** 可选：审批审计日志 sink */
  auditSink?: ApprovalAuditSink;
  /** 可选：审批策略覆写（从 .devseeker/approval-policy.yaml 加载） */
  approvalOverrides?: import('../tools/approval-policy-loader.js').ToolOverride[];
  /** 可选：审批策略默认值覆写（从 .devseeker/approval-policy.yaml defaults 加载） */
  approvalPolicyTable?: Partial<import('../tools/approval-policy.js').ApprovalPolicyTable>;
  /**
   * 可选：工具白名单过滤器（W6b1 Mode 调度）
   * - 用于按当前 Mode（Plan/Ask）只暴露只读工具给 LLM
   * - 执行时二次校验：LLM 若调了非白名单工具，直接返回拒绝结果（不走到 tool.execute）
   */
  toolFilter?: TaskLoopToolFilter;
  /**
   * 可选：子代理能力策略（runner 注入到子代理 loop）。
   * 透传到每次工具调用的 ToolContext.delegate，由 bash / read_file / 网络工具
   * 在工具层执行只读约束（子代理自动执行、不弹审批）。主 loop 不设。
   */
  delegate?: DelegateCapabilityPolicy;
  /** 可选：Context 管理器（W8）；不传则不压缩 */
  contextManager?: ContextManager;
  /** v3.6.0 · 请求体字节预算（主 agent 设置注入，子 agent 继承） */
  requestLimits?: RequestLimits;
  /** v3.6.2 · provider usage 校准器（与 ContextManager 共用一个实例）。 */
  tokenCalibrator?: TokenUsageCalibrator;
  /** v3.6.1 · 压缩检查点回调（写回 history 前上报原始被替换消息） */
  onCompactionCheckpoint?: (draft: CompactionCheckpointDraft) => void;
  /**
   * 可选：本次 TaskLoop 生命周期内所有轮次强制走指定模型 id（W15.5 Auto-Thinking-Router）。
   * 典型用法：panel 侧探测到需 reasoning → 传 deepseek-v4-pro（DeepSeek V4-Pro），
   * Provider.createMessage 收到后通过 options.modelOverride 切模型。
   * 未传则走 Provider 的默认 model。
   */
  modelOverride?: string;
  /**
   * 可选：CodebaseIndex（§8.15.1 编辑上下文检索用）。
   * 不传时跳过编辑上下文注入。
   */
  codebaseIndex?: {
    search(query: string, topK?: number): Promise<{ filePath: string; text: string; startLine: number }[]>;
  };
  /**
   * §8.15.1 · 编辑上下文增强源（图索引 / LSP 文档符号）。
   * 与 codebaseIndex 独立：生产环境索引可能懒加载或图先就绪，
   * 任一来源可用即可生成 `<edit_context>`。
   */
  editContext?: {
    graph?: {
      findSymbolsByFile?(filePath: string, limit?: number): Array<{
        name: string;
        kind: string;
        filePath: string;
        startLine: number;
        endLine?: number;
        scope?: string;
      }>;
    };
    getDocumentSymbols?: (relPath: string) =>
      | Promise<readonly { name: string; kind: string; line: number }[] | undefined>
      | readonly { name: string; kind: string; line: number }[]
      | undefined;
  };
  /**
   * DebugModeGate，在 Debug 模式下拒绝无证修改。
   * 接收工具名，返回 'allow' 或 'block'。
   * 由调用方（panel.ts）维护 hasEvidence 状态和 Mode 判断。
   */
  debugModeGate?: (toolName: string) => { verdict: 'allow' | 'block'; message?: string };
  /**
   * CVW 验证门（docs/verification-workflow-optimization-plan.md）。
   *
   * 不传 → 门全关，行为与历史版本完全一致（子代理 loop 即走此路径，避免双重门）。
   */
  verification?: {
    config: VerificationConfig;
    /** 可选图索引：约定映射未命中时用反向依赖定位测试 */
    graphIndex?: GraphIndexLike | undefined;
  };
  /**
   * WP-08 · 自动只读 Review：任务收尾前对变更≥minEditedFiles 的任务
   * 派发一次 reviewer 子代理，把审查报告作为下一轮输入（只拦一次，不无限循环）。
   * 不传 → 关闭（子代理 loop 默认不传）。
   */
  review?: {
    enabled?: boolean;
    /** 触发阈值：编辑文件数 >= 该值（默认 2） */
    minEditedFiles?: number;
    /** 子代理超时（ms，默认 150000） */
    timeoutMs?: number;
  };
  /**
   * MM-2 · 视觉回路（截图回灌模型）。
   *
   * 不传 → 不回灌，行为与历史版本完全一致（子代理 loop 默认不回灌，避免抢占父任务上下文）。
   */
  vision?: {
    /** 单任务回灌张数上限（默认 8）；超出后不再往 history 塞图，只告知模型 */
    maxImagesPerTask?: number;
  };
  /**
   * M3.8 · session 级已有 todo 快照（stale_todo 运行时提醒的数据源基线）。
   * panel 在构造时传入 getTodos()；子代理 loop 不传。
   */
  initialTodos?: TodoItem[];
  /**
   * M1-A · 采样参数（temperature / topP / maxTokens）。
   * 不传则走 `agent-defaults.ts` 的编码代理推荐值（0.2 / 0.95 / 16384）。
   * 之前不传时全部走服务端默认（DeepSeek 系 temperature=1.0），导致重跑结果漂移。
   */
  sampling?: Partial<AgentSampling>;
  /** M1-B · 思考档位覆盖（不传则走 Provider 自身配置） */
  thinking?: 'on' | 'off';
  /**
   * M1-B · 推理强度。传 `auto` 时按 `evaluateTaskComplexity` 判定：
   * spec→high / plan→medium / vibe→low。
   */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'auto';
  /**
   * M3-H · 同轮最多并行的 `Agent` 调用数，默认 3（`devSeeker.subagent.parallelLimit`）。
   * 只读子代理本就可并行；加限额避免一次派十个子代理把 provider 配额与上下文同时打满。
   */
  agentParallelLimit?: number;
  /**
   * v1.6 · 工具参数级守卫（成员受限写）。
   *
   * `toolFilter` 只能按**工具名**过滤；写作用域需要看参数里的路径，
   * 所以在执行前再过一道。返回非空字符串 = 拒绝（内容回给模型）。
   */
  toolGuard?: (input: {
    readonly name: string;
    readonly args: Record<string, unknown>;
  }) => string | null;
  /**
   * v2.6 · 工具落定回调（成功、失败、被过滤都会触发一次）。
   *
   * `toolGuard` 是同步前置检查，拿不到"执行结束"的时机；成员写锁必须成对释放，
   * 否则锁表会一直持有旧 owner（同一文件后续写入被误拒）。抛错不影响主流程。
   */
  onToolSettled?: (input: {
    readonly name: string;
    readonly args: Record<string, unknown>;
    readonly ok: boolean;
    /** v3.9.4 · 失败阶段，调用方区分「守卫拒绝」与「已执行但结果失败」 */
    readonly phase?: ToolOutcome['phase'];
  }) => void;
}

