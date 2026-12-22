/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * TaskLoop —— 单会话对话循环
 *
 * 来源：DESIGN §1.2 架构图 "Task Loop: prompt→LLM→tool→repeat"
 *
 * 职责：
 * 1. 维护消息历史（MessageHistory）
 * 2. 驱动 Provider.createMessage 流式拉取响应
 * 3. 识别工具调用 → 调用 ToolRunner → 把 tool 结果塞回历史
 * 4. 循环直到 stop/length 或 max_turns
 * 5. 对外发射 TaskEvent 给 UI
 *
 * MVP 不做：
 * - Mode 调度（M7）、子代理（M8）、Router（M2）
 * - Checkpoint / Rollback（M15）
 * - Skills / Rules 动态加载（M9.3 / M13）
 */

import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fsSync from 'node:fs';
import { isAbsolute, resolve as resolvePath, relative as relativePath } from 'node:path';
import type { IProvider } from '../../providers/base.js';
import type { StreamEvent, ToolCall, Message } from '../../providers/types.js';
import type { RequestLimits } from '../../providers/request-budget.js';
import { ToolRegistry, ToolRunner } from '../tools/registry.js';
import { isEvidenceTool } from '../tools/debug-mode-gate.js';
import { summarizeToolOutput } from '../tools/output-limits.js';
import {
  fingerprintToolCall,
  shouldBlockRepeat,
  shouldBlockStuckCommand,
  applyRepeatBlock,
  buildRepeatBlockMessage,
  buildStuckBlockMessage,
  MAX_CONSECUTIVE_STUCK_BASH,
  RepeatReminderTracker,
  type RepeatRecord,
} from './repeat-guard.js';
import { EDIT_TOOL_NAMES, extractEditTargets } from '../tools/edit-tools.js';
import { TaskLedger } from './task-ledger.js';
import {
  TaskProgressTracker,
  checkTaskBudget,
  formatTaskBudgetViolation,
} from './task-convergence.js';
import type { ToolResult, DelegateCapabilityPolicy } from '../tools/types.js';
import { MessageHistory } from './history.js';
import { resolveAgentSampling, pickSampling, type AgentSampling } from './agent-defaults.js';
import { AgentRunMetricsAccumulator, appendRunMetrics } from '../metrics/agent-run-metrics.js';
import type { TaskEvent } from './events.js';
import { AgentError, ErrorCodes, toAgentError } from '../errors/index.js';
import { CompactionLock, ContextManager, groupTurns, buildMechanicalSummary, estimateTokens, estimateRequestTokens, estimateToolSchemaTokens, summarizeMessagesWithProvider, type TokenUsageCalibrator } from '../context/index.js';
import {
  splitForSemanticCompaction,
  compactMessagesToByteBudget,
  serializedBytes,
} from '../../providers/request-budget.js';
import {
  HealingTracker,
  tryHeal as tryHealTool,
} from '../self-healing/tool-healing.js';
import { DynamicPromptModifier } from '../self-healing/dynamic-prompt-modifier.js';
import { detectAmbiguity } from './ambiguity-detector.js';
import { FileStateCache } from '../tools/file-state-cache.js';
import {
  evaluateTestIntegrity,
  formatTestIntegrityViolations,
  type TestIntegrityViolation,
} from '../verification/test-integrity.js';
import { snapshotTestFiles } from '../verification/test-baseline.js';
import {
  snapshotTestConfig,
  evaluateTestConfigIntegrity,
  type TestConfigSnapshot,
} from '../verification/test-config-baseline.js';
import { isTestPath } from '../verification/test-targeting.js';
import { buildAutoReviewPrompt, formatAutoReviewMessage } from './auto-review.js';
import type {
  TaskLoopConfig,
  CompactionCheckpointDraft,
  TaskLoopToolFilter,
  ToolOutcome,
  ToolExecGroup,
} from './loop-config.js';
import {
  truncateArgsRawForHistory,
  resolveReasoningEffort,
  resolveGroupConcurrency,
  DEFAULT_MAX_TURNS,
  parseToolArgs,
  truncate,
  getEffectiveModelOverride,
} from './loop-helpers.js';

export type {
  TaskLoopConfig,
  CompactionCheckpointDraft,
  TaskLoopToolFilter,
} from './loop-config.js';
export {
  truncateArgsRawForHistory,
  resolveReasoningEffort,
  MAX_AGENT_PARALLEL_HARD_CAP,
  resolveGroupConcurrency,
} from './loop-helpers.js';

import {
  buildEditContextForTurn,
  injectPostEditDiagnostics,
  injectPostEditVerification,
} from './edit-hooks.js';
import type {
  HookManager,
  PreTaskPayload,
  PostTaskPayload,
  OnErrorPayload,
} from '../hooks/index.js';
import { getLogger } from '../../infra/logger.js';
import { StreamingFileWriter } from '../tools/streaming-file-writer.js';
import { sleepWithAbort } from '../retry/backoff.js';
import { runConcurrent } from '../subagent/thread-pool.js';
import { ReminderInjector, RULE_STALE_TODO } from '../prompts/reminder-injector.js';
import type { TodoItem } from '../../shared/protocol.js';
import {
  buildCompletionFallbackSummary,
  buildGatePrompt,
  buildUnverifiedWarning,
  buildEvidenceGuidance,
  computeAffectedTests,
  createUiEvidenceState,
  decideGate,
  decideTier,
  detectTestPlan,
  evaluateEvidence,
  isDocOnlyChange,
  isVerificationCommand,
  matchesCommand,
  observeUiEvidence,
  parseTestOutput,
  parseVerifyReport,
  renderTestSummary,
  shouldEscalateBrowserVerify,
  uiEvidenceSatisfied,
  type EvidenceSignals,
  type GraphIndexLike,
  type TargetingResult,
  type TestPlan,
  type TestRunSummary,
  type UiEvidenceState,
  type VerificationConfig,
  type VerificationState,
} from '../verification/index.js';

const log = getLogger('task.loop');

/**
 * 成功后也需要把结果截断写入 contentPreview 的工具（用于卡片展示）。
 * get_terminal_output：轮询后台终端的输出——此前只进 LLM、UI 永远空白（卡片契约 H7）。
 */
const RESULT_PREVIEW_TOOLS: ReadonlySet<string> = new Set(['get_terminal_output']);
/** 上述工具的成功结果预览截断长度（与子代理 textTail / H5 策略对齐） */
const RESULT_PREVIEW_MAX = 2000;

/**
 * 累积 tool_call 解析状态（来自 stream 增量事件）
 */
interface ToolCallAccumulator {
  id: string;
  name: string;
  /** 用数组累积 delta，避免 ConsString 深层树导致 V8 扁平化阻塞 */
  argsParts: string[];
  /** 上次调用流式写入器的时间：避免每个 delta 都 join 全部 parts（O(n²)） */
  lastStreamWriteAt: number;
}

/** 语义摘要输出预算：8192 在长历史/思考模式下常被 length 截断，提升到 16K 并关闭思考 */
const SEMANTIC_SUMMARY_MAX_TOKENS = 16_384;

export class TaskLoop {
  readonly taskId: string;
  private readonly provider: IProvider;
  private readonly toolRegistry: ToolRegistry;
  private readonly toolRunner: ToolRunner;
  private readonly history: MessageHistory;
  private workspaceRoot: string | undefined;
  /** 指标始终写主工作区，避免任务 worktree 的 .devseeker 被清理后丢统计。 */
  private readonly metricsRoot: string | undefined;
  private maxTurns: number;
  private readonly taskMaxTokens: number;
  private readonly taskMaxDurationMs: number;
  private readonly taskNoProgressTurns: number;
  private readonly progressTracker = new TaskProgressTracker();
  private lastProgressTestSignature = '';
  private readonly onEvent?: (event: TaskEvent) => void;
  private readonly hookManager?: HookManager;
  /** W15.8 · 流式文件写入器 — 在 tool_args_delta 阶段实时写磁盘 */
  private streamingWriter: StreamingFileWriter | undefined;
  /** P0-7 · 实时 Diff 渲染 — 在 tool_args_delta 阶段实时渲染到编辑器 */
  private readonly toolFilter?: TaskLoopToolFilter;
  /** v1.6 · 参数级守卫（写作用域） */
  private readonly toolGuard?: TaskLoopConfig['toolGuard'];
  private readonly onToolSettled?: TaskLoopConfig['onToolSettled'];
  private readonly contextManager?: ContextManager;
  private readonly requestLimits?: RequestLimits;
  private readonly tokenCalibrator?: TokenUsageCalibrator;
  private readonly onCompactionCheckpoint?: (draft: CompactionCheckpointDraft) => void;
  /** 任务台账：跨折叠保留“已读/已改/失败命令”，每轮尾部注入。 */
  private readonly ledger: TaskLedger;
  /** 当前轮次（工具结果记入台账时使用）。 */
  private currentTurn = 0;
  /** v3.6.1 · 当前任务在 history 中的起始下标（send 入口记录） */
  private taskStartIndex = 0;
  /** v3.6.1 · 字节压力语义摘要：无可摘要内容时置位，避免每轮空转 */
  private semanticByteCompactionAttempted = false;
  /** 每任务最多成功执行几次语义字节压缩；长任务需要多次摘要，不能一次就永久关闭。 */
  private semanticByteCompactionCount = 0;
  /** medium 级别语义摘要的冷却起点；避免每轮都额外调用一次 LLM 摘要。 */
  private lastSemanticTurnSummaryAt = 0;
  /** turn 级语义摘要连续失败次数；达到阈值后本任务熔断，避免每轮重复白付摘要生成 */
  private semanticTurnSummaryFailures = 0;
  /** 上次把字节压缩结果写回 history 的时间；用于避免每轮都改写上下文。 */
  private lastBudgetPersistAt = 0;
  /** 失败最多重试一次；达到上限后不再额外调用 LLM。 */
  private semanticByteCompactionFailures = 0;
  /** v3.9.5 · 请求体超限/Provider payload 错误后的历史折叠重试次数（防无限循环）。 */
  private contextRecoveryRetries = 0;
  private static readonly MAX_CONTEXT_RECOVERY_RETRIES = 2;
  /** 同一 history 的压缩事务互斥锁。 */
  private readonly compactionLock = new CompactionLock();
  /** W15.5 · 本 Loop 所有轮次透传到 provider.createMessage 的 modelOverride */
  private readonly modelOverride?: string;
  /** M1-A · 采样参数（已归一化；未配置则为编码代理推荐值） */
  private readonly sampling: AgentSampling;
  /** M1-B · 思考档位覆盖（undefined = 走 Provider 配置） */
  private readonly thinkingOverride?: 'on' | 'off';
  /** M1-B · 每任务生效的推理强度（send() 开始时按任务复杂度解析） */
  private effectiveReasoningEffort: 'low' | 'medium' | 'high' | undefined;
  /** M1-B · 用户配置的推理强度（含 auto） */
  private readonly reasoningEffortSetting?: 'low' | 'medium' | 'high' | 'auto';
  /** §8.15.1 · 编辑上下文检索 */
  private readonly codebaseIndex?: TaskLoopConfig['codebaseIndex'];
  private readonly editContext?: TaskLoopConfig['editContext'];

  /**
   * 当前任务的 AbortController —— UI Stop 按钮触发。
   * 构造即创建（而非等到 send()），使 Panel 在 `taskLoop = loop` 之后、
   * `loop.send()` 真正开跑之前收到的 abort 也能被记录，不被静默丢弃。
   */
  private abortController: AbortController | null = new AbortController();
  private running = false;
  /**
   * 用户是否点过 Stop。独立于 abortController（后者在 send() 的 finally 中被置 null），
   * 供 Panel 在 send() 返回后判定"这是用户主动中止"从而跳过 fallback 重启。
   */
  private userAborted = false;
  /** 工具侧自愈计数器（W7b5a）—— TaskLoop 生命周期复用，send() 结束 clear */
  private readonly healingTracker = new HealingTracker();
  /** W15.3 · 动态 prompt 修正器 —— 重复错误模式触发 system prompt 约束注入 */
  private readonly promptModifier = new DynamicPromptModifier();
  /** §8.11.2 · 文件变更冲突检测缓存 */
  private fileStateCache: FileStateCache | undefined;
  // ─── §8.12.2 · 编辑失败路由降级 ───
  private editToolFailures = 0;
  private editToolDegradeCount = 0;
  private isDegraded = false;
  /** DebugModeGate hasEvidence：本轮 send() 生命周期内是否调过取证工具 */
  private evidenceToolCalled = false;

  // ─── CVW · 验证门状态（程序侧维护，LLM 不可篡改）───
  /**
   * hard 门 Verify 子代理超时（**毫秒**，对齐 Agent 工具 schema：默认 120000 / 上限 600000）。
   *
   * 全量套件可能跑很久，方案 §6.4 / D5 要求 ≥300s；写成 `300` 会被当成 300ms，
   * 子代理立刻被 abort，hard 门静默失效。
   */
  private static readonly HARD_VERIFY_TIMEOUT_MS = 300_000;
  private readonly verificationConfig: VerificationConfig | undefined;
  private readonly graphIndex: GraphIndexLike | undefined;
  private readonly reviewConfig: TaskLoopConfig['review'] | undefined;
  /** WP-08 · 本次任务是否已触发过自动 Review（只拦一次） */
  private autoReviewAttempted = false;
  /** 本任务编辑过的文件（结构绝对路径） */
  private readonly editedFiles = new Set<string>();
  /** WP-04 · 测试文件首次编辑前的基线内容（relPath → 原始文本 / null=不存在） */
  private readonly testFileBaseline = new Map<string, string | null>();
  /** 任务开始时测试文件的 stat 快照，用于跳过未变化文件（性能） */
  private readonly testFileStats = new Map<string, { size: number; mtimeMs: number }>();
  /** 任务开始时的测试脚本/配置基线 */
  private testConfigBaseline: TestConfigSnapshot | undefined;
  /** WP-04 · 已注入测试完整性修复提示的次数 */
  private testIntegrityPromptCount = 0;
  /**
   * 外部注入的「下一轮上下文便签」队列（如后台子代理完成回报）。
   * 由 injectContextNote() 入队，runUntilTerminal 在每轮开始前 drain 进 history。
   */
  private pendingContextNotes: string[] = [];
  /**
   * M7-0 · 编辑上下文退化计数：本轮没有任何 tool 结果可挂载时，`<edit_context>`
   * 只能退化成独立 user 消息。此计数必须非零可见（写进运行指标），
   * 否则"缓存纪律"会在无声中退化。
   */
  private editContextFallbackCount = 0;
  /** M7-1 · 运行中用户追加指令队列（steering），在下一轮请求前进入 history */
  private pendingSteering: string[] = [];
  /** 子代理能力策略（主 loop 不设） */
  private readonly delegate?: DelegateCapabilityPolicy;
  /** v2.1.3 · 调用方 agentId（主 loop = 'leader'；子代理 = agent-<hex>） */
  private readonly agentId?: string;
  /** v2.1.3 · 轮边界安全点回调（设计 §6.3 SP-1） */
  private readonly onSafePoint?: (turn: number) => string | null;
  /** v2.6 · 轮结束回调（中断恢复：每轮落库） */
  private readonly onTurnEnd?: (turn: number) => void;
  private verificationState: VerificationState = 'NotEdited';
  private testPlan: TestPlan | undefined;
  private lastTestSummary: TestRunSummary | undefined;
  /** 模型实际执行过的验证命令 */
  private lastVerifyCommand = '';
  private gatePromptCount = 0;
  private fixRounds = 0;
  private hardVerifyAttempted = false;
  /** M7-8 · 证据矩阵缺证据时已升级硬拦的次数（上限 1，避免"拦不停"） */
  private evidenceBlockCount = 0;
  /**
   * N1a · UI 证据状态（主代理直调 browser_* 路径）。
   *
   * 旧实现只构造 `{ testPassed }`，导致 `browser-verify` / `build-success` **永远缺失**，
   * 而 `escalatable` 恰好只含这两类 → 前端/构建改动必然误报一次。
   * 判定规则全部下沉到 `verification/ui-evidence.ts`（纯函数、可单测）。
   */
  private uiEvidence: UiEvidenceState = createUiEvidenceState();
  /** 一次成功的计划构建命令（build-config 形态的证据） */
  private buildSucceeded = false;
  /** MM-2 · 本轮回灌的截图（applyToolOutcome 收集，attachTurnImages 消费后清空） */
  private turnScreenshots: string[] = [];
  /** MM-2 · 本任务已回灌张数（硬预算，不只控单轮） */
  private attachedImageCount = 0;
  /** 已经提示过“本次任务不回灌截图”一次（避免每轮重复提示） */
  private imageReinjectDisabledNoted = false;
  private readonly maxImagesPerTask: number;
  /** 单轮最多回灌张数：多张截图一次性堆给模型只会稀释注意力 */
  private static readonly MAX_IMAGES_PER_TURN = 2;
  /** 单任务默认回灌上限（1280px jpeg70 约 100～200KB/张，8 张仍 < 2MB） */
  private static readonly DEFAULT_MAX_IMAGES_PER_TASK = 8;
  /** M5-C2 · parse-error 升级只做一次（避免与收尾门互相甩锅形成死循环） */
  private parseErrorEscalated = false;

  /** 未验证/解析失败等需向用户明示的警示语 */
  private gateWarning: string | undefined;
  /** M5-U5 · 工具调用记账（fingerprint → 次数/上次结果），用于拦截同参重试 */
  private toolCallLedger = new Map<string, RepeatRecord>();
  /** M5-U5 / M5-O1 · 被拦截的重复调用次数（观测埋点） */
  private repeatBlockedCount = 0;
  /** v2.8.6 · 连续相同调用提醒（不阻断；阈值 3/5/8） */
  private readonly repeatReminder = new RepeatReminderTracker();

  /** M5-U5 · 记账一条工具执行结果（仅真实执行过的调用） */
  private recordToolCallOutcome(o: ToolOutcome): void {
    if (o.phase !== 'executed') return;
    // 必须与调用处使用同一归一化口径（workspaceRoot），否则 bash 指纹永远对不上。
    const fp = fingerprintToolCall(o.call.name, o.args, this.workspaceRoot);
    const prev = this.toolCallLedger.get(fp);
    this.toolCallLedger.set(fp, { count: (prev?.count ?? 0) + 1, lastOk: o.ok, ...(prev?.blocked ? { blocked: prev.blocked } : {}) });
  }

  /** M5-O1 · 本任务的重复调用拦截次数（供上层写 metrics） */
  getRepeatBlockedCount(): number {
    return this.repeatBlockedCount;
  }

  /**
   * M5-O1 · 上层（Panel）告知「代码检索提示已成功注入一轮」。
   *
   * 检索提示由 Panel 在构建 system prompt 时生成，TaskLoop 看不到；
   * 没有这个计数就无法回答「预取提示到底有没有生效」。
   */
  noteCodeHintsHit(times = 1): void {
    this.metrics.recordCodeHintsHit(times);
  }

  /** Phase 2 · 面板告知本任务发生了终端 shell integration → child_process 降级。 */
  noteTerminalFallback(times = 1): void {
    this.metrics.recordTerminalFallback(times);
  }

  /** 本任务是否派过子代理（子代理可绕过 editedFiles 跟踪，需 git 兜底） */
  private delegateUsed = false;
  /** send() 起点的 git 脏文件快照（用于排除任务前已有改动） */
  private gitBaseline: Set<string> | undefined;
  /** 基线快照的在飞请求：汇入子代理编辑前必须等它落定，否则会拿空基线
   *  把任务前就存在的脏文件全部误当成本次变更 */
  private gitBaselinePromise: Promise<Set<string>> | undefined;
  private delegateEditsAbsorbed = false;
  /** M3.8 · 运行时提醒注入器（对齐 Qoder <system-reminder> 动态规则） */
  private readonly reminderInjector = new ReminderInjector();
  /** M3.8 · 本任务内最近一次 todo 快照（stale_todo 提醒数据源；todo_write 成功后更新） */
  private todoSnapshot: TodoItem[] = [];
  /** M3.8 · todo 提醒计时基数（send() 时置为任务开始时刻） */
  private todosLastUpdatedAt = 0;
  /** M3.8 · 提醒节流指纹（ruleId → 已注入文本）：同文本任务内只注入一次，避免跨轮刷屏 */
  private readonly reminderFingerprints = new Map<string, string>();
  /** M3.8 · 最近一条用户输入（identity_protection 等规则的匹配上下文） */
  private lastUserInput = '';
  /** 任务起始目标（steering 不覆盖；自动 Review 用它而不是最后一条用户消息） */
  private taskObjective = '';
  /** M4-A3 · 首轮 F1 模糊度检测产出、待注入上下文的澄清问题（注入一次后清空） */
  private pendingAmbiguityQuestions: string[] = [];
  /** P0-1 · 同轮并行执行的最大工具数（read_only/network 级并发上限） */
  private static readonly MAX_PARALLEL_TOOLS = 4;
  /** M3-H · 同轮 Agent 并行默认上限（可由 TaskLoopConfig.agentParallelLimit 覆盖） */
  private static readonly DEFAULT_AGENT_PARALLEL_LIMIT = 3;
  /** M3-H · 同轮 Agent 并行上限生效值 */
  private readonly agentParallelLimit: number;
  private static readonly MAX_DEGRADE = 2;
  private static readonly DEGRADE_THRESHOLD = 3;
  /** 需要路由降级的编辑工具集合（复用全局单一事实源） */
  private static readonly EDIT_TOOLS = EDIT_TOOL_NAMES;


  /** M1-E · 本次运行的指标累加器（收尾写 .devseeker/logs/metrics.jsonl） */
  private readonly metrics = new AgentRunMetricsAccumulator();

  constructor(cfg: TaskLoopConfig) {
    this.taskId = randomUUID();
    this.provider = cfg.provider;
    this.toolRegistry = cfg.toolRegistry;
    this.toolRunner = new ToolRunner(cfg.toolRegistry, {
      hookManager: cfg.hookManager,
      approvalGate: cfg.approvalGate,
      auditSink: cfg.auditSink,
      approvalOverrides: cfg.approvalOverrides,
      approvalPolicyTable: cfg.approvalPolicyTable,
      debugModeGate: cfg.debugModeGate,
    });
    this.history = new MessageHistory(cfg.systemPrompt);
    if (cfg.initialMessages && cfg.initialMessages.length > 0) {
      this.history.restore(cfg.initialMessages);
    }
    this.workspaceRoot = cfg.workspaceRoot;
    this.ledger = new TaskLedger(cfg.workspaceRoot);
    this.metricsRoot = cfg.workspaceRoot;
    this.maxTurns = cfg.maxTurns ?? DEFAULT_MAX_TURNS;
    this.taskMaxTokens = Math.max(0, Math.floor(cfg.taskBudget?.maxTokens ?? 0));
    this.taskMaxDurationMs = Math.max(0, Math.floor(cfg.taskBudget?.maxDurationMs ?? 0));
    // 默认不在底层 TaskLoop 启用（子代理自带轮次/时长预算，不能改变其 max_turns 语义）；
    // 主任务与成员任务由 Panel 按 devSeeker.agent.taskNoProgressTurns 显式传入。
    this.taskNoProgressTurns =
      cfg.taskBudget?.noProgressTurns === undefined
        ? 0
        : Math.max(0, Math.floor(cfg.taskBudget.noProgressTurns));
    this.onEvent = cfg.onEvent;
    this.hookManager = cfg.hookManager;
    this.toolFilter = cfg.toolFilter;
    this.toolGuard = cfg.toolGuard;
    this.onToolSettled = cfg.onToolSettled;
    this.delegate = cfg.delegate;
    this.agentId = cfg.agentId;
    this.onSafePoint = cfg.onSafePoint;
    this.onTurnEnd = cfg.onTurnEnd;
    this.contextManager = cfg.contextManager;
    this.requestLimits = cfg.requestLimits;
    this.tokenCalibrator = cfg.tokenCalibrator;
    this.onCompactionCheckpoint = cfg.onCompactionCheckpoint;
    this.modelOverride = cfg.modelOverride;
    // M1-A · 采样参数：未配置时使用编码代理推荐值（0.2 / 0.95 / 16384）
    this.sampling = resolveAgentSampling(cfg.sampling);
    // M1-B · 思考档位
    this.thinkingOverride = cfg.thinking;
    this.reasoningEffortSetting = cfg.reasoningEffort;
    this.effectiveReasoningEffort = undefined;
    // M3-H · 同轮 Agent 并行上限（非法值/未传 → 默认 3）
    this.agentParallelLimit =
      typeof cfg.agentParallelLimit === 'number' && cfg.agentParallelLimit > 0
        ? Math.floor(cfg.agentParallelLimit)
        : TaskLoop.DEFAULT_AGENT_PARALLEL_LIMIT;
    this.codebaseIndex = cfg.codebaseIndex;
    this.editContext = cfg.editContext;
    this.verificationConfig = cfg.verification?.config;
    this.graphIndex = cfg.verification?.graphIndex;
    this.reviewConfig = cfg.review;
    // MM-2 · 视觉回灌预算。两个关闭条件缺一不可：
    // ① 未传 vision（子代理 loop 走这条，避免和父任务抢图像预算）；
    // ② 主模型无视觉能力——把 image_url 发给纯文本模型会被 provider 直接 400，
    //    而且失败发生在“截图成功”的下一轮，用户只会看到莫名报错（P0）。
    this.maxImagesPerTask =
      cfg.vision && this.provider.capabilities.includes('vision')
        ? Math.max(0, Math.floor(cfg.vision.maxImagesPerTask ?? TaskLoop.DEFAULT_MAX_IMAGES_PER_TASK))
        : 0;
    // M3.8 · 已有 todo 快照（stale_todo 提醒基线；时间戳在 send() 置为任务开始时刻）
    this.todoSnapshot = cfg.initialTodos ?? [];
    // §8.11.2 · 文件变更冲突检测缓存
    this.fileStateCache = cfg.workspaceRoot ? new FileStateCache() : undefined;
    // W15.8 · 流式文件写入器（需 workspaceRoot）
    this.streamingWriter = cfg.workspaceRoot
      ? new StreamingFileWriter(cfg.workspaceRoot)
      : undefined;
  }

  /** UI Stop 按钮调用 */
  abort(): void {
    // 不再要求 running=true：send() 尚未开跑时也要能"预约"中止，
    // 由 send() 入口检查 signal.aborted 后立即终止，避免第一次点击被吞掉。
    if (this.abortController) {
      if (this.abortController.signal.aborted) {
        log.info({ taskId: this.taskId }, 'TaskLoop already aborted; ignoring duplicate abort');
        return;
      }
      this.abortController.abort(new Error('user_abort'));
      this.userAborted = true;
      log.info({ taskId: this.taskId, running: this.running }, 'TaskLoop aborted by user');
    } else {
      // abortController 为 null 只发生在 send() 已完成之后，此时任务本就不在运行
      log.info({ taskId: this.taskId }, 'TaskLoop abort ignored: task already finished');
    }
  }

  /** 用户是否主动中止过本任务（Panel 用于判定是否跳过 fallback 重启） */
  isAbortedByUser(): boolean {
    return this.userAborted;
  }

  /**
   * M7-1 · 任务是否仍在跑（send() 开跑到 finally 收尾之间为 true）。
   * Panel 用它区分"追加指令（steering）"与"新任务"，不再靠 taskLoop 是否为 null
   * —— taskLoop 引用在任务结束后仍保留到下一次覆盖。
   */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * 运行期替换 system prompt（模式切换用）。
   *
   * 工具白名单是每轮从 `toolFilter` 动态重算的，模式一切换立即生效；
   * 但 system prompt 是构造时的快照。二者不同步时模型会在同一轮里
   * 同时看到「Plan 模式禁止写文件」和一份可写工具清单，只能保守地
   * 停下来再问用户一遍。此方法让 Panel 在切模式后把 prompt 补齐。
   */
  replaceSystemPrompt(prompt: string): void {
    this.history.addSystem(prompt);
    log.info({ taskId: this.taskId }, 'TaskLoop system prompt replaced (mode sync)');
  }

  /** 运行期调整最大轮次：设置页修改后可立即作用于当前主任务与后续任务。 */
  setMaxTurns(maxTurns: number): void {
    if (!Number.isFinite(maxTurns) || maxTurns <= 0) return;
    const next = Math.floor(maxTurns);
    if (next === this.maxTurns) return;
    log.info({ taskId: this.taskId, from: this.maxTurns, to: next }, 'TaskLoop maxTurns updated at runtime');
    this.maxTurns = next;
  }

  /**
   * 在现有 system prompt 末尾追加一段运行期说明（不覆盖原文）。
   *
   * M7-0 · 前缀缓存纪律：**每次调用作废本会话已建立的上行前缀缓存**
   * （首条 system 一旦改写，Provider 端从第一个不同字节起全部重算）。
   * 因此这里只允许用于「模式切换」这类用户显式动作导致的 prompt 结构性变更；
   * 运行期的动态上下文（编辑上下文、诊断、验证提示）一律走
   * `history.appendToLastToolResult()` / `appendReminder()` 尾部通道，不得回流到 system。
   */
  appendSystemNote(note: string): void {
    if (!note) return;
    this.history.addSystemSuffix(note);
  }

  /**
   * 把任务台账追加到本轮最后一条 tool 结果尾部。
   *
   * 与 `<edit_context>` 同通道：只改“本轮新产生、尚未发送”的消息，
   * 不改 system、不改已发送前缀，因此前缀缓存仍然有效。
   */
  private injectLedgerIntoLastToolResult(): void {
    const ledgerText = this.ledger.render();
    if (!ledgerText) return;
    if (!this.history.appendToLastToolResult(`\n\n${ledgerText}`)) {
      log.warn({ taskId: this.taskId }, 'task ledger had no tool result to attach; skipped');
    }
  }

  /**
   * M7-0 · 把编辑上下文写入本轮最后一条 tool 结果尾部（§8.15.1）。
   *
   * 通道选择的原因：tool 结果是"本轮新产生、尚未发送"的消息，追加它不会
   * 改动任何已经发过的字节，因此 Anthropic/DeepSeek 的上行前缀缓存可以继续命中；
   * 而 system 首条消息一旦被改写，缓存从第一个不同字节起全线失效。
   *
   * 极端情况下本轮没有任何 tool 结果（全部调用被拦/异常）→ 退化为独立 user 消息，
   * 并计入 `editContextFallbackCount`（进运行指标，不允许静默）。
   */
  private injectEditContext(editContextXml: string | null): void {
    if (!editContextXml) return;
    if (this.history.appendToLastToolResult(`\n\n${editContextXml}`)) return;
    this.editContextFallbackCount++;
    this.metrics.recordEditContextFallback();
    this.history.addUser(editContextXml);
    log.info(
      { taskId: this.taskId, fallbackCount: this.editContextFallbackCount },
      'TaskLoop: no tool result to attach <edit_context>; fell back to a user message',
    );
  }

  /**
   * 用户发起一次请求。
   * 可能触发多轮（工具调用后继续）。
   * @param userInput 用户文本（Hook/emit/history 文本字段使用）
   * @param images    可选图像 DataURL 数组（W7c）；非空时 history 会把 content 组装为 ContentPart[]，
   *                   并原样发给本 loop 绑定的 provider。是否带图由调用方（panel）决策：
   *                   配置了 VLLM 时先由 Vision SubAgent 把图转文本、主 loop 只收纯文本；
   *                   无 VLLM 但主模型具备 vision 能力时才把 image_url 直接透传给主模型。
   *                   （router 不自动切换模型轨——见 panel.startTask 的三分支。）
   * @returns 终止状态：ok=true 表示正常完成，ok=false + errorCode 表示错误终止
   */
  async send(userInput: string, images?: readonly string[]): Promise<{
    ok: boolean;
    errorCode?: string;
    errorMessage?: string;
  }> {
    if (this.running) {
      throw new AgentError({
        code: ErrorCodes.TASK_LOOP_INFINITE,
        message: 'TaskLoop is already running; call abort() first',
      });
    }
    this.running = true;
    // 复用构造时创建的 controller（可能已被 abort() 预约中止），仅在被 finally
    // 置空后的复用场景才新建。绝不无条件 new——否则会丢掉 send() 前收到的 abort。
    this.abortController ??= new AbortController();
    // 预约中止：用户在 loop.send() 真正开跑之前就点了 Stop
    if (this.abortController.signal.aborted) {
      log.info({ taskId: this.taskId }, 'TaskLoop: aborted before send() started');
      this.emit({ type: 'task_start', taskId: this.taskId, userInput });
      this.emit({ type: 'task_end', taskId: this.taskId, reason: 'aborted' });
      this.running = false;
      this.abortController = null;
      return { ok: false, errorCode: ErrorCodes.TASK_LOOP_ABORTED, errorMessage: '用户已中止任务' };
    }
    // W15.3 · 新任务开始时重置动态 prompt 修正器
    this.promptModifier.clearAll();
    // DebugModeGate · 新任务开始时重置取证状态
    this.evidenceToolCalled = false;
    // CVW · 新任务开始时重置验证门状态（editedFiles 等均为任务级）
    await this.resetVerificationState();
    // P0-7 · 内存诊断：send() 开始时记录基线
    const memStart = process.memoryUsage();
    log.info(
      { heapUsedMB: Math.round(memStart.heapUsed / 1024 / 1024), heapTotalMB: Math.round(memStart.heapTotal / 1024 / 1024), rssMB: Math.round(memStart.rss / 1024 / 1024), historySize: this.history.size() },
      'TaskLoop: send() start memory baseline',
    );

    // Hook: pre_task（支持 deny）
    if (this.hookManager) {
      const prePayload: PreTaskPayload = {
        event: 'pre_task',
        taskId: this.taskId,
        timestamp: Date.now(),
        userInput: truncate(userInput, 4000),
      };
      try {
        const outcome = await this.hookManager.emit(prePayload, this.abortController.signal);
        if (outcome.denied) {
          const denier = outcome.denier;
          this.emit({ type: 'task_start', taskId: this.taskId, userInput });
          this.emit({
            type: 'task_end',
            taskId: this.taskId,
            reason: 'error',
            errorCode: ErrorCodes.HOOK_DENIED,
            errorMessage: `任务被 hook ${denier?.spec.name ?? ''} 拦截（exit ${denier?.exitCode ?? '-'}）`,
          });
          this.running = false;
          this.abortController = null;
          return { ok: false, errorCode: ErrorCodes.HOOK_DENIED, errorMessage: `任务被 hook ${denier?.spec.name ?? ''} 拦截` };
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'pre_task hook failed; continue');
      }
    }

    // M3.8 · 运行时提醒状态：新任务重置（提醒计时从任务开始，节流指纹清空）
    this.lastUserInput = userInput;
    this.taskObjective = userInput;
    // v3.6.1 · 显式任务边界：steering 之后仍是同一任务，不能被压缩器误判为旧任务
    this.taskStartIndex = this.history.size();
    this.semanticByteCompactionAttempted = false;
    this.semanticByteCompactionCount = 0;
    this.lastSemanticTurnSummaryAt = 0;
    this.semanticTurnSummaryFailures = 0;
    this.lastBudgetPersistAt = 0;
    this.semanticByteCompactionFailures = 0;
    this.contextRecoveryRetries = 0;
    this.metrics.beginRun();
    this.progressTracker.reset();
    this.lastProgressTestSignature = '';
    // M1-B · 按本任务实际输入解析推理强度（auto 时按复杂度分级）
    this.effectiveReasoningEffort = resolveReasoningEffort(this.reasoningEffortSetting, userInput);
    if (this.effectiveReasoningEffort) {
      log.info(
        { taskId: this.taskId, configured: this.reasoningEffortSetting, effective: this.effectiveReasoningEffort },
        'M1-B reasoning_effort resolved',
      );
    }
    this.todosLastUpdatedAt = Date.now();
    this.reminderFingerprints.clear();
    // v2.8.6 · 新用户消息重置连续重复计数（新鲜指令不应被当作打转）
    this.repeatReminder.reset();
    // 新任务重置任务台账；目标写入后每轮尾部注入，折叠不会丢。
    this.ledger.reset(this.workspaceRoot);
    this.ledger.setObjective(userInput);
    this.ledger.setConstraintsFromInput(userInput);

    this.history.addUser(userInput, images);
    this.emit({ type: 'task_start', taskId: this.taskId, userInput });

    // F1 · 模糊度检测: 仅对首次用户消息触发,不阻塞执行流
    // ambiguityCheckCount 是 TaskLoop 类上新增的属性,在此初始化
    if ((this as Record<string, unknown>).ambiguityCheckCount === undefined) {
      (this as Record<string, unknown>).ambiguityCheckCount = 0;
    }
    const checkCount = (this as Record<string, unknown>).ambiguityCheckCount as number;
    if (checkCount === 0) {
      (this as Record<string, unknown>).ambiguityCheckCount = 1;
      // 粗略估计文件引用数（找路径模式 `path/to/file`）
      const fileRefCount = (userInput.match(/[a-zA-Z0-9_\-/]+\.[a-zA-Z0-9]+/g) || []).length;
      const ambiguity = detectAmbiguity(userInput, fileRefCount);
      if (ambiguity.score > 0.6) {
        log.info(
          { score: ambiguity.score, signals: ambiguity.signals.map(s => s.type) },
          '[F1] 模糊度检测触发',
        );
        this.emit({
          type: 'ambiguity_detected',
          taskId: this.taskId,
          score: ambiguity.score,
          signals: ambiguity.signals.map(s => ({ type: s.type, severity: s.severity, question: s.question })),
          message: userInput,
        });
        // M4-A3 · D1 闭环：把澄清问题注入下一轮上下文（此前仅 emit 事件、无消费者 → 孤岛）
        this.pendingAmbiguityQuestions = ambiguity.signals.map((s) => s.question);
        this.ledger.setOpenQuestions(this.pendingAmbiguityQuestions);
      } else {
        log.debug({ score: ambiguity.score }, '[F1] 模糊度检测通过');
      }
    }

    let taskOk = true;
    let taskErrorCode: string | undefined;
    let taskErrorMessage: string | undefined;
    let finalAssistantText = '';
    let toolCallCount = 0;

    try {
      const stats = await this.runUntilTerminal();
      toolCallCount = stats.toolCalls;
      finalAssistantText = stats.finalAssistantText;
      taskOk = stats.ok;
      // W15.7 · 透传终止错误码给 panel 层，用于 fallback 决策
      if (!stats.ok && stats.errorCode) {
        taskErrorCode = stats.errorCode;
        taskErrorMessage = stats.errorMessage;
      }
    } catch (e) {
      taskOk = false;
      const err = toAgentError(e, ErrorCodes.INTERNAL_UNKNOWN);
      taskErrorCode = err.code;
      taskErrorMessage = err.toUserMessage();
      log.error(
        { taskId: this.taskId, code: err.code, msg: err.message },
        'TaskLoop unexpected failure',
      );
      this.emit({
        type: 'task_end',
        taskId: this.taskId,
        reason: 'error',
        errorCode: err.code,
        errorMessage: err.toUserMessage(),
      });
      // Hook: on_error
      if (this.hookManager) {
        const errPayload: OnErrorPayload = {
          event: 'on_error',
          taskId: this.taskId,
          timestamp: Date.now(),
          errorCode: err.code,
          message: err.message,
        };
        try {
          await this.hookManager.emit(errPayload);
        } catch (hookErr) {
          log.warn({ err: String(hookErr) }, 'on_error hook failed');
        }
      }
    } finally {
      // Hook: post_task（失败也发）
      if (this.hookManager) {
        const postPayload: PostTaskPayload = {
          event: 'post_task',
          taskId: this.taskId,
          timestamp: Date.now(),
          toolCalls: toolCallCount,
          assistantText: truncate(finalAssistantText, 4000),
          ok: taskOk,
        };
        try {
          await this.hookManager.emit(postPayload);
        } catch (e) {
          log.warn({ err: String(e) }, 'post_task hook failed');
        }
      }
      this.running = false;
      this.abortController = null;
    }

    // M1-E · 写一条运行指标（异步、失败不影响主流程）
    if (this.metricsRoot) {
      void appendRunMetrics(
        this.metricsRoot,
        this.metrics.snapshot(this.taskId, taskOk, taskErrorCode),
      );
    }

    return { ok: taskOk, errorCode: taskErrorCode, errorMessage: taskErrorMessage };
  }

  /** 供测试 / UI 读取完整历史 */
  getHistorySnapshot() {
    return this.history.snapshot();
  }

  /**
   * 兜底清理会话上下文：仅保留 system prompt。
   * 常驻成员命中不可恢复的请求体/上下文上限后，清空历史可让后续任务继续使用该成员。
   */
  resetConversationForRecovery(): void {
    if (this.running) return;
    this.history.clear(true);
    this.taskStartIndex = 0;
    this.contextRecoveryRetries = 0;
  }

  /** Phase 2 · 仅取非 system 消息数，供 checkpoint 快照避免整段历史克隆。 */
  getHistoryMessageCount(): number {
    return this.history.nonSystemCount();
  }

  /**
   * v3.8.0 · 任务级 worktree 切换。
   * 只允许在任务空闲时调用；会重建依赖 workspaceRoot 的缓存与流式写入器。
   */
  setWorkspaceRoot(root: string | undefined): void {
    if (this.running) throw new Error('任务运行中不能切换 workspaceRoot');
    this.workspaceRoot = root;
    this.ledger.reset(root);
    this.fileStateCache = root ? new FileStateCache() : undefined;
    this.streamingWriter = root ? new StreamingFileWriter(root) : undefined;
    this.testPlan = undefined;
    this.editedFiles.clear();
  }

  /**
   * CVW · 本 loop 编辑成功的文件（绝对路径）。
   *
   * 供 `runSubagent` 把子代理 loop 的编辑清单回传给主 loop，修补
   * “delegate 编辑后直接收尾即可绕过验证门”的漏洞（§4.3 C.5）。
   * 跟踪与门配置无关，因此子代理 loop（门全关）同样有值。
   */
  getEditedFiles(): string[] {
    return [...this.editedFiles];
  }

  // ─────────── 内部循环 ───────────

  /** SSE 断裂自动重推最大次数（对齐 codes.ts RETRY_TABLE 中 STREAM_BROKEN 的 attempts:5） */
  private static readonly MAX_STREAM_BROKEN_RETRIES = 5;
  /** SSE 断裂重推退避基数（ms） */
  private static readonly STREAM_BROKEN_BACKOFF_MS = 1500;

  /**
   * 外部注入上下文便签（如后台子代理完成回报）：入队，下一轮请求前进入 history。
   * 与 onEvent/事件流的区别：这条信息**进入 LLM 上下文**，而不是只给 UI 看。
   */
  injectContextNote(note: string): void {
    if (typeof note !== 'string' || note.trim().length === 0) return;
    this.pendingContextNotes.push(note);
  }

  /** 把待注入便签写入 history（作为合成 user 消息，与验证门提示同型）并告知 UI */
  private drainContextNotes(): void {
    if (this.pendingContextNotes.length === 0) return;
    const notes = this.pendingContextNotes.splice(0);
    for (const note of notes) {
      this.history.addUser(note);
    }
    this.emit({
      type: 'text_delta',
      taskId: this.taskId,
      text: `\n\n📥 [上下文便签已注入（${notes.length} 条）]\n`,
    });
  }

  /** 每轮最多生效的 steering 条数（超出留在队列里，下一轮继续生效，不丢） */
  private static readonly MAX_STEERING_PER_TURN = 3;

  /**
   * M7-1 · 运行中追加指令（steering）：入队即返回，**不打断已完成的工作**。
   *
   * 与 `injectContextNote()` 的区别：那是外部系统（后台子代理回报等）塞给模型的
   * 背景信息；这是**用户改主意/加约束**，必须被模型当成新的要求对待，
   * 因此以 `[用户追加指令]` 前缀进入下一轮，并显式发 `steering_applied` 事件，
   * 让 UI 能指出"你的话在第几轮生效"。
   *
   * @returns false = 空输入被忽略
   */
  steerUser(text: string): boolean {
    if (typeof text !== 'string' || text.trim().length === 0) return false;
    const trimmed = text.trim();
    this.pendingSteering.push(trimmed);
    this.emit({
      type: 'steering_queued',
      taskId: this.taskId,
      text: trimmed,
      queued: this.pendingSteering.length,
    });
    log.info(
      { taskId: this.taskId, queued: this.pendingSteering.length },
      'TaskLoop: steering queued (M7-1)',
    );
    return true;
  }

  /**
   * v2.1.3 · SP-1 安全点：消费协作邮箱（设计 §6.3）。
   *
   * 为什么不在工具执行中调用：副作用进行中消费消息会打乱工具序列；
   * 只有轮边界（本方法）是允许的消费点。
   *
   * 回调由面板提供：协作关闭时不提供 → 零开销。
   */
  private drainCollabSafePoint(turn: number): void {
    if (!this.onSafePoint) return;
    let text: string | null = null;
    try {
      text = this.onSafePoint(turn);
    } catch (e) {
      // 安全点失败不得打断主循环：消息留在队列，下一轮再试
      log.warn({ err: String(e), turn }, 'TaskLoop: collab safe point failed');
      return;
    }
    if (!text) return;
    this.history.addUser(text);
    this.lastUserInput = text;
    this.progressTracker.resetStreak();
    this.emit({
      type: 'steering_applied',
      taskId: this.taskId,
      count: 1,
      text,
    });
    log.info({ taskId: this.taskId, turn }, 'TaskLoop: collab mailbox consumed at turn boundary');
  }

  /**
   * v2.6 · 轮结束回调（中断恢复）。
   *
   * 异常一律吞掉：落库是旁路，任何失败都不能把正在跑的任务打断。
   */
  private notifyTurnEnd(turn: number): void {
    if (!this.onTurnEnd) return;
    try {
      this.onTurnEnd(turn);
    } catch (e) {
      log.warn({ err: String(e), turn }, 'TaskLoop: onTurnEnd listener threw');
    }
  }

  /** 是否还有未生效的 steering（panel 在任务收尾后据此决定是否续跑） */
  hasPendingSteering(): boolean {
    return this.pendingSteering.length > 0;
  }

  /** 取走未生效的 steering 并清空（任务已结束时由 panel 转成下一次输入，绝不静默丢弃） */
  takePendingSteering(): string[] {
    return this.pendingSteering.splice(0);
  }

  /** 把待生效的 steering 写入 history（每轮至多 MAX_STEERING_PER_TURN 条） */
  private drainSteering(): void {
    if (this.pendingSteering.length === 0) return;
    const batch = this.pendingSteering.splice(0, TaskLoop.MAX_STEERING_PER_TURN);
    const left = this.pendingSteering.length;
    const body =
      batch.length === 1 ? batch[0]! : batch.map((t, i) => `${i + 1}. ${t}`).join('\n');
    const text = left > 0 ? `${body}\n（另有 ${left} 条追加指令将在后续轮次继续生效）` : body;
    this.history.addUser(`[用户追加指令]\n${text}`);
    // 追加指令就是新一轮意图：让 stale_todo 等提醒按这个时间点重新判断
    this.lastUserInput = text;
    this.progressTracker.resetStreak();
    this.metrics.recordSteering(batch.length);
    this.emit({
      type: 'steering_applied',
      taskId: this.taskId,
      count: batch.length,
      text,
    });
    log.info(
      { taskId: this.taskId, applied: batch.length, left },
      'TaskLoop: steering applied (M7-1)',
    );
  }

  /**
   * M3.8 · 运行时提醒注入（Runtime Reminder Injector，对齐 Qoder <system-reminder>）：
   * 每轮 LLM 调用前按规则收集提醒，追加到最后一条 user/tool 消息末尾进入模型上下文。
   *
   * 当前接线规则（ReminderInjector 内建）：
   * - stale_todo：待办 ≥3 项且超过 60s 未更新 → 提醒调用 todo_write 标记进度；
   * - identity_protection：用户询问底层模型身份 → 提醒拒绝披露。
   *
   * 节流：同 ruleId 且同指纹在任务内只注入一次（reminderFingerprints），避免跨轮刷屏。
   * stale_todo 的指纹附加"todo 时间戳"维度：todo 更新后再次进入静止期 → 允许再次提醒。
   * 未提供上下文的规则（语言偏好 / 大文件 / skill 等）自然不触发。
   */
  private injectRuntimeReminders(): void {
    const pendingTodoCount = this.todoSnapshot.filter(
      (t) => t.status === 'PENDING' || t.status === 'IN_PROGRESS',
    ).length;
    const hits = this.reminderInjector.collect({
      recentUserText: this.lastUserInput,
      pendingTodoCount,
      todosLastUpdatedAgoMs: Date.now() - this.todosLastUpdatedAt,
      // M4-A3 · F1 澄清提醒：仅首轮有效，注入后即清空
      ambiguityQuestions: this.pendingAmbiguityQuestions,
    });
    this.pendingAmbiguityQuestions = [];
    if (hits.length === 0) return;
    const fingerprint = (id: string, text: string): string =>
      id === RULE_STALE_TODO.id ? `${text}@${this.todosLastUpdatedAt}` : text;
    const fresh = hits.filter((h) => this.reminderFingerprints.get(h.id) !== fingerprint(h.id, h.text));
    if (fresh.length === 0) return;
    for (const h of fresh) this.reminderFingerprints.set(h.id, fingerprint(h.id, h.text));
    const block = fresh
      .map((h) => `<system-reminder>\n${h.text}\n</system-reminder>`)
      .join('\n\n');
    this.history.appendReminder(block);
    log.info(
      { taskId: this.taskId, rules: fresh.map((h) => h.id) },
      'TaskLoop: runtime reminders injected (M3.8)',
    );
  }

  private async runUntilTerminal(): Promise<{
    toolCalls: number;
    finalAssistantText: string;
    ok: boolean;
    errorCode?: string;
    errorMessage?: string;
  }> {
    let totalToolCalls = 0;
    let lastAssistantText = '';
    let streamBrokenRetries = 0;

    for (let turn = 1; turn <= this.maxTurns; turn++) {
      // Abort 检查：每轮开始前检查用户是否已点击停止
      if (this.abortController?.signal.aborted) {
        this.emit({ type: 'task_end', taskId: this.taskId, reason: 'aborted' });
        return { toolCalls: totalToolCalls, finalAssistantText: lastAssistantText, ok: false, errorCode: ErrorCodes.TASK_LOOP_ABORTED, errorMessage: '用户已中止任务' };
      }
      // Phase 2 · 任务级 token/时长预算（0 = 不限制）
      const budgetViolation = checkTaskBudget({
        maxTokens: this.taskMaxTokens,
        maxDurationMs: this.taskMaxDurationMs,
        usedTokens: this.metrics.getTotalTokens(),
        elapsedMs: this.metrics.activeElapsedMs(),
      });
      if (budgetViolation) {
        const message = formatTaskBudgetViolation(budgetViolation);
        log.warn({ taskId: this.taskId, turn, violation: budgetViolation }, 'TaskLoop budget exceeded');
        this.emit({ type: 'text_delta', taskId: this.taskId, text: `\n\n⚠️ ${message}，已终止任务。可补充指令后继续。\n` });
        this.emit({
          type: 'task_end',
          taskId: this.taskId,
          reason: 'error',
          errorCode: ErrorCodes.TASK_BUDGET_EXCEEDED,
          errorMessage: message,
        });
        return { toolCalls: totalToolCalls, finalAssistantText: lastAssistantText, ok: false, errorCode: ErrorCodes.TASK_BUDGET_EXCEEDED, errorMessage: message };
      }
      this.progressTracker.beginTurn();
      this.emit({ type: 'turn_start', taskId: this.taskId, turn });
      // M1-E · 轮次埋点（turns = 实际 LLM 调用次数）
      this.metrics.recordTurn(this.history.size());

      // 后台子代理回报等外部便签：在下一轮开始前注入 history（进入 LLM 上下文）
      this.drainContextNotes();

      // M7-1 · 运行中 steering：用户追加指令在下一轮开始前进入 history，
      // 排在便签之后、提醒之前 —— 提醒会追加到这条新 user 消息尾部，位置正确。
      this.drainSteering();

      // v2.1.3 · SP-1：轮边界消费协作邮箱（设计 §6.3）。
      // 放在 steering 之后、提醒之前：与用户追加指令同等待遇，
      // 且提醒会追加到这条新 user 消息尾部，位置语义正确。
      this.drainCollabSafePoint(turn);

      // M3.8 · 运行时提醒注入（stale todo / 身份保护等；每轮 LLM 调用前检查）
      this.injectRuntimeReminders();

      const outcome = await this.runOneTurn(turn);

      if (outcome === 'aborted') {
        this.emit({ type: 'task_end', taskId: this.taskId, reason: 'aborted' });
        return { toolCalls: totalToolCalls, finalAssistantText: lastAssistantText, ok: false, errorCode: ErrorCodes.TASK_LOOP_ABORTED, errorMessage: '用户已中止任务' };
      }
      // v2.6 · 轮收尾：此刻本轮的 assistant 文本与 tool 结果都已进 history，
      // 是“可恢复快照”的最低成本时机（面板在此落库，崩溃只会丢当前这一轮）
      this.notifyTurnEnd(turn);
      if ('assistantText' in outcome && typeof outcome.assistantText === 'string') {
        lastAssistantText = outcome.assistantText;
      }
      if ('toolCallCount' in outcome && typeof outcome.toolCallCount === 'number') {
        totalToolCalls += outcome.toolCallCount;
      }
      if (outcome.kind === 'error') {
        // v3.9.5 · 请求体/上下文超限恢复：压紧历史并重试本轮，避免常驻成员/长任务
        // 一次超限后带着超大 history 永久不可用（后续每次派发都会立刻失败）。
        const contextRecoverable = outcome.code === ErrorCodes.PROVIDER_REQUEST_TOO_LARGE
          || outcome.code === ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW
          || outcome.code === ErrorCodes.PROVIDER_REQUEST_PAYLOAD_INVALID;
        if (contextRecoverable && this.contextRecoveryRetries < TaskLoop.MAX_CONTEXT_RECOVERY_RETRIES) {
          if (this.compressHistoryForContextRecovery()) {
            this.contextRecoveryRetries++;
            this.emit({
              type: 'text_delta',
              taskId: this.taskId,
              text: `\n\n⚠️ [上下文超限恢复] 已折叠历史上下文并重试（${this.contextRecoveryRetries}/${TaskLoop.MAX_CONTEXT_RECOVERY_RETRIES}）\n`,
            });
            continue;
          }
        }
        // ── P0-6: SSE 断裂改为"清除本轮+重推" ──
        // 不再注入伪消息（污染历史），而是清除本轮不完整的 assistant 消息，
        // 然后重推原始 user 输入让 LLM 从头生成。
        const isRecoverable = outcome.code === ErrorCodes.PROVIDER_STREAM_BROKEN;
        if (isRecoverable && streamBrokenRetries < TaskLoop.MAX_STREAM_BROKEN_RETRIES) {
          streamBrokenRetries++;
          const delay = TaskLoop.STREAM_BROKEN_BACKOFF_MS * streamBrokenRetries;
          log.info(
            { taskId: this.taskId, retry: streamBrokenRetries, maxRetries: TaskLoop.MAX_STREAM_BROKEN_RETRIES, delayMs: delay },
            '[P0-6] STREAM_BROKEN: clearing current turn + re-pushing (no pseudo-message injection)',
          );
          this.emit({
            type: 'text_delta',
            taskId: this.taskId,
            text: `\n\n⚠️ [流中断重试 ${streamBrokenRetries}/${TaskLoop.MAX_STREAM_BROKEN_RETRIES}]\n`,
          });
          // 退避等待（可取消：用户点 Stop 会立即中断）
          try {
            await sleepWithAbort(delay, this.abortController?.signal);
          } catch {
            // 用户在退避期间点击了停止
            this.emit({ type: 'task_end', taskId: this.taskId, reason: 'aborted' });
            return { toolCalls: totalToolCalls, finalAssistantText: lastAssistantText, ok: false, errorCode: ErrorCodes.TASK_LOOP_ABORTED, errorMessage: '用户已中止任务' };
          }
          // 清除本轮不完整的 assistant 消息（历史尾部如果有 assistant，移除它）
          this.history.cleanupTrailingIncompleteToolCalls();
          this.history.removeTrailingAssistant();
          // 不注入任何伪消息——下一轮 runOneTurn 会用完整的历史重新请求 LLM
          continue; // 继续下一轮循环，不终止
        }

        this.emit({
          type: 'task_end',
          taskId: this.taskId,
          reason: 'error',
          errorCode: outcome.code,
          errorMessage: outcome.message,
        });
        return { toolCalls: totalToolCalls, finalAssistantText: lastAssistantText, ok: false, errorCode: outcome.code, errorMessage: outcome.message };
      }
      if (outcome.kind === 'completed') {
        // W-UI10 · 如果本轮没有助理文本（纯 tool call 场景），补一条总结提示
        // v0.8.7 · 兜底总结并入验证结果（验证 FAILED 时降级为 ⚠️ 口径，不给 ✅）
        if (!lastAssistantText?.trim() && totalToolCalls > 0) {
          const summary = buildCompletionFallbackSummary(totalToolCalls, this.lastTestSummary);
          this.emit({ type: 'text_delta', taskId: this.taskId, text: summary });
          lastAssistantText = summary;
        }
        this.emit({ type: 'task_end', taskId: this.taskId, reason: 'completed' });
        return { toolCalls: totalToolCalls, finalAssistantText: lastAssistantText, ok: true };
      }
      // tool_use —— 已在本方法内把 tool 结果塞回 history，继续下一轮
      const noProgressStreak = this.progressTracker.endTurn();
      if (
        this.taskNoProgressTurns > 0
        && noProgressStreak >= this.taskNoProgressTurns
      ) {
        const message = formatTaskBudgetViolation({
          kind: 'no_progress',
          turns: noProgressStreak,
          limit: this.taskNoProgressTurns,
        });
        log.warn(
          { taskId: this.taskId, turn, noProgressStreak, limit: this.taskNoProgressTurns },
          'TaskLoop no-progress convergence triggered',
        );
        this.emit({ type: 'text_delta', taskId: this.taskId, text: `\n\n⚠️ ${message}。请补充更明确的指令或检查阻塞原因后继续。\n` });
        this.emit({
          type: 'task_end',
          taskId: this.taskId,
          reason: 'error',
          errorCode: ErrorCodes.TASK_NO_PROGRESS,
          errorMessage: message,
        });
        return { toolCalls: totalToolCalls, finalAssistantText: lastAssistantText, ok: false, errorCode: ErrorCodes.TASK_NO_PROGRESS, errorMessage: message };
      }
    }

    log.warn({ taskId: this.taskId, maxTurns: this.maxTurns }, 'TaskLoop hit max_turns');
    this.emit({
      type: 'task_end',
      taskId: this.taskId,
      reason: 'max_turns',
      errorCode: ErrorCodes.TASK_LOOP_INFINITE,
      errorMessage: `达到最大轮次 ${this.maxTurns}，已终止`,
    });
    return { toolCalls: totalToolCalls, finalAssistantText: lastAssistantText, ok: false, errorCode: ErrorCodes.TASK_LOOP_INFINITE, errorMessage: `达到最大轮次 ${this.maxTurns}，已终止` };
  }

  /**
   * v3.9.5 · 上下文/请求体超限恢复：把历史折叠到最小可用形态并写回 history。
   *
   * - 保留 system prompt（不截断，避免丢失成员身份与规则）与当前任务提示；
   * - 旧任务整段丢弃；当前任务只保留最近 1 组工具交换，工具结果压到 8KB 内；
   * - 返回 false 表示历史已无法再压缩，调用方应直接返回错误。
   */
  private compressHistoryForContextRecovery(): boolean {
    const raw = this.history.snapshot();
    if (raw.length <= 1) return false;
    const maxRequestBytes = this.requestLimits?.maxRequestBytes;
    const targetBytes = maxRequestBytes && maxRequestBytes > 0
      ? Math.max(4 * 1024, Math.min(64 * 1024, Math.floor(maxRequestBytes * 0.25)))
      : 16 * 1024;
    const maxMessageBytes = Math.min(this.requestLimits?.maxMessageBytes ?? 8 * 1024, 8 * 1024);
    const measure = (msgs: readonly Message[]): number => serializedBytes({ messages: msgs });
    const originalBytes = measure(raw);
    let taskIndex = this.taskStartIndex;
    if (!(taskIndex >= 0 && taskIndex < raw.length && raw[taskIndex]?.role === 'user')) {
      taskIndex = -1;
      for (let i = raw.length - 1; i >= 0; i--) {
        if (raw[i]?.role === 'user') {
          taskIndex = i;
          break;
        }
      }
    }
    const compacted = compactMessagesToByteBudget({
      messages: raw,
      maxRequestBytes: targetBytes,
      maxMessageBytes,
      ...(this.requestLimits?.toolResultPruneChars !== undefined
        ? { toolResultPruneChars: this.requestLimits.toolResultPruneChars }
        : {}),
      ...(this.requestLimits?.toolResultHeadChars !== undefined
        ? { toolResultHeadChars: this.requestLimits.toolResultHeadChars }
        : {}),
      ...(this.requestLimits?.toolResultTailChars !== undefined
        ? { toolResultTailChars: this.requestLimits.toolResultTailChars }
        : {}),
      ...(taskIndex >= 0 ? { currentTaskStartIndex: taskIndex } : {}),
      protectTurns: 1,
      protectTail: 1,
      preserveSystemContent: true,
      measure,
    });
    if (compacted.messages.length === 0 || compacted.finalBytes >= originalBytes) return false;

    const after = compacted.messages;
    const originalTask = taskIndex >= 0 ? raw[taskIndex] : undefined;
    let nextTaskIndex = originalTask ? after.indexOf(originalTask) : -1;
    const originalTaskContent = originalTask && typeof originalTask.content === 'string'
      ? originalTask.content
      : undefined;
    if (nextTaskIndex < 0 && originalTaskContent !== undefined) {
      const prefix = originalTaskContent.slice(0, 80);
      nextTaskIndex = after.findIndex((m) => (
        m.role === 'user'
        && typeof m.content === 'string'
        && (m.content === originalTaskContent
          || originalTaskContent.startsWith(m.content)
          || m.content.startsWith(prefix))
      ));
    }
    if (nextTaskIndex < 0) {
      nextTaskIndex = Math.max(0, after.findIndex((m) => m.role === 'user'));
    }

    const afterSet = new Set<Message>(after);
    const removedMessages = raw.filter((m) => !afterSet.has(m as Message));
    const providerModel = this.provider.modelId ?? this.modelOverride;
    this.history.replaceAll(after);
    this.taskStartIndex = nextTaskIndex;
    this.onCompactionCheckpoint?.({
      taskId: this.taskId,
      summary: `请求体/上下文超限恢复：已折叠历史（${raw.length} → ${after.length} 条，${originalBytes} → ${compacted.finalBytes} bytes）。`,
      removedMessages,
      beforeMessages: raw,
      afterMessages: after,
      reason: 'mechanical-byte',
      providerId: this.provider.id,
      ...(providerModel ? { model: providerModel } : {}),
      beforeBytes: originalBytes,
      afterBytes: compacted.finalBytes,
    });
    log.warn(
      {
        taskId: this.taskId,
        beforeCount: raw.length,
        afterCount: after.length,
        originalBytes,
        finalBytes: compacted.finalBytes,
        taskStartIndex: nextTaskIndex,
      },
      'context recovery: history folded for retry',
    );
    return true;
  }

  /**
   * 请求体字节预算是 Provider 的硬上限，而 token 估算基于上下文窗口。
   * 两者不一致时，history 可能远大于实际会发送的请求；长期任务会因此持续膨胀。
   * 这里在发送前把 history 折叠到预算的 90%，并写回会话 + 检查点：
   * - 下一轮不再重复扫描几 MB 的旧消息；
   * - Safety Cap 估算的是真正要发送的 messages，而不是未发送的完整历史。
   */
  private enforceRequestByteBudget(
    messages: readonly Message[],
    currentTaskStartIndex: number,
    toolSchemas: readonly unknown[] | undefined,
  ): { messages: Message[]; taskStartIndex: number } | undefined {
    const maxRequestBytes = this.requestLimits?.maxRequestBytes;
    if (!maxRequestBytes || maxRequestBytes <= 0 || messages.length === 0) return undefined;

    const measure = (msgs: readonly Message[]): number => serializedBytes({
      messages: msgs,
      ...(toolSchemas && toolSchemas.length > 0 ? { tools: toolSchemas } : {}),
      stream: true,
    });
    const originalBytes = measure(messages);
    if (originalBytes <= maxRequestBytes) return undefined;

    const targetBytes = Math.max(4 * 1024, Math.floor(maxRequestBytes * 0.9));
    const compacted = compactMessagesToByteBudget({
      messages,
      maxRequestBytes: targetBytes,
      ...(this.requestLimits?.maxMessageBytes !== undefined
        ? { maxMessageBytes: this.requestLimits.maxMessageBytes }
        : {}),
      ...(this.requestLimits?.toolResultPruneChars !== undefined
        ? { toolResultPruneChars: this.requestLimits.toolResultPruneChars }
        : {}),
      ...(this.requestLimits?.toolResultHeadChars !== undefined
        ? { toolResultHeadChars: this.requestLimits.toolResultHeadChars }
        : {}),
      ...(this.requestLimits?.toolResultTailChars !== undefined
        ? { toolResultTailChars: this.requestLimits.toolResultTailChars }
        : {}),
      currentTaskStartIndex,
      measure,
    });
    if (compacted.finalBytes >= originalBytes) return undefined;

    const after = compacted.messages;
    // 观测：即使只是本轮请求视图折叠（未写回 history），也要记一次字节折叠。
    this.metrics.recordByteBudgetFold(
      Math.max(0, messages.length - after.length),
      compacted.droppedGroups,
    );
    const taskPrompt = messages[currentTaskStartIndex];
    const promptIdx = taskPrompt ? after.indexOf(taskPrompt as Message) : -1;
    const taskStartIndex = promptIdx >= 0 ? promptIdx : 0;

    // 关键：不再每轮都把压缩结果写回 history。低水位时只生成本轮请求视图，
    // 否则 128KB 预算下会每轮丢 3-12 条消息，历史被压缩注记挤满并导致 Agent 循环。
    const now = Date.now();
    const shouldPersist = compacted.finalBytes <= maxRequestBytes
      && originalBytes >= maxRequestBytes * 2
      && (now - this.lastBudgetPersistAt >= 60_000 || originalBytes >= maxRequestBytes * 4);
    if (!shouldPersist) {
      return { messages: after, taskStartIndex };
    }

    const afterSet = new Set<Message>(after);
    // 被截断替换的消息也算“原始内容被移除”，便于检查点展示与审计。
    const removedMessages = messages.filter((m) => !afterSet.has(m as Message));
    if (removedMessages.length === 0) return { messages: after, taskStartIndex };

    const providerModel = this.provider.modelId ?? this.modelOverride;
    this.lastBudgetPersistAt = now;
    this.history.replaceAll(after);
    this.taskStartIndex = taskStartIndex;
    this.onCompactionCheckpoint?.({
      taskId: this.taskId,
      summary: `请求体超过 ${maxRequestBytes} bytes，已机械省略 ${removedMessages.length} 条较早消息。`,
      removedMessages,
      beforeMessages: messages,
      afterMessages: after,
      reason: 'mechanical-byte',
      providerId: this.provider.id,
      ...(providerModel ? { model: providerModel } : {}),
      beforeBytes: originalBytes,
      afterBytes: compacted.finalBytes,
    });
    log.warn(
      {
        taskId: this.taskId,
        maxRequestBytes,
        originalBytes,
        finalBytes: compacted.finalBytes,
        removedMessages: removedMessages.length,
        droppedSegments: compacted.droppedGroups,
        truncatedMessages: compacted.truncated,
      },
      'request body byte budget enforced; history folded',
    );
    return { messages: after, taskStartIndex };
  }

  private foldHeavyHistory(rawMessages: readonly Message[]): void {
    const protectedTurns = this.contextManager?.['opts']?.protectedTurns ?? 2;
    const keepTurns = Math.max(2, protectedTurns + 2);
    const turns = groupTurns(rawMessages);
    const dropCount = turns.length - keepTurns;
    if (dropCount <= 0) return;

    const summary = buildMechanicalSummary(rawMessages, turns, dropCount);
    const sysEnd = rawMessages[0]?.role === 'system' ? 1 : 0;
    const userIndices: number[] = [];
    for (let i = sysEnd; i < rawMessages.length; i++) {
      if (rawMessages[i]!.role === 'user') userIndices.push(i);
    }
    const cutIdx = userIndices[userIndices.length - keepTurns] ?? rawMessages.length;
    const removedMessages = rawMessages.slice(sysEnd, cutIdx);
    const beforeBytes = Buffer.byteLength(JSON.stringify(rawMessages), 'utf8');
    const providerModel = this.provider.modelId ?? this.modelOverride;
    const dropped = this.history.replaceOldestTurnsWithSummary(summary, keepTurns);
    if (dropped <= 0) return;

    const afterMessages = this.history.snapshot();
    this.onCompactionCheckpoint?.({
      taskId: this.taskId,
      summary,
      removedMessages,
      beforeMessages: rawMessages,
      afterMessages,
      reason: 'mechanical-heavy',
      rangeStart: sysEnd,
      rangeEnd: cutIdx,
      providerId: this.provider.id,
      ...(providerModel ? { model: providerModel } : {}),
      beforeBytes,
      afterBytes: Buffer.byteLength(JSON.stringify(afterMessages), 'utf8'),
      marker: '[Context Summary - earlier conversation compressed]',
    });
    // history 长度变了：同步给下一轮的任务边界。
    // 注意 dropped 是“轮次数”，splice 掉的是 cutIdx - sysEnd 条消息；
    // 用轮次数换算会严重低估位移，导致任务本体被误判为旧任务。
    const removedCount = cutIdx - sysEnd;
    this.taskStartIndex = this.taskStartIndex >= cutIdx
      ? this.taskStartIndex - removedCount + 1
      : 0;
    log.info(
      { taskId: this.taskId, dropped, keepTurns, taskStartIndex: this.taskStartIndex },
      'M1-C history turns folded into summary',
    );
  }

  private beginCompaction(stage: string): boolean {
    if (this.compactionLock.tryAcquire(stage)) return true;
    log.warn(
      { taskId: this.taskId, stage, owner: this.compactionLock.currentOwner() },
      'compaction skipped: another compaction transaction is in progress',
    );
    return false;
  }

  private endCompaction(stage: string): void {
    this.compactionLock.release(stage);
  }

  /**
   * 手动压缩当前会话（空闲时可用）。
   * 优先语义摘要；失败/不更小则回退机械摘要；成功写回 history 并落检查点。
   */
  async compactNow(): Promise<{ ok: boolean; message: string }> {
    if (this.running) return { ok: false, message: '任务正在运行，请先等待当前轮结束或停止任务。' };
    if (!this.contextManager) return { ok: false, message: '未启用上下文管理，无法压缩。' };
    if (!this.beginCompaction('manual')) {
      return { ok: false, message: '已有压缩事务在进行中，请稍后重试。' };
    }
    try {
      const rawMessages = this.history.snapshot();
      const turns = groupTurns(rawMessages);
      const protectedTurns = this.contextManager['opts'].protectedTurns;
      const keepTurns = Math.max(2, protectedTurns + 2);
      const compactableTurnCount = turns.length - keepTurns;
      if (compactableTurnCount <= 0) {
        return {
          ok: false,
          message: `历史只有 ${turns.length} 轮，至少需要 ${keepTurns + 1} 轮才值得压缩。`,
        };
      }

      const oldEndIdx = turns[compactableTurnCount - 1]!.startIdx
        + turns[compactableTurnCount - 1]!.count;
      const sysEnd = rawMessages[0]?.role === 'system' ? 1 : 0;
      const removedMessages = rawMessages.slice(sysEnd, oldEndIdx);
      const beforeBytes = Buffer.byteLength(JSON.stringify(rawMessages), 'utf8');
      const systemPrompt = rawMessages[0]?.role === 'system'
        && typeof rawMessages[0].content === 'string'
        ? rawMessages[0].content
        : undefined;
      const { compactWithSummary } = await import('../context/manager.js');
      const semanticMessages = await compactWithSummary({
        messages: rawMessages,
        turns,
        compactableTurnCount,
        protectedCount: keepTurns,
        provider: this.provider,
        ...(this.requestLimits ? { requestLimits: this.requestLimits } : {}),
        ...(this.modelOverride ? { modelOverride: this.modelOverride } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        maxTokens: SEMANTIC_SUMMARY_MAX_TOKENS,
        onError: (err) => {
          this.metrics.recordSummaryFailure();
          log.warn(
            { taskId: this.taskId, err: String(err) },
            'manual semantic compaction failed; falling back to mechanical summary',
          );
        },
      });

      let summary: string;
      let reason: CompactionCheckpointDraft['reason'];
      let marker: string;
      if (semanticMessages) {
        const compacted = semanticMessages.find((m) => m._compacted);
        summary = typeof compacted?.content === 'string'
          ? compacted.content
          : compacted?.content
            ?.filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n') ?? '';
        this.history.replaceAll(semanticMessages);
        reason = 'semantic-turn';
        marker = '<compacted_turns>';
      } else {
        summary = buildMechanicalSummary(rawMessages, turns, compactableTurnCount);
        const dropped = this.history.replaceOldestTurnsWithSummary(summary, keepTurns);
        if (dropped <= 0) {
          return { ok: false, message: '没有可安全折叠的历史轮次。' };
        }
        reason = 'mechanical-heavy';
        marker = '[Context Summary - earlier conversation compressed]';
      }

      const providerModel = this.provider.modelId ?? this.modelOverride;
      const afterMessages = this.history.snapshot();
      this.onCompactionCheckpoint?.({
        taskId: this.taskId,
        summary,
        removedMessages,
        beforeMessages: rawMessages,
        afterMessages,
        reason,
        rangeStart: sysEnd,
        rangeEnd: oldEndIdx,
        providerId: this.provider.id,
        ...(providerModel ? { model: providerModel } : {}),
        beforeBytes,
        afterBytes: Buffer.byteLength(JSON.stringify(afterMessages), 'utf8'),
        marker,
      });
      this.taskStartIndex = 0;
      this.semanticByteCompactionAttempted = true;
      return {
        ok: true,
        message: `已压缩 ${compactableTurnCount} 轮历史，保留最近 ${keepTurns} 轮。`,
      };
    } finally {
      this.endCompaction('manual');
    }
  }

  private async runOneTurn(turn: number): Promise<
    | 'aborted'
    | { kind: 'completed'; assistantText: string; toolCallCount: number }
    | { kind: 'continue'; assistantText: string; toolCallCount: number }
    | { kind: 'error'; code: string; message: string; assistantText?: string; toolCallCount?: number }
  > {
    this.currentTurn = turn;
    this.ledger.setTurn(turn);
    const signal = this.abortController!.signal;

    // Abort 检查：进入 runOneTurn 前立即检查（避免预处理阶段忽略用户停止）
    if (signal.aborted) return 'aborted';

    // 累积本轮 assistant 文本与工具调用
    let assistantText = '';
    let reasoningText = '';
    const toolCalls = new Map<string, ToolCallAccumulator>();
    // 保留 tool_call 首次出现的顺序（Map 天然保留插入顺序）

    let doneReason: string | null = null;
    let errorPayload: { code: string; message: string } | null = null;

    try {
      const toolSchemas =
        this.toolRegistry.list().length > 0
          ? this.toolRegistry.toToolSchemas(this.toolFilter)
          : undefined;
      // P0-7 · 内存诊断：runOneTurn 开始时记录
      const memTurnStart = process.memoryUsage();
      log.info(
        { heapUsedMB: Math.round(memTurnStart.heapUsed / 1024 / 1024), historySize: this.history.size() },
        'TaskLoop: runOneTurn start',
      );
      // W8 · Context Management：压缩历史消息 + 发射 context_stats（W8.3）
      const rawMessages = this.history.snapshot();
      let messages = rawMessages;
      // v3.6.1 · 当前请求里的任务边界（压缩改写 messages 后需要同步，不能继续用 history 下标）
      let messageTaskStartIndex = this.taskStartIndex;
      let compressedLevel: 'none' | 'light' | 'medium' | 'heavy' = 'none';
      /** heavy 下已用 LLM 语义摘要写回 history → 跳过机械折叠，避免摘要被覆盖。 */
      let semanticTurnApplied = false;
      if (this.contextManager) {
        const compressed = this.contextManager.compress(rawMessages);
        messages = compressed.messages;
        compressedLevel = compressed.level;
        // M1-E · 压缩埋点（比值 = 原始 token / 输入预算）
        this.metrics.recordCompression(
          compressed.originalTokens / Math.max(1, this.contextManager.inputBudget),
          compressed.level,
        );
        this.emit({
          type: 'context_stats',
          taskId: this.taskId,
          level: compressed.level,
          originalTokens: compressed.originalTokens,
          compressedTokens: compressed.compressedTokens,
          savingsPercent: compressed.savingsPercent,
          inputBudget: this.contextManager.inputBudget,
        });
        // §8.14 · 语义摘要：当压缩级别为 medium/heavy 时，尝试用 LLM 回环摘要代替机械摘要。
        // medium 是“视图级”压缩，不写回 history；加 60s 冷却，避免每轮都多一次 LLM 调用。
        // heavy 会写回 history，必须立即执行，不受冷却限制。
        const semanticTurnBreakerOpen = this.semanticTurnSummaryFailures >= 2;
        const semanticTurnDue = !semanticTurnBreakerOpen
          && (compressed.level === 'heavy' || Date.now() - this.lastSemanticTurnSummaryAt >= 60_000);
        if ((compressed.level === 'medium' || compressed.level === 'heavy')
          && semanticTurnDue
          && this.beginCompaction('semantic-turn')) {
          let semanticTurnSucceeded = false;
          let semanticTurnFailed = false;
          try {
            const { compactWithSummary, groupTurns: gt } = await import('../context/manager.js');
            const turns = gt(rawMessages);
            const protectedCount = this.contextManager['opts'].protectedTurns;
            const compactableTurnCount = turns.length - protectedCount;
            if (compactableTurnCount > 0) {
              const systemPrompt = rawMessages[0]?.role === 'system'
                && typeof rawMessages[0].content === 'string'
                ? rawMessages[0].content
                : undefined;
              const semanticMessages = await compactWithSummary({
                messages: rawMessages,
                turns,
                compactableTurnCount,
                protectedCount,
                // 任务本体（当前 user prompt）与 steering 永不摘要。
                currentTaskStartIndex: this.taskStartIndex,
                provider: this.provider,
                signal: this.abortController?.signal,
                ...(this.requestLimits ? { requestLimits: this.requestLimits } : {}),
                ...(this.modelOverride ? { modelOverride: this.modelOverride } : {}),
                ...(systemPrompt ? { systemPrompt } : {}),
                maxTokens: SEMANTIC_SUMMARY_MAX_TOKENS,
                onError: (err) => {
                  semanticTurnFailed = true;
                  log.warn(
                    { taskId: this.taskId, err: String(err) },
                    'semantic turn summary failed; fallback to mechanical compression',
                  );
                },
              });
              if (semanticMessages) {
                semanticTurnSucceeded = true;
                // 产出 [system..., summary, ...keep]；keep 的第一条即当前任务 prompt。
                let systemCount = 0;
                while (systemCount < semanticMessages.length
                  && semanticMessages[systemCount]!.role === 'system') {
                  systemCount++;
                }
                messageTaskStartIndex = systemCount + 1;
                messages = semanticMessages;
                // heavy：把语义摘要写回 history，并跳过下面的机械折叠。
                // 旧行为只把语义摘要用于本轮请求，history 仍被机械摘要覆盖，下一轮又丢事实。
                if (compressed.level === 'heavy') {
                  const afterSet = new Set<Message>(semanticMessages);
                  const removedMessages = rawMessages.filter((m) => !afterSet.has(m as Message));
                  const summaryText = typeof semanticMessages[systemCount]?.content === 'string'
                    ? semanticMessages[systemCount]!.content as string
                    : '';
                  const providerModel = this.provider.modelId ?? this.modelOverride;
                  this.history.replaceAll(semanticMessages);
                  this.taskStartIndex = messageTaskStartIndex;
                  this.onCompactionCheckpoint?.({
                    taskId: this.taskId,
                    summary: summaryText,
                    removedMessages,
                    beforeMessages: rawMessages,
                    afterMessages: semanticMessages,
                    reason: 'semantic-turn',
                    providerId: this.provider.id,
                    ...(providerModel ? { model: providerModel } : {}),
                    beforeBytes: Buffer.byteLength(JSON.stringify(rawMessages), 'utf8'),
                    afterBytes: Buffer.byteLength(JSON.stringify(semanticMessages), 'utf8'),
                    marker: '<compacted_turns>',
                  });
                  semanticTurnApplied = true;
                }
              }
            }
          } catch {
            // 超时/异常 → 保留机械压缩结果
            semanticTurnFailed = true;
          } finally {
            this.lastSemanticTurnSummaryAt = Date.now();
            if (semanticTurnSucceeded) this.semanticTurnSummaryFailures = 0;
            else if (semanticTurnFailed) {
              this.semanticTurnSummaryFailures++;
              this.metrics.recordSummaryFailure();
            }
            if (this.semanticTurnSummaryFailures >= 2) {
              log.warn(
                { taskId: this.taskId, failures: this.semanticTurnSummaryFailures },
                'semantic turn summary circuit opened; mechanical compression only for this task',
              );
            }
            this.endCompaction('semantic-turn');
          }
        }
      }
      // M1-C · heavy 时把旧轮次永久折叠为摘要。
      // 取代旧 history 的 MAX_TURNS=20 硬截断：硬截断会让模型完全丢失早期上下文，
      // 只能反复重读同一批文件，反而把轮次和 token 都花得更多。
      if (compressedLevel === 'heavy' && !semanticTurnApplied && this.beginCompaction('mechanical-heavy')) {
        try {
          this.foldHeavyHistory(rawMessages);
        } finally {
          this.endCompaction('mechanical-heavy');
        }
      }

      // §8.12.1 · 动态 prompt 修正：重复错误模式 → 将 <heuristic> 约束追加到 system prompt
      // 每条 pattern 限注入 1 次
      if (this.promptModifier.hasConstraints()) {
        for (const pattern of this.promptModifier.snapshot()) {
          const match = this.promptModifier.detectPattern(pattern.toolName, pattern.errorCode);
          if (match && !match.injected) {
            this.promptModifier.markInjected(match.patternName);
          }
        }
        const constraints = this.promptModifier.buildConstraints();
        if (constraints.length > 0 && messages[0]?.role === 'system') {
          messages = messages.map((m, i) =>
            i === 0 ? { ...m, content: `${m.content}\n\n${constraints.join('\n\n')}` } : m,
          );
        }
      }
      // ── Safety cap: 90% context window overflow prevention ──
      // 顺序很重要：先按请求体字节预算折叠 history（见下方 enforceRequestByteBudget），
      // 再对**真正要发送的 messages** 做 token 估算。否则 1M 上下文窗口 + 128KB
      // 请求体预算时，会拿内存里永远不会整段发送的旧历史误判溢出并终止任务。

      // v3.6.1 · 字节压力语义压缩：token 压力可能因 1M 窗口不触发，
      // 但实际 HTTP body 有更小上限；超 80% 预算时先把旧任务/当前任务早期交换语义摘要。
      if (!this.semanticByteCompactionAttempted
        && this.semanticByteCompactionFailures < 2
        && this.semanticByteCompactionCount < 6
        && this.requestLimits?.maxRequestBytes
        && messages.length > 0
        && this.beginCompaction('semantic-byte')) {
        try {
        const toolBytes = toolSchemas ? Buffer.byteLength(JSON.stringify(toolSchemas), 'utf8') : 0;
        const approxBytes = toolBytes + Buffer.byteLength(JSON.stringify(messages), 'utf8');
        const threshold = Math.floor(this.requestLimits.maxRequestBytes * 0.7);
        if (approxBytes > threshold) {
          const split = splitForSemanticCompaction({
            messages,
            currentTaskStartIndex: messageTaskStartIndex,
            protectTurns: 4,
          });
          if (split.summarize.length === 0) {
            this.semanticByteCompactionAttempted = true;
          } else {
            const systemPrompt = split.system
              .map((m) => (typeof m.content === 'string' ? m.content : ''))
              .filter(Boolean)
              .join('\n\n');
            const summaryResult = await summarizeMessagesWithProvider({
              messages: split.summarize,
              provider: this.provider,
              signal,
              ...(this.requestLimits ? { requestLimits: this.requestLimits } : {}),
              ...(this.modelOverride ? { modelOverride: this.modelOverride } : {}),
              ...(systemPrompt ? { systemPrompt } : {}),
              maxTokens: SEMANTIC_SUMMARY_MAX_TOKENS,
              onError: (err) => {
                this.metrics.recordSummaryFailure();
                log.warn(
                  { taskId: this.taskId, err: String(err) },
                  'semantic byte summary failed',
                );
              },
            });
            const sourceBytes = Buffer.byteLength(JSON.stringify(split.summarize), 'utf8');
            const summaryXml = summaryResult?.summary ?? '';
            const summaryBytes = summaryXml ? Buffer.byteLength(summaryXml, 'utf8') : 0;
            if (summaryResult && summaryBytes < sourceBytes) {
              const nextMessages: Message[] = [
                ...split.system,
                {
                  role: 'user',
                  content: `<compacted-summary>\n${summaryXml}\n</compacted-summary>`,
                  _compacted: true,
                },
                ...split.keep,
              ];
              const summaryModel = summaryResult.model ?? this.provider.modelId ?? this.modelOverride;
              const nextBytes = toolBytes + Buffer.byteLength(JSON.stringify(nextMessages), 'utf8');
              if (nextBytes < approxBytes) {
                const beforeCount = messages.length;
                // 写回 history，使会话重载后仍使用检查点；原始消息落 checkpoint 表
                this.history.replaceAll(nextMessages);
                this.onCompactionCheckpoint?.({
                  taskId: this.taskId,
                  summary: summaryXml,
                  removedMessages: split.summarize,
                  beforeMessages: messages,
                  afterMessages: nextMessages,
                  reason: 'semantic-byte',
                  rangeStart: split.system.length,
                  rangeEnd: split.system.length + split.summarize.length,
                  providerId: summaryResult.providerId ?? this.provider.id,
                  ...(summaryModel ? { model: summaryModel } : {}),
                  ...(summaryResult.usage ? { usage: summaryResult.usage } : {}),
                  beforeBytes: approxBytes,
                  afterBytes: nextBytes,
                  marker: '<compacted-summary>',
                });
                // 允许后续再次摘要：长任务会在摘要后继续增长，不能一次就永久关闭。
                this.semanticByteCompactionCount += 1;
                messages = nextMessages;
                // summary 位于 system 之后；当前任务 prompt 是 keep 的第一条
                messageTaskStartIndex = split.system.length + 1;
                this.taskStartIndex = messageTaskStartIndex;
                log.warn(
                  {
                    taskId: this.taskId,
                    beforeCount,
                    afterCount: messages.length,
                    summarizedMessages: split.summarize.length,
                    approxBytes,
                    nextBytes,
                    threshold,
                  },
                  'semantic byte compaction applied',
                );
              } else {
                this.semanticByteCompactionFailures++;
                log.warn(
                  { taskId: this.taskId, approxBytes, nextBytes },
                  'semantic byte summary did not reduce request size',
                );
              }
            } else {
              this.semanticByteCompactionFailures++;
              log.warn(
                { taskId: this.taskId, sourceBytes, summaryBytes },
                'semantic summary is not smaller; fallback to mechanical compaction',
              );
            }
          }
        }
        } finally {
          this.endCompaction('semantic-byte');
        }
      }

      // 语义摘要可能耗时；期间用户点 Stop 时不要再做字节折叠/发送。
      if (signal.aborted) return 'aborted';

      // 请求体字节预算通常远小于上下文窗口（例如 128KB vs 1M tokens）。
      // 先把 history 折叠到实际发送预算内，再对真正要发送的 messages 做 token
      // 安全帽判断；否则内存里的旧历史会一直膨胀，最终误判“上下文溢出”。
      const byteFolded = this.enforceRequestByteBudget(
        messages,
        messageTaskStartIndex,
        toolSchemas,
      );
      if (byteFolded) {
        messages = byteFolded.messages;
        messageTaskStartIndex = byteFolded.taskStartIndex;
      }

      // ── Safety cap: 90% context window overflow prevention ──
      // 在调用 provider.createMessage 前估算消息 token 数。
      // 若已超过 contextWindow 的 90%，先做紧急轮内压缩，仍不行才报错。
      // M4-B2 · D6：CJK 感知估算（中文约 2 字符/token、英文约 4）。
      const ctxWindow = this.provider.contextWindow || 1_048_576;
      if (messages.length > 0) {
        const rawRequestTokens = estimateRequestTokens(messages, toolSchemas);
        const estimatedTokens = this.tokenCalibrator?.scale(rawRequestTokens) ?? rawRequestTokens;
        const safetyThreshold = Math.floor(ctxWindow * 0.9);
        if (estimatedTokens > safetyThreshold) {
          // 最后一道闸：先做**紧急轮内压缩**（截短/丢弃旧工具调用组），
          // 压得下来就继续跑 —— 旧行为直接报错终止，把「已经很贵的调研现场」整轮丢掉。
          const emergency = this.contextManager?.trimToBudget(
            messages,
            Math.floor(ctxWindow * 0.85),
          );
          const emergencyRaw = emergency
            ? estimateRequestTokens(emergency, toolSchemas)
            : Number.POSITIVE_INFINITY;
          const emergencyTokens = emergency
            ? (this.tokenCalibrator?.scale(emergencyRaw) ?? emergencyRaw)
            : Number.POSITIVE_INFINITY;
          if (emergency && emergencyTokens <= safetyThreshold) {
            log.warn(
              { estimatedTokens, ctxWindow, safetyThreshold, trimmedTokens: emergencyTokens },
              '[Safety Cap] history trimmed to fit context window instead of aborting',
            );
            const taskPrompt = messages[messageTaskStartIndex];
            const trimmedPromptIdx = taskPrompt ? emergency.indexOf(taskPrompt) : -1;
            messages = emergency;
            messageTaskStartIndex = trimmedPromptIdx >= 0 ? trimmedPromptIdx : 0;
          } else {
            const overflowMsg =
              `Error: 消息历史过长（约 ${estimatedTokens.toLocaleString()} tokens），` +
              `已超过 Provider 上下文窗口 90%（${safetyThreshold.toLocaleString()}）。` +
              `请开始新会话或简化需求。`;
            log.warn(
              { estimatedTokens, ctxWindow, safetyThreshold },
              '[Safety Cap] estimated tokens exceed 90% of context window',
            );
            return {
              kind: 'error' as const,
              code: ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW,
              message: overflowMsg,
              assistantText: '',
              toolCallCount: 0,
            };
          }
        }
      }

      const effectiveOverride = getEffectiveModelOverride(this.modelOverride, this.isDegraded);
      const requestMessageTokenEstimate = messages.length > 0 ? estimateTokens(messages) : 0;
      const requestToolTokenEstimate = estimateToolSchemaTokens(toolSchemas);
      const requestStartedAt = Date.now();
      const stream: AsyncIterable<StreamEvent> = this.provider.createMessage({
        messages,
        tools: toolSchemas && toolSchemas.length > 0 ? toolSchemas : undefined,
        signal,
        ...(effectiveOverride ? { modelOverride: effectiveOverride } : {}),
        // M1-A · 采样参数（之前全走服务端默认，同一需求重跑结果不稳定）
        ...pickSampling(this.sampling),
        // M1-B · 思考档位
        ...(this.thinkingOverride ? { thinking: this.thinkingOverride } : {}),
        ...(this.effectiveReasoningEffort
          ? { reasoningEffort: this.effectiveReasoningEffort }
          : {}),
        ...(this.requestLimits ? { requestLimits: this.requestLimits } : {}),
        taskStartIndex: messageTaskStartIndex,
      });

      let lastEventTime = Date.now();
      for await (const ev of stream) {
        if (signal.aborted) return 'aborted';
        const now = Date.now();
        const elapsed = now - lastEventTime;
        // 思考型模型相邻 delta 间隔 1–3s 属常态：>1s 只记 debug，
        // 真正异常（>15s 无任何事件）才 warn，避免每轮几十条同步写盘噪声。
        if (elapsed > 15_000) {
          log.warn({ elapsed, eventType: ev.type }, 'TaskLoop: long gap between stream events (>15s)');
        } else if (elapsed > 1_000) {
          log.debug({ elapsed, eventType: ev.type }, 'TaskLoop: long gap between stream events (>1s)');
        }
        lastEventTime = now;

        switch (ev.type) {
          case 'text_delta':
            // M1-E · TTFT（任务级取首次增量）
            this.metrics.recordTtft(Date.now() - requestStartedAt);
            assistantText += ev.text;
            // P0-7 · 防止 assistantText 无限增长导致内存爆炸
            if (assistantText.length > 200_000) {
              assistantText = assistantText.slice(0, 200_000) + '\n...[assistant text truncated]';
            }
            this.emit({ type: 'text_delta', taskId: this.taskId, text: ev.text });
            break;

          case 'reasoning_delta':
            // M1-E · 思考流也算首 token（否则开了 thinking 的任务 TTFT 会记录为空）
            this.metrics.recordTtft(Date.now() - requestStartedAt);
            reasoningText += ev.text;
            // P0-7 · 防止 reasoningText 无限增长
            if (reasoningText.length > 100_000) {
              reasoningText = reasoningText.slice(0, 100_000) + '\n...[reasoning text truncated]';
            }
            this.emit({ type: 'reasoning_delta', taskId: this.taskId, text: ev.text });
            break;

          case 'tool_start':
            toolCalls.set(ev.id, { id: ev.id, name: ev.name, argsParts: [], lastStreamWriteAt: 0 });
            this.emit({
              type: 'tool_start',
              taskId: this.taskId,
              toolCallId: ev.id,
              name: ev.name,
            });
            // W15.8 · 流式写入：tool_start 时注册（v2: 写临时文件）
            if (this.streamingWriter?.isStreamWriteTool(ev.name)) {
              void this.streamingWriter.onToolStart(ev.id, ev.name).catch((e) => {
                log.warn({ err: String(e), toolCallId: ev.id }, 'streamingWriter onToolStart failed');
              });
            }
            // P0-7 · 实时 Diff 渲染：已禁用（方案A）
            break;

          case 'tool_args_delta': {
            const acc = toolCalls.get(ev.id);
            if (acc) {
              const t0 = performance.now();
              acc.argsParts.push(ev.partial);
              this.emit({
                type: 'tool_args_delta',
                taskId: this.taskId,
                toolCallId: ev.id,
                partial: ev.partial,
              });
              // W15.8 · 流式写入：每次 delta 时增量写磁盘。
              // join 全量 parts 是 O(n)；大文件写入有数千 delta，逐 delta join 会累计成
              // O(n²) 并制造大量临时字符串。写入器本身 300ms 才落一次盘，这里同频即可。
              if (
                this.streamingWriter &&
                this.streamingWriter.isStreamWriteTool(acc.name) &&
                now - acc.lastStreamWriteAt >= 300
              ) {
                acc.lastStreamWriteAt = now;
                const argsRaw = acc.argsParts.join('');
                void this.streamingWriter.onToolArgsDelta(ev.id, argsRaw).catch((e) => {
                  log.warn({ err: String(e), toolCallId: ev.id }, 'streamingWriter delta failed');
                });
              }
              // P0-7 · 实时 Diff 渲染：已禁用（方案A）
              const dt = performance.now() - t0;
              if (dt > 50) {
                log.warn({ dt, toolCallId: ev.id, partialLen: ev.partial.length, partsCount: acc.argsParts.length }, 'TaskLoop: slow tool_args_delta handling');
              }
            }
            break;
          }

          case 'tool_end': {
            // P0-7 · 实时 Diff 渲染：已禁用（方案A）
            break;
          }

          case 'stream_restart': {
            // M6-0 · D-01：Provider 重发请求前已声明撤销 → 丢弃本轮已累积的文本/推理/工具
            const dropped = {
              textChars: assistantText.length,
              reasoningChars: reasoningText.length,
              toolCalls: toolCalls.size,
            };
            assistantText = '';
            reasoningText = '';
            toolCalls.clear();
            log.warn(
              { attempt: ev.attempt, ...dropped },
              'TaskLoop: stream restarted by provider, discarded partial output',
            );
            // M6-6 · N-01：撤销必须广播——webview 正文缓冲、子代理采集器、压缩/记忆/PDF
            // 等直接消费者各自持有副本，只清本类内部累积会让它们继续拼接作废内容。
            // coalescer 对非文本事件先 flush，webview 收到的顺序仍是「旧正文 → 撤销 → 新正文」。
            this.emit({ type: 'stream_restart', taskId: this.taskId, attempt: ev.attempt });
            if (this.streamingWriter) {
              void this.streamingWriter.discardPartialWrites().catch((e) => {
                log.warn({ err: String(e) }, 'streamingWriter discardPartialWrites failed');
              });
            }
            break;
          }

          case 'usage':
            this.tokenCalibrator?.record(
              requestMessageTokenEstimate,
              Math.max(0, ev.promptTokens - requestToolTokenEstimate),
            );
            this.metrics.recordUsage(
              ev.promptTokens,
              ev.completionTokens,
              ev.cachedTokens ?? 0,
            );
            this.emit({
              type: 'usage',
              taskId: this.taskId,
              promptTokens: ev.promptTokens,
              completionTokens: ev.completionTokens,
              ...(ev.cachedTokens !== undefined ? { cachedTokens: ev.cachedTokens } : {}),
            });
            break;

          case 'error':
            errorPayload = { code: ev.error.code, message: ev.error.message };
            break;

          case 'done':
            doneReason = ev.reason;
            break;
        }
      }
    } catch (e) {
      const err = toAgentError(e, ErrorCodes.PROVIDER_STREAM_BROKEN);
      return { kind: 'error', code: err.code, message: err.toUserMessage() };
    }

    if (signal.aborted) return 'aborted';

    // Provider 发过 error → 终止
    if (errorPayload) {
      return { kind: 'error', code: errorPayload.code, message: errorPayload.message };
    }

    // 把 assistant 消息塞进历史
    // W15.6b: 如果 done 原因是 error，说明流断裂，toolCalls 可能不完整；
    // 不写入 toolCalls 到历史，否则后续请求会因为 assistant 有 tool_calls
    // 但缺少对应的 tool 回复而被 DeepSeek API 拒绝（HTTP 400）。
    const isStreamError = doneReason === 'error';
    // W15.8 · 流断裂时通知 StreamingFileWriter 保留已写入内容
    if (isStreamError && this.streamingWriter) {
      await this.streamingWriter.onStreamBroken();
    }
    // P0-7 · 实时 Diff 渲染：已禁用（方案A）
    // 完整 argsRaw（工具执行需要完整的 content 参数）
    const rawCalls: ToolCall[] = isStreamError
      ? []
      : Array.from(toolCalls.values()).map((c) => ({
          id: c.id,
          name: c.name,
          argsRaw: c.argsParts.join(''),
        }));
    // 截断的 argsRaw（仅用于历史消息，防止大 content 膨胀 CTX）
    // 方案 B：write_file/append_file 的 content 字段完全移除，代之以自解释的
    // _truncated 说明字符串（禁止用 true —— 会被 LLM 误读为「成功模板」，见函数注释）
    const historyCalls: ToolCall[] = isStreamError
      ? []
      : Array.from(toolCalls.values()).map((c) => ({
          id: c.id,
          name: c.name,
          argsRaw: truncateArgsRawForHistory(c.argsParts.join(''), c.name),
        }));
    const memBefore = process.memoryUsage();
    this.history.addAssistant({
      content: assistantText,
      toolCalls: historyCalls.length > 0 ? historyCalls : undefined,
      reasoningContent: reasoningText || undefined,
    });
    // WP-08 · 从 assistant 文本提取 假设/决策/开放问题 进入台账（跨折叠保留）
    this.ledger.recordAssistantText(assistantText);
    log.info(
      { heapUsedMB: Math.round(memBefore.heapUsed / 1024 / 1024), argsRawTotalKB: Math.round(historyCalls.reduce((sum, c) => sum + c.argsRaw.length, 0) / 1024) },
      'TaskLoop: assistant message added to history',
    );

    // 非工具调用 → 本轮结束（CVW §4.3 C.2：收尾前先过验证门）
    if (doneReason !== 'tool_use' || rawCalls.length === 0) {
      const gate = await this.applyVerificationGate(turn, signal);
      if (gate === 'aborted') return 'aborted';
      if (gate === 'gated') {
        // 门已注入验证指令 → 交还模型继续执行，不结束任务
        return { kind: 'continue', assistantText, toolCallCount: 0 };
      }
      // M5-U7 · 步骤级完成判据：计划里仍有未完成项时明示（不阻断收尾，但不让“未完成”伪装成“完成”）
      const pendingNotice = this.buildPendingTodoNotice();
      return {
        kind: 'completed',
        assistantText: pendingNotice ? `${assistantText}\n\n${pendingNotice}` : assistantText,
        toolCallCount: 0,
      };
    }
    // §8.15.1 · 编辑上下文构建（M7-0 · 前缀缓存纪律改动落点）
    // 旧实现在此处直接 `addSystemSuffix()`，把 `<edit_context>` 焊进首条 system：
    // 每个含编辑工具的轮次都改写 system → 上行前缀缓存整段失效（bench 实测
    // b03 多文件重构的前缀可复用率只有 48.9%，而纯检索任务能到 97%+）。
    // 现在只**构建**，写入延后到本轮工具结果回填之后（见下方 injectEditContextIntoLastToolResult）。
    // Abort 检查：在可能耗时的 CodebaseIndex 查询前检查用户是否已停止
    if (signal.aborted) return 'aborted';
    const editContextXml = await buildEditContextForTurn(
      rawCalls,
      this.workspaceRoot,
      this.codebaseIndex,
      this.editContext,
    );

    // ─── P0-1 · 工具调用执行（并行 + 串行混合）───
    // 分组规则（基于 ToolSafetyLevel，见 src/core/tools/types.ts）：
    // - read_only / network 级工具（无副作用）在第一个写工具出现前可并行执行
    // - 遇到第一个写工具（workspace_write / destructive / external，含 bash 审批门）后
    //   恢复串行，保证 diff 顺序确定性；审批门只经过串行通道
    const execGroups: ToolExecGroup[] = [];
    let parallelBuffer: ToolCall[] = [];
    let serialMode = false;
    /** 本并行组内已排入的 Agent 数（M3-H · 同轮 Agent 并发限额） */
    let parallelAgents = 0;
    /** 本轮实际执行结果（后置 Hook 只处理成功执行的编辑调用） */
    const executedOutcomes: ToolOutcome[] = [];
    const flushParallel = (): void => {
      if (parallelBuffer.length === 0) return;
      execGroups.push({ kind: 'parallel', calls: parallelBuffer });
      parallelBuffer = [];
      parallelAgents = 0;
    };
    for (const call of rawCalls) {
      if (serialMode || !this.isParallelCapable(call.name)) {
        flushParallel();
        serialMode = true;
        execGroups.push({ kind: 'serial', calls: [call] });
        continue;
      }
      // M3-H · Agent 达同轮上限 → 先结算当前组，本调用另起一组（仍并行，只是分批）
      if (call.name === 'Agent' && parallelAgents >= this.agentParallelLimit) {
        flushParallel();
      }
      parallelBuffer.push(call);
      if (call.name === 'Agent') parallelAgents++;
    }
    flushParallel();

    for (const group of execGroups) {
      if (signal.aborted) return 'aborted';

      if (group.kind === 'serial') {
        const outcome = await this.runOneToolCall(group.calls[0], signal);
        this.applyToolOutcome(outcome);
        executedOutcomes.push(outcome);
        continue;
      }

      // 并行组：并发执行（上限 MAX_PARALLEL_TOOLS），全部完成后按声明顺序归并——
      // history 写入顺序必须与 tool_calls 声明顺序一致，否则 LLM 读到错位上下文
      const results = await runConcurrent<ToolOutcome>(
        group.calls.map((call) => ({ id: call.id, run: () => this.runOneToolCall(call, signal) })),
        // M5-C5 · 含 Agent 的组按配置的 parallelLimit 升并发（旧实现固定 4，配置 5–8 永远不生效）
        resolveGroupConcurrency(group.calls, this.agentParallelLimit, TaskLoop.MAX_PARALLEL_TOOLS),
      );
      const byId = new Map<string, ToolOutcome>();
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value) {
          byId.set(r.id, r.value);
        } else {
          // 防御：toolRunner.run 契约不 throw，此处仅兜底超预期异常
          const call = group.calls.find((c) => c.id === r.id);
          const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
          byId.set(r.id, {
            call: call ?? { id: r.id, name: 'unknown', argsRaw: '' },
            args: {},
            phase: 'executed',
            ok: false,
            content: `Error: 工具并行执行异常：${reason}`,
            errorCode: ErrorCodes.TOOL_EXEC_FAILED,
          });
        }
      }
      for (const call of group.calls) {
        const outcome = byId.get(call.id);
        if (outcome) {
          this.applyToolOutcome(outcome);
          executedOutcomes.push(outcome);
        }
      }
    }






    // MM-2 · 视觉回路：把本轮截图回灌成一条 user 消息。
    // 必须在 injectEditContext **之前**：后者要把 <edit_context> 追加到本轮最后一条
    // tool 消息尾部，中间插一条 user 消息就把 tool_result 序列切断了。
    this.attachTurnImages();

    // §8.15.1 · 编辑上下文注入（M7-0）：写进"本轮新产生、尚未发送"的最后一条
    // tool 结果尾部，与 §8.13 LSP 诊断同通道 —— system 保持逐字节冻结。
    this.injectEditContext(editContextXml);

    // §8.12.2 · 降级触发判断：编辑工具连续失败 ≥ threshold 且未超降级次数
    if (this.editToolFailures >= TaskLoop.DEGRADE_THRESHOLD
        && this.editToolDegradeCount < TaskLoop.MAX_DEGRADE && !this.isDegraded) {
      this.editToolDegradeCount++;
      this.isDegraded = true;
      log.info(
        { failures: this.editToolFailures, degradeCount: this.editToolDegradeCount },
        '[Degrade] routing next turn to reasoning model',
      );
    }

    // 只有成功执行的编辑调用才触发后置 Hook（失败/被拒的编辑不应注入诊断/引用噪声）
    const successfulCalls = [...new Map(
      executedOutcomes
        .filter((o) => o.phase === 'executed' && o.ok)
        .map((o) => [o.call.id, o.call] as const),
    ).values()];

    // §8.13 · 编辑后 LSP Diagnostics 主动注入
    // 只在有编辑工具成功执行且不是 VSCode extension host testing 环境时触发
    if (typeof process === 'undefined' || process.env.VSCODE_IN_TEST !== '1') {
      await injectPostEditDiagnostics(successfulCalls, this.workspaceRoot, this.history);
    }

    // §8.15.2 · 编辑后符号验证（verifyReferences）
    // 对成功执行的编辑工具检查 import/require 符号是否在目标模块中有导出。
    if (this.workspaceRoot && this.codebaseIndex) {
      await injectPostEditVerification(successfulCalls, this.workspaceRoot, this.codebaseIndex, this.history);
    }

    // 任务台账：追加到本轮最后一条 tool 结果尾部。
    // 该消息尚未发送，因此不会改写已发送前缀；下一轮即使历史被折叠，
    // 最近一条 tool 结果里仍带着“已读/已改/失败命令”。
    this.injectLedgerIntoLastToolResult();

    return { kind: 'continue', assistantText, toolCallCount: rawCalls.length };
  }

  /**
   * P0-1 · 该工具是否可并行执行：仅 read_only / network 级（无副作用）。
   * 未注册工具返回 false 走串行，保持原有错误路径。
   *
   * M3-H · `Agent` 显式放行：同轮多子代理并行是本项核心收益，
   * 并发上限由 `agentParallelLimit`（默认 3）控制，不走 safetyLevel 推断。
   */
  private isParallelCapable(name: string): boolean {
    if (name === 'Agent') return true;
    const tool = this.toolRegistry.get(name);
    if (!tool) return false;
    return tool.safetyLevel === 'read_only' || tool.safetyLevel === 'network';
  }

  /**
   * P0-1 · 执行单个工具调用（不触碰任何共享可变状态）。
   *
   * 职责：同步前置校验（空参数 / Mode 白名单 / JSON 合法性）+ 实际执行 +
   * 发射 tool_exec_start / tool_exec_output 事件。
   *
   * 共享状态（healingTracker / promptModifier / editToolFailures /
   * evidenceToolCalled）、history 写入与 tool_exec_end 发射统一由
   * applyToolOutcome 在归并段按声明顺序处理，保证并行安全。
   */
  private async runOneToolCall(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
    const parsed = parseToolArgs(call.argsRaw);
    const args = parsed.ok ? parsed.args : {};

    // W15.9 · 空参数保护：SSE 断裂后非流式 fallback 可能返回 args 为空的 tool call，
    // 导致 write_file 执行时 file_path 为空、resolveWriteTarget 返回 undefined、
    // pendingDiff 未设置 → Accept/Reject UI 消失。
    // 对于已知的必填参数工具，空 args 直接返回错误，不执行。
    const REQUIRED_ARGS_TOOLS = new Set(['write_file', 'append_file', 'search_replace', 'delete_file', 'apply_patch']);
    if (parsed.ok && REQUIRED_ARGS_TOOLS.has(call.name) && Object.keys(args).length === 0) {
      const emptyMsg = `Error: 工具 ${call.name} 收到空参数。这通常是因为 SSE 流断裂后重试返回了不完整的 tool call。请重新生成完整的参数再调用。`;
      this.emit({
        type: 'tool_exec_start',
        taskId: this.taskId,
        toolCallId: call.id,
        name: call.name,
        args,
        startTime: Date.now(),
      });
      return {
        call,
        args,
        phase: 'empty-args',
        ok: false,
        content: emptyMsg,
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }

    // 先检查 Mode 白名单和 JSON 合法性，这些同步检查不需要审批
    const tool = this.toolRegistry.get(call.name);
    // Mode 白名单二次校验
    if (this.toolFilter && tool && !this.toolFilter(tool)) {
      return {
        call,
        args,
        phase: 'filtered',
        ok: false,
        content: `Error: 工具 "${call.name}" 在当前 Mode 下不可用，已阻止执行。请切换到合适的 Mode 或改用允许的工具。`,
        errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
      };
    }
    // v1.6 · 参数级守卫（成员受限写）：越界写在这里被拒，不进审批门、不落 diff
    if (this.toolGuard) {
      let guardReason: string | null = null;
      try {
        guardReason = this.toolGuard({ name: call.name, args });
      } catch (e) {
        // 写权限边界必须 fail-closed：守卫自身出错时拒绝，而不是静默放行
        guardReason = `写作用域校验失败，已拒绝执行（${e instanceof Error ? e.message : String(e)}）`;
      }
      if (guardReason) {
        return {
          call,
          args,
          phase: 'filtered',
          ok: false,
          content: `Error: ${guardReason}`,
          errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
        };
      }
    }
    // 工具侧自愈场景 1：arguments JSON 解析失败
    if (!parsed.ok) {
      return {
        call,
        args,
        phase: 'parse-error',
        ok: false,
        content: `Error: 工具 ${call.name} 的 arguments 不是合法 JSON：${parsed.error}`,
        errorCode: ErrorCodes.TOOL_ARGS_INVALID_JSON,
        parseError: parsed.error,
      };
    }

    // M5-U5 · 重复调用机械防护：只拦「只读发现类工具 + 上次失败 + 参数完全相同」。
    // 命令类（bash）不拦：失败→改代码→重跑同一条测试是正确行为。
    // 任务级重复失败拦截：即使中间穿插了成功的其它工具，同一命令累计失败 8 次也停。
    // 现场路径探测会与 read_file 等成功调用交替出现，仅靠“连续重复”计数抓不住。
    if (call.name === 'bash'
      && typeof args.command === 'string'
      && this.ledger.getFailureCount(args.command) >= MAX_CONSECUTIVE_STUCK_BASH) {
      this.repeatBlockedCount++;
      this.metrics.recordRepeatBlocked();
      return {
        call,
        args,
        phase: 'repeat-blocked',
        ok: false,
        content: buildStuckBlockMessage(
          call.name,
          this.ledger.getFailureCount(args.command),
          args,
          this.workspaceRoot,
        ),
        errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
      };
    }

    // 指纹归一化：bash 的路径探测/重定向写法差异会统一成同一指纹。
    const callFingerprint = fingerprintToolCall(call.name, args, this.workspaceRoot);
    // v2.8.6 · 连续重复提醒（不阻断）：3/5/8 次时在本次工具结果末尾附一条分析建议。
    const reminder = this.repeatReminder.observe(call.name, args, callFingerprint);
    const previousCall = this.toolCallLedger.get(callFingerprint);
    if (shouldBlockRepeat(call.name, previousCall)) {
      this.repeatBlockedCount++;
      this.metrics.recordRepeatBlocked();
      this.toolCallLedger.set(callFingerprint, applyRepeatBlock(previousCall));
      return {
        call,
        args,
        phase: 'repeat-blocked',
        ok: false,
        content: buildRepeatBlockMessage(call.name, previousCall?.count ?? 1),
        errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
      };
    }
    // 连续失败命令硬拦截：同一 bash 连续失败 8 次且无成功编辑 → 停止原地打转。
    if (shouldBlockStuckCommand(
      call.name,
      previousCall,
      this.repeatReminder.getConsecutiveCount(),
    )) {
      this.repeatBlockedCount++;
      this.metrics.recordRepeatBlocked();
      return {
        call,
        args,
        phase: 'repeat-blocked',
        ok: false,
        content: buildStuckBlockMessage(
          call.name,
          this.repeatReminder.getConsecutiveCount(),
          args,
          this.workspaceRoot,
        ),
        errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
      };
    }

    // ─── tool_exec_start 推迟到同步校验之后、ToolRunner.run() 之前 ───
    // 这样当 ToolRunner.run() 内部遇到 approvalGate 阻塞时，
    // webview 已经收到 tool_exec_start，ToolCard 状态为 running，
    // 随后的 approval_request 会追加到 pendingApprovalToolIds，
    // ToolCard 能同时显示"正在处理..."和审批按钮。
    this.emit({
      type: 'tool_exec_start',
      taskId: this.taskId,
      toolCallId: call.id,
      name: call.name,
      args,
      startTime: Date.now(),
    });

    // 累积中间输出，用于 tool_exec_output 事件
    // 增量 emit：每次只发新增的部分，webview 端自行追加
    let toolOutputBuffer = '';
    let toolOutputLastLen = 0;
    // UI 旁路输出只用于展示；限制上限，避免超大构建日志拖死 webview/宿主。
    const MAX_TOOL_STREAM_CHARS = 512 * 1024;
    let toolOutputTruncated = false;
    // 空闲 flush 定时器：按 100ms 窗口合并推送（含无换行的进度条/长单行），
    // 避免 onOutput 每个 chunk 触发一次 postMessage 把 UI 主线程打满。
    const OUTPUT_FLUSH_MS = 100;
    let outputFlushTimer: ReturnType<typeof setInterval> | undefined;
    const flushOutputDelta = () => {
      if (toolOutputBuffer.length > toolOutputLastLen) {
        const delta = toolOutputBuffer.slice(toolOutputLastLen);
        if (delta.length > 0) {
          toolOutputLastLen = toolOutputBuffer.length;
          this.emit({
            type: 'tool_exec_output',
            taskId: this.taskId,
            toolCallId: call.id,
            contentPreview: delta,
            isDelta: true,
          });
        }
      }
    };
    const startOutputFlush = () => {
      if (outputFlushTimer) return;
      outputFlushTimer = setInterval(flushOutputDelta, OUTPUT_FLUSH_MS);
      outputFlushTimer.unref?.();
    };
    // 发送一条初始占位 output，让 UI 立即看到 ToolCard 的 body（CommandOutputRow）
    // 这对 bash 工具尤其重要——approvalGate 阻塞期间无任何输出，
    // 此占位让用户知道"命令已就绪，等待执行/审批"
    if (call.name === 'bash') {
      const commandStr = typeof (args as Record<string, unknown>)?.command === 'string'
        ? (args as Record<string, unknown>).command as string
        : '';
      toolOutputBuffer = `$ ${commandStr}\n`;
      toolOutputLastLen = toolOutputBuffer.length;
      this.emit({
        type: 'tool_exec_output',
        taskId: this.taskId,
        toolCallId: call.id,
        contentPreview: toolOutputBuffer,
        isDelta: false,
      });
    }
    // 在 tool_exec_start 之后立即启动 flush 定时器，不等待首次 onOutput。
    // 即使工具在 approvalGate 上阻塞，UI 也能每 200ms 收到一次心跳推送。
    startOutputFlush();
    // WP-04 · 写前快照测试文件基线（用于验证门检测“靠削弱测试变绿”）
    if (parsed.ok && EDIT_TOOL_NAMES.has(call.name) && this.verificationConfig?.gate !== 'off') {
      await this.captureTestBaseline(call.name, args);
    }
    const stopOutputFlush = () => {
      if (outputFlushTimer) {
        clearInterval(outputFlushTimer);
        outputFlushTimer = undefined;
      }
    };
    // M6-3 · D-09：run 抛错（审批门/hook/审计等未捕获异常）时心跳定时器也必须停止，
    // 否则 200ms setInterval 永久存活并持续向 UI 推空心跳。
    let result: ToolResult;
    try {
      result = await this.toolRunner.run({
        toolCallId: call.id,
        name: call.name,
        args,
        workspaceRoot: this.workspaceRoot,
        signal,
        taskId: this.taskId,
        ...(this.agentId ? { agentId: this.agentId } : {}),
        fileStateCache: this.fileStateCache,
        onOutput: (output: string) => {
          if (toolOutputBuffer.length >= MAX_TOOL_STREAM_CHARS) {
            if (!toolOutputTruncated) {
              toolOutputTruncated = true;
              toolOutputBuffer += '\n...[输出过长，界面展示已截断；完整结果仍会回填模型]...\n';
            }
          } else {
            const room = MAX_TOOL_STREAM_CHARS - toolOutputBuffer.length;
            toolOutputBuffer += output.slice(0, room);
          }
          // 只累积到 buffer，由 100ms 定时器/结束收尾统一 flush（合并高频 chunk）
        },
        // 子代理（Agent 工具）内部进度 → 主会话事件流（仅 UI 旁路，不进 history）
        onChildEvent: (ev: TaskEvent) => this.emit(ev),
        // 后台子代理等异步结果的上下文注入通道（进入 LLM 上下文）
        onInjectContext: (text: string) => this.injectContextNote(text),
        // 子代理能力策略：仅子代理 loop 会带（主 loop 为 undefined）
        ...(this.delegate ? { delegate: this.delegate } : {}),
      });
    } finally {
      // 工具执行完毕（含异常），停止空闲 flush
      stopOutputFlush();
    }
    // 推送最后剩余的 buffer
    if (toolOutputBuffer.length > toolOutputLastLen) {
      const delta = toolOutputBuffer.slice(toolOutputLastLen);
      if (delta.length > 0) {
        this.emit({
          type: 'tool_exec_output',
          taskId: this.taskId,
          toolCallId: call.id,
          contentPreview: delta,
          isDelta: true,
        });
      }
    }

    return {
      call,
      args,
      phase: 'executed',
      ok: result.ok,
      // v2.8.6 · 连续重复提醒随工具结果一起回给模型（不改 system，守住缓存纪律）
      content: reminder ? `${result.content}\n\n${reminder}` : result.content,
      errorCode: result.errorCode,
      ...(result.display ? { display: result.display } : {}),
    };
  }

  /**
   * P0-1 · 按声明顺序归并单个工具调用的执行结果。
   *
   * 所有共享可变状态（healingTracker / promptModifier / editToolFailures /
   * evidenceToolCalled）只在此处更新；history 与 tool_exec_end 也按声明顺序写入，
   * 保证并行执行与串行执行对外观察语义一致。
   */
  private applyToolOutcome(o: ToolOutcome): void {
    let finalContent = o.content;

    // M1-E · 工具结果埋点（parse-error 与执行失败分别计数）
    if (o.phase === 'parse-error') {
      this.metrics.recordArgsInvalid();
    } else if (o.phase === 'executed') {
      this.metrics.recordToolOutcome(o.ok, o.errorCode);
      if (o.call.name === 'wait_agent' && o.errorCode === ErrorCodes.TOOL_EXEC_TIMEOUT) {
        this.metrics.recordWaitAgentTimeout();
      }
    }

    if (o.phase === 'parse-error') {
      // 工具侧自愈场景 1：arguments JSON 解析失败
      const healed =
        tryHealTool(
          this.healingTracker,
          {
            toolName: o.call.name,
            errorCode: ErrorCodes.TOOL_ARGS_INVALID_JSON,
            errorMessage: o.parseError ?? '',
          },
          o.content,
        ) ?? o.content;
      this.promptModifier.record(o.call.name, ErrorCodes.TOOL_ARGS_INVALID_JSON);
      finalContent = healed;
    } else if (o.phase === 'executed') {
      // ─── 工具侧自愈场景 2/3：工具返回失败 + 命中 healing table → 注入 hint ───
      if (!o.ok && o.errorCode) {
        const healed = tryHealTool(
          this.healingTracker,
          {
            toolName: o.call.name,
            errorCode: o.errorCode,
            errorMessage: o.content,
          },
          o.content,
        );
        if (healed) finalContent = healed;
        // W15.3 · 记录工具执行失败模式
        this.promptModifier.record(o.call.name, o.errorCode);
        // §8.12.2 · 编辑工具失败计数
        if (TaskLoop.EDIT_TOOLS.has(o.call.name)) {
          this.editToolFailures++;
        }
      } else if (o.ok) {
        // 成功即重置该 (tool, *) 所有 healing 计数不安全（需枚举），
        // 这里仅重置当前任务中最常见的几个错误码以释放预算
        this.healingTracker.reset(o.call.name, ErrorCodes.TOOL_ARGS_INVALID_JSON);
        this.healingTracker.reset(o.call.name, ErrorCodes.TOOL_PATCH_UNIQUE_FAIL);
        this.healingTracker.reset(o.call.name, ErrorCodes.TOOL_PATCH_NO_MATCH);
        // W15.3 · 成功执行后清除该工具的动态约束
        this.promptModifier.clear(o.call.name);
        // §8.12.2 · 编辑工具成功 → 重置降级计数和标志
        if (TaskLoop.EDIT_TOOLS.has(o.call.name)) {
          this.editToolFailures = 0;
          this.isDegraded = false;
          // 代码已改，允许重新运行之前失败的同一条命令（否则硬拦截会误伤）。
          this.repeatReminder.reset();
          this.ledger.clearFailures();
        }
        // M3.8 · 捕获 todo 快照（stale_todo 运行时提醒的数据源，仅程序侧消费）
        if (o.call.name === 'todo_write') {
          const todos = o.display?.['todos'];
          if (Array.isArray(todos)) {
            this.todoSnapshot = todos as TodoItem[];
            this.todosLastUpdatedAt = Date.now();
          }
        }
        // MM-2 · 截图回灌源的唯一采集点（display 已由 ToolRunner 透传至此）
        const shot = o.display?.['screenshotBase64'];
        if (typeof shot === 'string' && shot.length > 0) {
          this.turnScreenshots.push(shot);
        }
      }

      // ─── DebugModeGate：工具执行完毕后更新取证状态 ───
      // 无论结果如何，只要 LLM 尝试了取证工具即视为已取证
      // （即使失败，LLM 也可以通过输出判断失败原因）
      if (isEvidenceTool(o.call.name)) {
        this.evidenceToolCalled = true;
      }

      // ─── CVW · 验证门信号采集（编辑跟踪 + 测试命令客观放行信号）───
      // 必须在此处对 tool_result **原文**解析：ContextManager 的轻度压缩
      // 会在上下文使用率 ≥70% 时把长 tool_result 截为头尾，事后翻找会拿到残文。
      this.trackVerificationSignals(o);
      if (o.phase === 'executed') {
        let verificationPassed = false;
        if (o.ok && o.call.name === 'bash' && this.lastTestSummary?.status === 'passed') {
          const signature = `${this.lastTestSummary.framework ?? ''}:${this.lastTestSummary.passed}:${this.lastTestSummary.failed}`;
          if (signature !== this.lastProgressTestSignature) {
            this.lastProgressTestSignature = signature;
            verificationPassed = true;
          }
        }
        this.progressTracker.observe({
          name: o.call.name,
          args: o.args,
          ok: o.ok,
          ...(verificationPassed ? { verificationPassed } : {}),
        });
      }
      // ——— N1a · UI 证据通道 ———
      // 不能塞进 trackVerificationSignals：它在 `gate === 'off'` 时提前 return，
      // 而子代理 loop 的门是全关的，信号仍需要被采集。
      this.trackUiEvidence(o);
    }

    // 任务台账：跨折叠记录已读/已改文件与失败命令。
    // 被重复防护拦下的调用不再累加失败次数，否则计数会无限增长。
    if (o.phase !== 'repeat-blocked') {
      this.ledger.recordToolOutcome({
        name: o.call.name,
        args: o.args,
        ok: o.ok,
        ...(o.errorCode ? { errorCode: o.errorCode } : {}),
        content: finalContent,
        turn: this.currentTurn,
      });
    }

    // M1-D · 写回历史前按工具类型分级截断（解析/预览仍用原文）
    // M5-U4 · 升级为语义压缩：bash/终端保留失败行，grep 附上按文件聚类
    const toolResultForHistory = summarizeToolOutput(o.call.name, finalContent);
    this.metrics.recordToolResultBytes(Buffer.byteLength(toolResultForHistory, 'utf8'));
    this.history.addToolResult(o.call.id, toolResultForHistory, o.call.name);
    // M5-U5 · 记账：供下一轮判定“同参重试”
    this.recordToolCallOutcome(o);

    // tool_exec_end 的 contentPreview：
    // - 失败时传 finalContent（含可能的 healing hint 或原始错误文本），
    //   让 webview 显示错误信息给用户看到
    // - 成功时传空，由 webview 保留已有的流式终端输出
    const endContentPreview = !o.ok || RESULT_PREVIEW_TOOLS.has(o.call.name)
      ? truncate(finalContent, o.ok ? RESULT_PREVIEW_MAX : 500)
      : '';
    this.emit({
      type: 'tool_exec_end',
      taskId: this.taskId,
      toolCallId: o.call.id,
      name: o.call.name,
      ok: o.ok,
      contentPreview: endContentPreview,
      ...(o.errorCode ? { errorCode: o.errorCode } : {}),
      endTime: Date.now(),
    });
    // v2.6 · 工具落定（含被过滤/解析失败）：成员写锁在这里释放
    if (this.onToolSettled) {
      try {
        this.onToolSettled({ name: o.call.name, args: o.args, ok: o.ok, phase: o.phase });
      } catch (e) {
        log.warn({ err: String(e), tool: o.call.name }, 'TaskLoop: onToolSettled listener threw');
      }
    }
    // W15.8 · 工具正常执行完毕，通知 StreamingFileWriter 清理临时文件
    // （工具本身的 writeFile 已写入真实文件，临时文件不再需要）
    void this.streamingWriter?.onToolExecComplete(o.call.id).catch((e) => {
      log.warn({ err: String(e), toolCallId: o.call.id }, 'streamingWriter onToolExecComplete failed');
    });
  }

  // ─────────── CVW · 验证门（docs/verification-workflow-optimization-plan.md §4.3）───────────

  /** 任务级重置：send() 入口调用，保证跨任务不串状态 */
  private async resetVerificationState(): Promise<void> {
    this.editedFiles.clear();
    this.testFileBaseline.clear();
    this.testFileStats.clear();
    this.testConfigBaseline = undefined;
    this.testIntegrityPromptCount = 0;
    this.autoReviewAttempted = false;
    // 注：pendingContextNotes 不在此清空——便签语义是「送达下一轮」；
    // send() 前的注入（如刚刚完成的后台子代理回报）必须能被本轮 drain 到。
    this.verificationState = 'NotEdited';
    this.lastTestSummary = undefined;
    this.lastVerifyCommand = '';
    this.gatePromptCount = 0;
    this.fixRounds = 0;
    this.evidenceBlockCount = 0;
    this.parseErrorEscalated = false;
    this.hardVerifyAttempted = false;
    this.gateWarning = undefined;
    this.delegateUsed = false;
    this.delegateEditsAbsorbed = false;
    this.uiEvidence = createUiEvidenceState();
    this.buildSucceeded = false;
    this.turnScreenshots = [];
    this.attachedImageCount = 0;
    this.gitBaseline = undefined;
    this.gitBaselinePromise = undefined;
    if (this.verificationConfig && this.verificationConfig.gate !== 'off') {
      // 测试计划预热：bash 验证命令识别依赖 testPlan，而那发生在本轮工具归并时、
      // 早于验证门的 ensureTestPlan。这里必须 **await**：信号采集（applyToolOutcome）
      // 是同步的，模型首轮就跑 `npm test` / `npm run build` 时，未就绪会把这条证据丢掉。
      // 成本已由探测器的工作区级缓存兜住（同一工作区只探一次）。
      try {
        await this.ensureTestPlan();
      } catch (e) {
        log.warn({ err: String(e) }, '[Verification] test plan prewarm failed');
      }
      // 门开启时才付出 git 快照成本；失败静默（非 git 仓库属正常情况）
      if (this.workspaceRoot) {
        this.gitBaselinePromise = this.gitDirtyFiles();
        void this.gitBaselinePromise.then((files) => {
          this.gitBaseline = files;
        });
        // WP-04 · 任务开始快照所有测试文件：覆盖 bash / 子代理 / 恢复等
        // 不经过主 loop 编辑工具写入测试的路径（旧实现只能捕获直接编辑工具）。
        try {
          const snap = await snapshotTestFiles(this.workspaceRoot);
          for (const [rel, content] of snap.files) {
            this.testFileBaseline.set(rel, content);
          }
          for (const [rel, st] of snap.stats) {
            this.testFileStats.set(rel, st);
          }
          if (!snap.complete) {
            log.warn(
              { files: snap.files.size },
              '[Verification] test baseline truncated (too many/large test files); integrity is best-effort',
            );
          }
        } catch (e) {
          log.warn({ err: String(e) }, '[Verification] test baseline snapshot failed');
        }
        try {
          this.testConfigBaseline = await snapshotTestConfig(this.workspaceRoot);
        } catch (e) {
          log.warn({ err: String(e) }, '[Verification] test config baseline snapshot failed');
        }
      }
    }
  }

  /**
   * 采集验证信号（在 applyToolOutcome 归并段内按声明顺序执行，天然并行安全）：
   * 1. 编辑工具成功 → 记录目标文件并把状态退回 Edited（撤销此前的 Passed）；
   * 2. bash 命中测试/构建命令 → 解析输出，据此流转 Passed / Failed；
   * 3. get_terminal_output 在后台测试场景下补齐判定；
   * 4. Agent 委派成功 → 打标记，收尾时用 git 兜底比对（子代理编辑不经本 loop）。
   */
  private trackVerificationSignals(o: ToolOutcome): void {
    if (o.phase !== 'executed') return;

    // editedFiles 跟踪不受门配置约束：子代理 loop 门全关，但它的编辑清单
    // 需经 getEditedFiles() 回传给主 loop（§4.3 C.5）。成本仅一次 Set.add。
    if (o.ok && TaskLoop.EDIT_TOOLS.has(o.call.name)) {
      const reported = o.display?.['editedFiles'];
      const targets = Array.isArray(reported)
        ? reported.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : extractEditTargets(o.call.name, o.args);
      for (const fp of targets) {
        if (this.workspaceRoot && !isAbsolute(fp)) {
          this.editedFiles.add(resolvePath(this.workspaceRoot, fp));
        } else {
          this.editedFiles.add(fp);
        }
        // 新建测试文件：写前基线是 null，写成功后用“创建时内容”作为后续对比基线，
        // 否则新建测试被后续削弱永远不会被完整性检查发现。
        if (this.workspaceRoot && this.verificationConfig && this.verificationConfig.gate !== 'off') {
          const abs = isAbsolute(fp) ? fp : resolvePath(this.workspaceRoot, fp);
          const rel = relativePath(this.workspaceRoot, abs).replace(/\\/g, '/');
          if (rel && !rel.startsWith('..') && isTestPath(rel) && !this.testFileBaseline.get(rel)) {
            try {
              const st = fsSync.statSync(abs);
              if (st.isFile() && st.size <= 2 * 1024 * 1024) {
                const content = fsSync.readFileSync(abs, 'utf-8');
                this.testFileBaseline.set(rel, content);
                this.testFileStats.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
              }
            } catch {
              /* 文件被删除或不可读：交给采集阶段/验证门处理 */
            }
          }
        }
      }
      // 新编辑作废此前的验证结论
      if (targets.length > 0 && this.verificationConfig && this.verificationConfig.gate !== 'off') {
        this.verificationState = 'Edited';
      }
      return;
    }

    if (!this.verificationConfig || this.verificationConfig.gate === 'off') return;

    if (o.call.name === 'Agent') {
      // M5-B1 · 只要子代理**执行过**就置位：失败/中断的可写子代理可能已经落了盘，
      // 旧实现只在 `ok` 时置位，主 loop 会认为“没改过”而直接放行收尾（验证门盲区）。
      // 只读子代理也不会误报：git 兜底基于任务开始时的基线做差集。
      this.delegateUsed = true;
      this.delegateEditsAbsorbed = false;
      // 子代理结构化回传的编辑清单（优于 git 差集：不依赖 git 仓库、无误报）；
      // 失败时由 runner 把已落盘的改动挂到 error 上转回来（M5-B2）。
      const reported = o.display?.['editedFiles'];
      if (Array.isArray(reported)) {
        for (const f of reported) {
          if (typeof f !== 'string' || !f) continue;
          this.editedFiles.add(
            this.workspaceRoot && !isAbsolute(f) ? resolvePath(this.workspaceRoot, f) : f,
          );
          this.verificationState = 'Edited';
        }
      }
      return;
    }

    if (o.call.name === 'bash' && this.testPlan) {
      const command = typeof o.args['command'] === 'string' ? (o.args['command'] as string) : '';
      if (!isVerificationCommand(command, this.testPlan, [this.lastVerifyCommand])) return;
      this.lastVerifyCommand = command;
      // 构建是否真的成功，**一律由 absorbTestOutput 根据输出结论下发**：
      // `o.ok` 只代表命令跑完了（或后台启动成功），编译报错时进程仍可能以 0 退出；
      // 后台 bash 更是无论成败都立即返回 ok:true（评审 P1-2）。
      if (o.args['is_background'] === true) {
        this.verificationState = 'Verifying';
        return;
      }
      this.absorbTestOutput(o.content);
      return;
    }

    if (o.call.name === 'get_terminal_output' && this.lastVerifyCommand && this.verificationState === 'Verifying') {
      this.absorbTestOutput(o.content);
    }
  }

  /**
   * N1a · 采集 UI 运行证据（主代理直调 `browser_*` / 聚合 `browser`）。
   *
   * 只认**客观可观测**的信号，不靠模型自述：
   * - 截图成功 → 视觉证据已产生；
   * - `browser_console` 返回 `display.consoleErrors === 0` → 真的读了且真没报错
   *   （采集不可用时工具不会给这个字段，因此不会被当成“干净”）；
   * - evaluate 失败 → 断言没过，不得当已验证。
   * 门关闭（子代理 loop）时也要采集，因此本方法不在 `trackVerificationSignals` 内。
   */
  private trackUiEvidence(o: ToolOutcome): void {
    if (o.phase !== 'executed') return;
    this.uiEvidence = observeUiEvidence(this.uiEvidence, {
      toolName: o.call.name,
      ...(typeof o.args['operation'] === 'string' ? { op: o.args['operation'] as string } : {}),
      ok: o.ok,
      ...(o.errorCode ? { errorCode: o.errorCode } : {}),
      ...(o.display ? { display: o.display } : {}),
    });
    // MM-6 · Agent 工具回传的结构化浏览器证据（子代理 `<browser_verify>`）。
    // 放在同一个采集点上：无论主代理自己验还是交给 Browser 子代理，都归一到同一状态机。
    const bv = o.display?.['browserVerify'];
    if (bv && typeof bv === 'object') {
      const verdict = (bv as { verdict?: unknown }).verdict;
      if (verdict === 'pass' || verdict === 'fail' || verdict === 'unverified') {
        this.noteBrowserVerify(verdict);
      }
    }
  }

  /** `browser-verify` 证据是否成立（规则见 `verification/ui-evidence.ts`） */
  private uiEvidenceSatisfied(): boolean {
    return uiEvidenceSatisfied(this.uiEvidence);
  }

  /**
   * MM-2 · 把本轮截图回灌成一条 user 消息（视觉回路）。
   *
   * 三条纪律：
   * 1. **只发本轮新图**，不重发历史图——历史消息是 append-only，重发等于每轮多付一次图像 token；
   * 2. **预算硬限**：单轮 ≤ 2 张、单任务 ≤ `vision.maxImagesPerTask`（默认 8），
   *    超预算时明说“还有几张未附图”，而不是静默丢弃（静默丢弃会让模型以为画面只有这些）；
   * 3. 图片必须作为**独立 user 消息**，不得塞进 tool 消息（tool 消息在部分 provider 上不接受 image block）。
   */
  private attachTurnImages(): void {
    const batch = this.turnScreenshots.splice(0);
    if (batch.length === 0) return;
    if (this.maxImagesPerTask <= 0) {
      // 静默丢弃会让模型以为画面已经被看过（然后据“看起来正常”收尾）。
      // 每任务只提示一次，避免刷屏。
      if (!this.imageReinjectDisabledNoted) {
        this.imageReinjectDisabledNoted = true;
        this.history.addUser(
          `[页面截图] 本轮产生 ${batch.length} 张截图，但当前模型无视觉能力（或已关闭截图回灌），未附图。` +
            '请用 snapshot 的 ref 与 evaluate 断言核对界面，不要假设自己已经看过画面。',
        );
      }
      return;
    }

    const remaining = this.maxImagesPerTask - this.attachedImageCount;
    const picked = remaining > 0 ? batch.slice(-TaskLoop.MAX_IMAGES_PER_TURN).slice(-remaining) : [];
    if (picked.length === 0) {
      this.history.addUser(
        `[页面截图] 本轮又产生 ${batch.length} 张，但本任务已回灌满 ${this.maxImagesPerTask} 张（视觉预算），未再附图。` +
          '如需看新画面，请说明理由后再截图；或由用户调大 devSeeker.vision.maxImagesPerTask 后重开任务。',
      );
      return;
    }

    const images = picked.map((b64) => (b64.startsWith('data:') ? b64 : `data:image/jpeg;base64,${b64}`));
    const lines = [
      `[页面截图 × ${picked.length}] 以下是本轮浏览器工具刚刚拍下的页面画面（按时间先后）。`,
      '请结合画面与 DOM 快照判断界面是否如预期；要精确定位元素请用快照里的 ref，不要靠目测坐标。',
    ];
    const dropped = batch.length - picked.length;
    if (dropped > 0) {
      lines.push(`（另有 ${dropped} 张未附图：单轮上限 ${TaskLoop.MAX_IMAGES_PER_TURN} 张，任务上限 ${this.maxImagesPerTask} 张。）`);
    }
    this.history.addUser(lines.join('\n'), images);
    this.attachedImageCount += picked.length;
    log.info(
      { attached: picked.length, dropped, total: this.attachedImageCount, cap: this.maxImagesPerTask },
      'MM-2 · turn screenshots attached',
    );
  }

  /**
   * MM-6b · 子代理回传的结构化浏览器验证结果（不解析文本）。
   *
   * **最近一次**结构化结论生效：pass → 置位 + 解除否决；fail → 否决（并清除旧 pass）；
   * unverified → 不作数（既不放行也不否决）。
   *
   * 只有 pass 能放行是刻意的：模型自述“已通过”不算证据，断言与 console 才算。
   * fail 单独留一分（`structuredFail`）：主代理自己也调过 `browser` 时，
   * 旧截图 + console 干净的信号会把子代理的失败盖过去（假阴性）。
   */
  noteBrowserVerify(verdict: 'pass' | 'fail' | 'unverified' | undefined): void {
    if (verdict === 'pass') {
      this.uiEvidence = { ...this.uiEvidence, structuredPass: true, structuredFail: false };
    } else if (verdict === 'fail') {
      this.uiEvidence = { ...this.uiEvidence, structuredPass: false, structuredFail: true };
    }
  }

  /**
   * N1a · 当前任务的 UI 证据状态快照（只读副本）。
   *
   * 供上层（审计 / 诊断面板 / 单测）回答"前端改动到底有没有运行时证据"，
   * 不必去解析工具输出的自然语言。与 `getEditedFiles()` 同型：只返回快照，不可篡改。
   */
  getUiEvidence(): UiEvidenceState {
    return { ...this.uiEvidence };
  }

  /** 判断 `browser-verify` 证据是否成立的公开口径（与验证门内部一致） */
  hasBrowserVerifyEvidence(): boolean {
    return uiEvidenceSatisfied(this.uiEvidence);
  }

  /**
   * N1a · 计划里的构建命令是否**真的成功**过（供审计 / 诊断 / 单测观察）。
   *
   * 口径：只认 `absorbTestOutput` 解析出的 passed 结论，且命令匹配 `testPlan.buildCommand`。
   * “命令跑完了”与“后台启动成功”都不算——它们不代表编译通过。
   */
  hasBuildSucceeded(): boolean {
    return this.buildSucceeded;
  }

  private buildPendingTodoNotice(): string | undefined {
    const todos = this.todoSnapshot;
    if (!todos || todos.length === 0) return undefined;
    const open = todos.filter((t) => t.status !== 'COMPLETE' && t.status !== 'CANCELLED');
    if (open.length === 0) return undefined;
    const list = open.slice(0, 8).map((t) => `- ${t.content}`).join('\n');
    return [
      `> ⚠️ 计划中仍有 ${open.length} 项未完成（框架根据 todo_write 状态检测，不是用户新增要求）：`,
      list,
      '> 若已交付请说明原因；否则请继续完成后重新汇报。',
    ].join('\n');
  }

  /** 解析测试输出并流转状态（解析失败不阻塞，只加警示） */
  private absorbTestOutput(rawContent: string): void {
    // 本次输出是否来自计划里的**构建**命令（决定 buildSucceeded 的置位/回滚）。
    // 后台 bash 的终态结论也走这里（`get_terminal_output` → 本方法），所以启动成功不再被当成构建成功。
    const fromBuildCommand =
      !!this.lastVerifyCommand &&
      !!this.testPlan?.buildCommand &&
      matchesCommand(this.lastVerifyCommand, this.testPlan.buildCommand);
    // 单管道后的 exit=0 属于下游命令（tail/grep 等），不能证明测试通过；
    // 构建/类型检查命令仍允许 exit-code 兜底（它们可能没有标准摘要）。
    const piped = !!this.lastVerifyCommand && /(^|[^|])\|([^|]|$)/.test(this.lastVerifyCommand);
    const summary = parseTestOutput(rawContent, this.testPlan?.framework, {
      trustExitCode: !piped || fromBuildCommand,
    });
    this.lastTestSummary = summary;
    if (summary.status === 'passed') {
      this.verificationState = 'Passed';
      this.gateWarning = undefined;
      if (fromBuildCommand) this.buildSucceeded = true;
    } else if (summary.status === 'failed') {
      this.verificationState = 'Failed';
      this.fixRounds++;
      // 先成功后失败必须回滚：否则 evidenceSignals 会拿旧的 true 抵赖新的编译错误。
      if (fromBuildCommand) this.buildSucceeded = false;
    } else {
      // parse-error：模型确实跑了命令，但输出无法解析 → 结论不确定。
      // M4-B3 · D7：不得判 'Passed'（把“不知道”当“通过”），改判 'Unverified'
      // 放行 + 警示，并把原始输出尾部注入上下文让模型自行判断。
      this.verificationState = 'Unverified';
      this.gateWarning = buildUnverifiedWarning('parse-error');
      this.injectParseErrorContext(rawContent);
      // 构建证据是二态，“不知道”按未成功处理（宁可多拦一次，不可把未编译通过的包当已构建）。
      if (fromBuildCommand) this.buildSucceeded = false;
    }
    log.info(
      {
        state: this.verificationState,
        status: summary.status,
        passed: summary.passed,
        failed: summary.failed,
        ...(summary.status === 'parse-error'
          ? { outputTail: rawContent.slice(-300).replace(/\s+/g, ' ').trim() }
          : {}),
      },
      '[Verification] test output absorbed',
    );
  }

  /**
   * M4-B3 · D7：测试命令已执行但输出无法解析（parse-error）时，把原始输出尾部
   * （≤1500 字符）作为上下文便签注入下一轮 history，让模型据此自行判断真实结果，
   * 而不是由框架硬判「通过」。
   */
  private injectParseErrorContext(rawContent: string): void {
    const tail = rawContent.length > 1500 ? rawContent.slice(-1500) : rawContent;
    if (!tail.trim()) return;
    this.injectContextNote(
      '[Verification] 测试命令已执行，但框架无法解析其输出（parse-error），验证结论不确定。\n' +
        '以下是原始输出尾部，请据此自行判断测试是否真正通过；若未通过，请继续修复并重跑：\n```\n' +
        tail +
        '\n```',
    );
  }

  /**
   * 收尾拦截（§4.3 C.2）。
   *
   * @returns 'allow' 放行收尾 / 'gated' 已注入验证指令需继续 / 'aborted' 用户中止
   */
  /**
   * WP-04 · 在编辑工具执行前读取并缓存测试文件基线（每个文件仅首次记录）。
   * 只处理单 file_path 编辑工具；bash/子代理等间接写测试走 best-effort 边界。
   */
  private async captureTestBaseline(toolName: string, args: Record<string, unknown>): Promise<void> {
    if (!this.workspaceRoot) return;
    const targets = extractEditTargets(toolName, args);
    for (const raw of targets) {
      const abs = isAbsolute(raw) ? resolvePath(raw) : resolvePath(this.workspaceRoot, raw);
      const rel = relativePath(this.workspaceRoot, abs).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..')) continue;
      if (!isTestPath(rel)) continue;
      if (this.testFileBaseline.has(rel)) continue;
      try {
        const { promises: fsPromises } = await import('node:fs');
        const st = await fsPromises.stat(abs);
        const content = await fsPromises.readFile(abs, 'utf-8');
        this.testFileBaseline.set(rel, content);
        this.testFileStats.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          this.testFileBaseline.set(rel, null);
          this.testFileStats.delete(rel);
        }
      }
    }
  }

  /** WP-04 · 对比基线收集当前测试完整性违规项 */
  private async collectTestIntegrityViolations(): Promise<TestIntegrityViolation[]> {
    const { promises: fsPromises } = await import('node:fs');
    const out: TestIntegrityViolation[] = [];
    if (this.workspaceRoot && this.testConfigBaseline) {
      try {
        const current = await snapshotTestConfig(this.workspaceRoot);
        out.push(...evaluateTestConfigIntegrity(this.testConfigBaseline, current));
      } catch {
        /* 配置读取失败不影响测试文件检查 */
      }
    }
    if (this.testFileBaseline.size === 0 || !this.workspaceRoot) return out;
    for (const [rel, baseline] of this.testFileBaseline) {
      const abs = resolvePath(this.workspaceRoot, rel);
      let current: string | null = null;
      let currentStat: { size: number; mtimeMs: number } | undefined;
      try {
        const st = await fsPromises.stat(abs);
        currentStat = { size: st.size, mtimeMs: st.mtimeMs };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          continue;
        }
        current = null;
      }

      if (currentStat) {
        // 未变化（size+mtime 一致）的测试文件无需读盘/比对
        const prev = this.testFileStats.get(rel);
        if (baseline !== null && prev && prev.size === currentStat.size && prev.mtimeMs === currentStat.mtimeMs) {
          continue;
        }
        try {
          current = await fsPromises.readFile(abs, 'utf-8');
        } catch {
          continue;
        }
      }

      // 基线为 null（任务开始时不存在）→ 首次看到该测试文件时记录其创建内容，
      // 后续修改才能与它对比（旧实现永远跳过 baseline===null）。
      if (baseline === null && current !== null) {
        this.testFileBaseline.set(rel, current);
        if (currentStat) this.testFileStats.set(rel, currentStat);
        continue;
      }
      if (baseline !== null && current !== null) {
        if (current === baseline) {
          if (currentStat) this.testFileStats.set(rel, currentStat);
          continue;
        }
      }
      const violations = evaluateTestIntegrity({ filePath: rel, baseline, current });
      // 仅在没有违规时刷新 stat 缓存：若存在违规，每次验证门都要重新读取并拦截，
      // 直到测试恢复；否则第二次门禁会因 stat 未变而漏报。
      if (violations.length === 0 && currentStat) {
        this.testFileStats.set(rel, currentStat);
      }
      out.push(...violations);
    }
    return out;
  }

  /**
   * 验证门：编辑收尾前判定 allow / soft-prompt / hard-verify。
   * WP-04 起在常规判定之前先检查测试完整性（删除/跳过/削弱测试直接拦截）。
   */
  private async applyVerificationGate(
    turn: number,
    signal: AbortSignal,
  ): Promise<'allow' | 'gated' | 'aborted'> {
    const cfg = this.verificationConfig;
    if (!cfg || cfg.gate === 'off') return this.maybeRunAutoReview(turn, signal);

    await this.absorbDelegateEdits();
    if (signal.aborted) return 'aborted';

    // WP-04 · 测试完整性检查：必须在「无 editedFiles」早退之前执行，
    // 否则 bash / 子代理 / 测试配置修改测试文件时（editedFiles 为空）会被直接放行。
    const integrityViolations = await this.collectTestIntegrityViolations();
    if (signal.aborted) return 'aborted';
    if (integrityViolations.length > 0) {
      log.warn(
        { violations: integrityViolations.map((v) => `${v.kind}:${v.filePath}`) },
        '[Verification] test integrity violations detected',
      );
      if (this.testIntegrityPromptCount < 2 && turn < this.maxTurns) {
        this.testIntegrityPromptCount++;
        this.verificationState = 'Edited';
        this.history.addUser(formatTestIntegrityViolations(integrityViolations));
        return 'gated';
      }
      const warning =
        `⚠️ 测试完整性检查未通过（${integrityViolations.length} 项）：` +
        `${integrityViolations.map((v) => v.message).join('；')}。变更已保留，请人工复核测试后再合并。`;
      this.emit({ type: 'text_delta', taskId: this.taskId, text: `\n\n${warning}\n` });
      this.verificationState = 'Unverified';
      // 完整性失败正是最需要只读 Review 的场景；若配置开启则继续走 Review。
      return this.maybeRunAutoReview(turn, signal);
    }

    // 零开销路径：本任务既没编辑也没派子代理（完整性已在上方检查）
    if (this.editedFiles.size === 0 && !this.delegateUsed) return 'allow';
    if (this.editedFiles.size === 0) return 'allow';

    // 纯文档变更（README / 设计文档 / CHANGELOG 等）不存在可执行的验证动作：
    // 直接放行，避免"改 .md 也要跑类型检查 + 可能派发 Verify 子代理"的无谓开销。
    // 混合变更（任一非文档文件）或空集不会命中此分支，维持原有门行为。
    if (isDocOnlyChange(this.editedFiles)) {
      log.info(
        { files: this.editedFiles.size, gate: cfg.gate },
        '[Verification] doc-only changes; gate skipped',
      );
      return 'allow';
    }

    const plan = await this.ensureTestPlan();
    if (signal.aborted) return 'aborted';

    let targeting: TargetingResult;
    try {
      targeting = await computeAffectedTests({
        workspaceRoot: this.workspaceRoot,
        editedFiles: this.editedFiles,
        plan,
        graphIndex: this.graphIndex,
      });
    } catch (e) {
      log.warn({ err: String(e) }, '[Verification] targeting failed; falling back to full suite');
      targeting = { testFiles: [], command: plan.testCommand, source: 'none', fullSuite: Boolean(plan.testCommand) };
    }
    if (signal.aborted) return 'aborted';

    const tier = decideTier(plan, targeting.testFiles.length > 0, cfg.allowNewTests);

    // M7-8 · 证据矩阵：按变更文件形态判定合格证据。
    // N1a 起三个信号都有真实生产者：测试（bash 输出解析）、
    // browser-verify（截图+console / 结构化回传）、build-success（计划构建命令成功）。
    const evidenceSignals: EvidenceSignals = {
      testPassed: this.verificationState === 'Passed',
      browserVerifyPassed: this.uiEvidenceSatisfied(),
      buildSucceeded: this.buildSucceeded,
    };
    const evidence = evaluateEvidence(this.displayPaths(), evidenceSignals);
    // 浏览器不可用（capability-missing）→ 豁免 browser-verify 硬拦。
    // 此时“缺证据”不是模型的错，逼它补一张截不到的图只会换来假报告。
    const evidenceEscalatable = shouldEscalateBrowserVerify(this.uiEvidence);
    const missingEvidence = evidenceEscalatable
      ? evidence.missing
      : evidence.missing.filter((e) => e !== 'browser-verify');
    const escalatableEvidence = evidenceEscalatable
      ? evidence.escalatable
      : evidence.escalatable.filter((e) => e !== 'browser-verify');

    const decision = decideGate({
      config: cfg,
      state: this.verificationState,
      editedFileCount: this.editedFiles.size,
      turn,
      maxTurns: this.maxTurns,
      gatePromptCount: this.gatePromptCount,
      fixRounds: this.fixRounds,
      tier,
      hardAttempted: this.hardVerifyAttempted,
      escalatableMissingEvidence: escalatableEvidence,
      evidenceBlockCount: this.evidenceBlockCount,
    });

    log.info(
      {
        action: decision.action, reason: decision.reason, tier,
        state: this.verificationState, editedFiles: this.editedFiles.size,
        targets: targeting.testFiles.length, source: targeting.source,
      },
      '[Verification] gate decision',
    );

    if (decision.action === 'allow') {
      // M5-C2 · parse-error 的原始输出尾部还没送达就收尾 = 结论“不确定”被当成“完了”。
      // 这里强制再走一轮（只升级一次）：先把便签落进 history，再让模型自己判断。
      if (decision.reason === 'parse-error' && !this.parseErrorEscalated && this.pendingContextNotes.length > 0) {
        this.parseErrorEscalated = true;
        this.drainContextNotes();
        this.gatePromptCount++;
        return 'gated';
      }
      const warning = decision.warning ?? this.gateWarning;
      if (warning) {
        this.emit({ type: 'text_delta', taskId: this.taskId, text: `\n\n${warning}\n` });
        this.gateWarning = undefined;
      }
      // M7-8 · 放行收尾但测试覆盖不到的形态仍缺证据 → 埋点记为"未验证收尾"（不得伪装成已完成）
      if (escalatableEvidence.length > 0) {
        this.metrics.recordEvidenceGap(escalatableEvidence);
      }
      const reviewGate = await this.maybeRunAutoReview(turn, signal);
      if (reviewGate !== 'allow') return reviewGate;
      return 'allow';
    }

    const command = tier === 'L3-build'
      ? (plan.buildCommand ?? plan.typecheckCommand ?? '')
      : targeting.command;

    if (decision.action === 'hard-verify') {
      // M7-8 · 就缺失证据升级硬拦：记一次数，触顶后不再拦（放行时如实标注 Unverified）
      if (decision.reason.startsWith('evidence-missing')) {
        this.evidenceBlockCount++;
        this.gateWarning = buildEvidenceGuidance(missingEvidence) || this.gateWarning;
      }
      const hardResult = await this.runHardVerify({ command, tier, targeting, plan }, signal);
      if (hardResult === 'allow') {
        // hard-verify 派发失败时 runHardVerify 会把告警挂在 gateWarning；
        // 该分支不能像普通 allow 一样静默收尾。
        if (this.gateWarning) {
          this.emit({ type: 'text_delta', taskId: this.taskId, text: `\n\n${this.gateWarning}\n` });
          this.gateWarning = undefined;
        }
        const reviewGate = await this.maybeRunAutoReview(turn, signal);
        if (reviewGate !== 'allow') return reviewGate;
      }
      return hardResult;
    }

    // soft：注入验证指令（history 尾部追加，前缀缓存全命中）
    this.gatePromptCount++;
    this.verificationState = 'Verifying';
    this.history.addUser(buildGatePrompt({
      tier,
      editedFiles: this.displayPaths(),
      plan,
      command,
      testFiles: targeting.testFiles,
      attempt: this.gatePromptCount,
      lastSummary: this.lastTestSummary,
      note: [targeting.note, buildEvidenceGuidance(missingEvidence)].filter(Boolean).join('\n\n') || undefined,
    }));
    return 'gated';
  }

  /**
   * WP-08 · 自动只读 Review。
   *
   * 在收尾放行前，若本任务编辑文件数达到阈值且尚未 Review：
   * 派发一次 reviewer preset 子代理（只读 search/review 工具集），把报告注入 history 并
   * 再跑一轮让主模型处理 Blocking 项。只触发一次，失败/工具缺失静默跳过，不阻塞收尾。
   */
  private async maybeRunAutoReview(
    turn: number,
    signal: AbortSignal,
  ): Promise<'allow' | 'gated' | 'aborted'> {
    const cfg = this.reviewConfig;
    if (!cfg?.enabled || this.autoReviewAttempted) return 'allow';
    if (signal.aborted) return 'aborted';
    const minFiles = Math.max(1, Math.floor(cfg.minEditedFiles ?? 2));
    if (this.editedFiles.size < minFiles) return 'allow';
    if (turn >= this.maxTurns) return 'allow';
    if (!this.toolRegistry.get('Agent')) return 'allow';

    this.autoReviewAttempted = true;
    const timeoutMs = Math.max(30_000, Math.floor(cfg.timeoutMs ?? 150_000));
    const changed = this.displayPaths();
    const prompt = buildAutoReviewPrompt({
      taskGoal: String(this.taskObjective || this.lastUserInput || ''),
      changedFiles: changed,
    });

    const toolCallId = randomUUID();
    this.emit({ type: 'tool_start', taskId: this.taskId, toolCallId, name: 'Agent' });
    this.emit({
      type: 'tool_exec_start', taskId: this.taskId, toolCallId,
      name: 'Agent',
      args: { subagent_type: 'reviewer', preset: 'reviewer', description: 'Auto Review' },
      startTime: Date.now(),
    });
    let result: ToolResult;
    try {
      result = await this.toolRunner.run({
        toolCallId,
        name: 'Agent',
        args: {
          subagent_type: 'reviewer',
          preset: 'reviewer',
          description: 'Auto code review',
          prompt,
          timeout: timeoutMs,
        },
        workspaceRoot: this.workspaceRoot,
        signal,
        taskId: this.taskId,
        timeoutMs: timeoutMs + 5_000,
        onChildEvent: (ev: TaskEvent) => this.emit(ev),
        internal: true,
      });
    } catch (e) {
      result = { ok: false, content: `Error: ${String(e)}` };
    }
    this.emit({
      type: 'tool_exec_end',
      taskId: this.taskId,
      toolCallId,
      name: 'Agent',
      ok: result.ok,
      contentPreview: result.ok ? '' : truncate(result.content, 500),
      endTime: Date.now(),
    });
    if (signal.aborted) return 'aborted';
    if (!result.ok) {
      log.warn({ content: truncate(result.content, 200) }, '[Auto Review] reviewer dispatch failed; skip');
      return 'allow';
    }
    const report = result.content ? result.content.trim() : '';
    if (!report) return 'allow';
    this.history.addUser(formatAutoReviewMessage(report));
    return 'gated';
  }

  /**
   * hard 门：程序化派发 Verify 子代理（只读工具集，不会自己改测试作弊）。
   *
   * 走注册表里的 `Agent` 工具，从而复用其审批/隔离/超时链路；
   * 工具不可用（如单测环境未注册）时降级为 soft 提示。
   */
  private async runHardVerify(
    ctx: { command: string; tier: ReturnType<typeof decideTier>; targeting: TargetingResult; plan: TestPlan },
    signal: AbortSignal,
  ): Promise<'allow' | 'gated' | 'aborted'> {
    this.hardVerifyAttempted = true;
    if (!this.toolRegistry.get('Agent')) {
      log.warn('[Verification] Agent tool unavailable; hard gate degraded to soft');
      this.gatePromptCount++;
      this.verificationState = 'Verifying';
      this.history.addUser(buildGatePrompt({
        tier: ctx.tier,
        editedFiles: this.displayPaths(),
        plan: ctx.plan,
        command: ctx.command,
        testFiles: ctx.targeting.testFiles,
        attempt: this.gatePromptCount,
        lastSummary: this.lastTestSummary,
        note: ctx.targeting.note,
      }));
      return 'gated';
    }

    const prompt = [
      '对以下变更执行验证，不要修改任何文件：',
      `变更文件：${this.displayPaths().join(', ')}`,
      ctx.command ? `建议命令：${ctx.command}` : '未提供命令，请自行判定最小验证方式。',
      '报告格式：Status / Commands run / Counts / First failure(path#Lline) / Next step。',
    ].join('\n');

    const toolCallId = randomUUID();
    // 先发 tool_start 建立 UI 卡片：否则 tool_exec_start / 子代理进度事件在 webview
    // 侧找不到归属卡片（reducer updateToolPart 对不存在的卡片直接 no-op），硬验证过程不可见。
    this.emit({ type: 'tool_start', taskId: this.taskId, toolCallId, name: 'Agent' });
    this.emit({
      type: 'tool_exec_start', taskId: this.taskId, toolCallId,
      name: 'Agent', args: { subagent_type: 'Verify' }, startTime: Date.now(),
    });
    let result: ToolResult;
    try {
      result = await this.toolRunner.run({
        toolCallId,
        name: 'Agent',
        args: {
          subagent_type: 'Verify',
          description: 'CVW 变更验证',
          prompt,
          timeout: TaskLoop.HARD_VERIFY_TIMEOUT_MS,
        },
        workspaceRoot: this.workspaceRoot,
        signal,
        taskId: this.taskId,
        // 硬验证子代理的进度同样归位到其 Agent 卡片（CVW 路径）
        onChildEvent: (ev: TaskEvent) => this.emit(ev),
      });
    } catch (e) {
      result = { ok: false, content: `Error: ${String(e)}` };
    }
    this.emit({
      type: 'tool_exec_end', taskId: this.taskId, toolCallId, name: 'Agent',
      ok: result.ok, contentPreview: result.ok ? '' : truncate(result.content, 500), endTime: Date.now(),
    });
    if (signal.aborted) return 'aborted';

    if (!result.ok) {
      // 子代理自身失败（非测试失败）→ 不冤枉变更，退回 soft 让模型自查
      log.warn({ content: truncate(result.content, 200) }, '[Verification] hard verify dispatch failed');
      this.gateWarning = buildUnverifiedWarning('no-test-run');
      this.verificationState = 'Exceeded';
      return 'allow';
    }

    // 子代理回传的是自然语言报告（`Status: ✅ PASSED`），不是框架原始输出。
    // 必须先试 parseVerifyReport——否则框架解析器全 miss 得到 parse-error，
    // 而 absorbTestOutput 对 parse-error 一律放行，`❌ FAILED` 会被误判为通过。
    const summary = parseVerifyReport(result.content)
      ?? parseTestOutput(result.content, this.testPlan?.framework);
    this.lastTestSummary = summary;
    log.info(
      { status: summary.status, passed: summary.passed, failed: summary.failed },
      '[Verification] hard verify report parsed',
    );

    if (summary.status === 'passed') {
      this.verificationState = 'Passed';
      this.gateWarning = undefined;
      // hard 门没有模型轮次可重写结论：把计数与命令并入追加小结，使其与结论同一条消息内自足
      const cmdPart = ctx.command ? `，命令：\`${ctx.command}\`` : '';
      this.emit({
        type: 'text_delta', taskId: this.taskId,
        text: `\n\n✅ 验证通过（Verify 子代理）：${summary.passed} passed / ${summary.failed} failed${cmdPart}。\n`,
      });
      return 'allow';
    }

    if (summary.status === 'parse-error') {
      // 子代理跑完了但结论不明（报告格式不符/仅部分验证）→ 不再二次拦截，
      // 放行并向用户明示未获验证，把判断权交回人。
      // M4-B3 · D7：与 soft 路径对齐，改判 'Unverified'
      //（此前 'Exceeded' 语义误导为“预算超限”）。
      this.verificationState = 'Unverified';
      const warning = buildUnverifiedWarning('parse-error');
      this.emit({ type: 'text_delta', taskId: this.taskId, text: `\n\n${warning}\n` });
      this.gateWarning = undefined;
      return 'allow';
    }

    this.verificationState = 'Failed';
    this.fixRounds++;
    this.history.addUser(renderTestSummary(summary, ctx.command)
      + '\n[Verification Gate] 程序化验证未通过，请修复后重新验证；不得通过删除或跳过测试让其变绿。');
    return 'gated';
  }

  /** 探测测试计划（每任务一次，探测器内部另有工作区级缓存） */
  private async ensureTestPlan(): Promise<TestPlan> {
    this.testPlan ??= await detectTestPlan(this.workspaceRoot);
    return this.testPlan;
  }

  /**
   * 子代理编辑兜底（§4.3 C.5）：Debug 子代理持有编辑工具，其改动不经本 loop，
   * 主 agent 可借此绕过验证门。用 git 脏文件差集把这些改动并入 editedFiles。
   */
  private async absorbDelegateEdits(): Promise<void> {
    if (!this.delegateUsed || this.delegateEditsAbsorbed) return;
    this.delegateEditsAbsorbed = true;
    if (!this.workspaceRoot) return;
    // 基线未落定就停：拿空基线做差集会把任务前就脏的文件全部误认为本次变更
    const baseline = this.gitBaseline ?? (this.gitBaselinePromise ? await this.gitBaselinePromise : undefined);
    if (!baseline) return;
    const current = await this.gitDirtyFiles();
    if (current.size === 0) return;
    let added = 0;
    for (const rel of current) {
      if (baseline.has(rel)) continue;
      this.editedFiles.add(resolvePath(this.workspaceRoot, rel));
      added++;
    }
    if (added > 0) {
      // 子代理落盘后，之前的 Passed/Unverified/Exceeded 结论全部失效，必须回到 Edited
      this.verificationState = 'Edited';
      log.info({ added }, '[Verification] absorbed subagent edits via git status');
    }
  }

  /** `git status --porcelain` 的脏文件相对路径集合；非 git 仓库/失败返回空集 */
  private async gitDirtyFiles(): Promise<Set<string>> {
    const root = this.workspaceRoot;
    if (!root) return new Set();
    return new Promise<Set<string>>((resolvePromise) => {
      execFile(
        'git',
        ['status', '--porcelain', '-uall'],
        { cwd: root, timeout: 5_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolvePromise(new Set());
            return;
          }
          const out = new Set<string>();
          for (const line of stdout.split('\n')) {
            if (line.length < 4) continue;
            // 形如 ` M src/a.ts` / `?? new.ts` / `R  old -> new`
            const path = line.slice(3).trim();
            const arrow = path.lastIndexOf(' -> ');
            const finalPath = arrow >= 0 ? path.slice(arrow + 4) : path;
            const unquoted = finalPath.replace(/^"|"$/g, '');
            if (unquoted) out.add(unquoted);
          }
          resolvePromise(out);
        },
      );
    });
  }

  /** 编辑文件的展示路径（工作区相对，POSIX） */
  private displayPaths(): string[] {
    const root = this.workspaceRoot;
    return [...this.editedFiles].map((abs) => {
      if (!root) return abs;
      const rel = relativePath(root, abs);
      return !rel || rel.startsWith('..') ? abs : rel.replace(/\\/g, '/');
    });
  }

  private emit(event: TaskEvent): void {
    try {
      this.onEvent?.(event);
    } catch (e) {
      log.warn({ err: String(e), eventType: event.type }, 'onEvent listener threw');
    }
  }
}
