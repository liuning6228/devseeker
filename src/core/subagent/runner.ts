/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * SubagentRunner —— 子代理执行器（DESIGN §M8.3）
 *
 * 核心思路：复用主进程的 TaskLoop + ToolRegistry，但通过 toolFilter 把工具裁剪
 * 到子代理允许的白名单，Prompt 换成子代理专属的 systemPrompt，消息历史完全独立。
 *
 * v3.0（Phase 5 Phase D）扩展：
 * - Fork 上下文继承（mode='fork'）：子代理复用父的 `forkContextMessages`，共享 prompt cache
 * - CacheSafeParams 五维保证：systemPrompt / tools / model / messages / thinkingConfig byte 一致
 * - Parallel 支持：接收 `runConcurrent()` 的调度
 * - Background 支持：通过 `runBackgroundAgent()` 包装
 *
 * 隔离保证：
 * - 独立 TaskLoop 实例（独立 taskId / 独立 MessageHistory）
 * - 独立 SystemPrompt（不带主 Agent 的 rules / skills / memory）
 * - 独立 onEvent（默认不发射，保持主会话干净）
 * - 工具白名单严格校验（TaskLoop toolFilter 既过 schema 又在执行前二次校验）
 * - Fork 时克隆 contentReplacementState 保证 replacement 决策一致性
 *
 * 取消/超时：
 * - `opts.signal`（父任务取消）或 `invocation.timeout`（默认 120s）任一触发 → loop.abort()
 *
 * 返回：回传 summary + stats（工具调用次数），不把子代理全部消息塞回主会话。
 */

import type { IProvider } from '../../providers/base.js';
import { TaskLoop, type TaskLoopToolFilter } from '../task/loop.js';
import type { ToolApprovalGate } from '../tools/registry.js';
import type { ApprovalAuditSink } from '../tools/approval-audit.js';
import type { CheckpointCoordinator } from '../checkpoints/coordinator.js';
import { TRACKED_WRITE_TOOLS } from '../checkpoints/coordinator.js';
import { isEditTool } from '../tools/edit-tools.js';
import type { TaskEvent } from '../task/events.js';
import { ToolRegistry } from '../tools/registry.js';
import { AgentError, ErrorCodes, toAgentError } from '../errors/index.js';
import { ContextManager, type TokenUsageCalibrator } from '../context/index.js';
import { resolveOutputReserve } from '../task/agent-defaults.js';
import type {
  SubagentInvocation,
  SubagentRegistry,
  SubagentResult,
  SubagentRunStats,
  CacheSafeParams,
} from './types.js';
import { createBuiltinSubagentRegistry } from './definitions.js';
import { buildAgentPrompt } from './prompt.js';
import { runBackgroundAgent } from './background-agent.js';
import { getLogger } from '../../infra/logger.js';
import { applyNicknameToSubagentPrompt } from '../../infra/nickname.js';
import { FORK_BOILERPLATE_TAG, buildForkSystemPrompt, isInsideFork } from './fork-agent.js';
import { canSpawn, normalizeIsolation, type IsolationConfig } from './delegation-config.js';
import { resolveToolsets, applyBlockedTools, isDelegateBlockedFor, type DelegateContext } from './toolset-resolver.js';
// v1.6 · 成员受限写：每次编辑类调用都校验作用域
import { MEMBER_EXCLUSIVE_DENY } from '../collab/member-agent.js';
import {
  checkReadDeny,
  checkWriteScope,
  extractWriteTargets,
  isWriteTool,
  toWorkspaceRelPath,
  WriteLockTable,
} from '../collab/scope-guard.js';
import { isWriterSubagentType } from './types.js';
import { parseBrowserVerifyFor } from '../browser/verify-parse.js';
import type { Message } from '../../providers/types.js';
import { effectiveContextWindow, type RequestLimits } from '../../providers/request-budget.js';

const log = getLogger('subagent.runner');

const DEFAULT_TIMEOUT_MS = 120_000;

/** SSE 断裂重试最大次数 */
const MAX_STREAM_BROKEN_RETRIES = 3;
/** SSE 断裂重试退避基数（ms） */
const STREAM_BROKEN_BACKOFF_MS = 2_000;

export interface SubagentRunnerDeps {
  /** 主进程 Provider（子代理共用同一个，避免重建） */
  provider: IProvider;
  /** 主进程 ToolRegistry；会按白名单过滤后暴露给子代理 */
  toolRegistry: ToolRegistry;
  /** 工作区根（传入工具执行上下文） */
  workspaceRoot?: string;
  /**
   * W14.4 · 子代理定义 Registry（内置 + 自定义）。未提供则回退到仅内置。
   */
  registry?: SubagentRegistry;
  /**
   * v1.6.0 · 可选：模型上下文窗口大小（用于 ContextManager 压缩）。
   * 默认 128000。从 provider 取不到时用此默认值。
   */
  contextWindow?: number;
  /** v3.6.0 · 继承主 agent 的请求体字节预算 */
  requestLimits?: RequestLimits;
  /** v3.6.2 · 继承主 agent 的压缩阈值策略。 */
  compactionPolicy?: {
    softThreshold: number;
    hardThreshold: number;
    protectedTurns: number;
  };
  /** v3.6.2 · provider usage 校准器（与主 agent 共享）。 */
  tokenCalibrator?: TokenUsageCalibrator;
  /** §8.15.1 · 编辑上下文：codebase 语义索引（与主干共享，懒加载） */
  codebaseIndex?: {
    search(query: string, topK?: number): Promise<{ filePath: string; text: string; startLine: number }[]>;
  };
  /** §8.15.1 · 编辑上下文：图索引 / LSP 符号源 */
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
  /** Vision SubAgent 专用：视觉模型 provider，若未提供则降级返回错误 */
  visionProvider?: IProvider;
  /** Phase 5 · 是否使用新的 Cline 级 287 行 Prompt 模板。默认 false（走旧 prompt） */
  useNewPrompt?: boolean;
  /** Phase 5 · 模型覆盖：仅覆盖 model name，复用 base URL 和 API Key */
  modelOverride?: string;
  /**
   * Phase 5 Phase D · 安全隔离配置。
   * 用于控制 maxDepth / autoApprove / timeoutSeconds / maxChildren。
   */
  isolation?: IsolationConfig;
  /**
   * Phase 5 Phase D · 当前嵌套深度。
   * 从 0 开始，每 spawn 一次 +1。
   */
  spawnDepth?: number;
  /**
   * 用户自定义助手昵称：用于把子代理 prompt 中的 "of DevSeeker" 身份引用
   * 替换为 "of {nickname}"（人格一致性）。未传时读全局昵称单例。
   */
  nickname?: string;

  // ─── M3-H · 可写子代理（Implement）的安全接线 ───

  /**
   * 主会话同一个审批门。**仅注入给可写类型**（Implement）：写动作在用户
   * 点确认前不落地；只读子代理仍自动执行，不会因为多弹审批而退化。
   */
  approvalGate?: ToolApprovalGate;
  /** 主会话同一个审批审计 sink（与审批门成对注入） */
  auditSink?: ApprovalAuditSink;
  /**
   * 主会话同一个 CheckpointCoordinator。子代理不建自己的会话：写前快照落在
   * `checkpointSessionId` 上，用户可在 Checkpoints 面板逐 step 回滚。
   */
  checkpointCoordinator?: CheckpointCoordinator;
  /** 子代理写动作归属的会话 id（主会话 id） */
  checkpointSessionId?: string;
  /** 写前快照需要的消息基线（取主会话历史快照；缺省为空数组） */
  checkpointMessages?: () => readonly Message[];
  /**
   * `devSeeker.subagent.writeEnabled`（默认 true）。
   * false → 即使 subagent_type=Implement 也退化为只读（一键回退开关）。
   */
  writeEnabled?: boolean;
  /**
   * v2.7.2 · 审批策略（与主 loop 同一份 approval-policy.yaml）。
   *
   * 成员拥有全量终端（与专家模式同源），risky 命令必须按项目策略走确认；
   * 不传时 ToolRunner 用默认表（destructive → confirm），safe 命令也会被拦下。
   */
  getApprovalPolicy?: () => {
    overrides: import('../tools/approval-policy-loader.js').ToolOverride[];
    policyTable?: Partial<import('../tools/approval-policy.js').ApprovalPolicyTable>;
  };
  /**
   * 协作上下文（P3 新增，**可选**）。
   *
   * 缺省 = 协作未启用：`isDelegateBlockedFor` 只走旧逻辑（契约 C2，与 v1.4.2 一致）。
   * P4 会话创建时注入：Leader → `{ mode:'team', role:'main', depth:0 }`，
   * 子代理 → `role:'worker'`，`depth` 为实际层级。
   */
  delegateContext?: DelegateContext;
  /**
   * v2.6 · 同文件写锁表（团队成员共享）。
   *
   * Q-8=A 是串行调度，锁目前只在「同一轮多个成员写同一文件」时真正起作用；
   * 接入后由 `toolGuard` 加锁、`onToolSettled` 释放，避免锁表残留。
   */
  writeLocks?: WriteLockTable;
  /**
   * v2.8.3 · 团队成员 = 专家模式成员：用与主智能体同一套 L0/L1/L2 层
   * 重新组装 System Prompt，再拼接 AGENT.md 的成员身份段。
   *
   * 仅在 `opts.teamMember === true` 时调用；失败自动回退到 `def.systemPrompt`。
   * 由 Panel 注入（需要 rules / skills / memory / tool contracts 的运行时快照）。
   */
  buildTeamMemberPrompt?: (args: {
    /** AGENT.md 成员身份段（团队/职责/写作域/沟通/回报格式） */
    systemPrompt: string;
    agentType: string;
    /** 本次派发的写作域（空 = 只读），用于生成准确的工具契约 */
    writeScope?: readonly string[];
  }) => Promise<string> | string;
}

export interface RunSubagentOptions {
  invocation: SubagentInvocation;
  /** 父任务 signal（可选）。abort 时会传递给子代理 loop */
  signal?: AbortSignal;
  /** 可选：子代理事件转发（UI 若想实时看子代理状态）。默认不发。 */
  onEvent?: (ev: TaskEvent) => void;

  // ─── Phase 5 Phase D：Fork / CacheSafe ───

  /**
   * 上下文继承模式。
   * - 'fresh'（默认）：独立上下文，零继承
   * - 'fork'：继承父的 forkContextMessages + cacheSafeParams，共享 prompt cache
   * - 'inherit'：V1 不做（⏳ 推迟）
   */
  mode?: 'fork' | 'fresh';

  /**
   * v2.1.3 · 本次子代理的稳定 agentId（由 `Agent` 工具生成）。
   *
   * 透传给子代理 loop → `ToolContext.agentId`，并作为邮箱消费的身份。
   * 未传时不注入（行为与旧版一致）。
   */
  agentId?: string;

  /**
   * v1.6 · 本次允许写入的作用域（文件/目录/glob）。
   *
   * 由团队成员的 `scope` 派生；非空时子代理可取回编辑工具，
   * 但每次写调用都要过 `checkWriteScope`。空/缺省 → 只读。
   */
  writeScope?: readonly string[];

  /**
   * v2.6 · 本次子代理是否为团队成员（启用读面 deny-list 与同文件写锁）。
   *
   * 与 `writeScope` 正交：只读成员（scope 为空）同样不该读 `.env` / `.git`。
   */
  teamMember?: boolean;

  /**
   * Phase 5 Phase D · Fork 上下文快照。
   * 当 mode='fork' 时必传。包含父进程的完整消息历史快照。
   * 子代理将以此作为对话前缀，保证 API 请求前缀 byte 一致。
   */
  forkContextMessages?: readonly Message[];

  /**
   * Phase 5 Phase D · CacheSafeParams。
   * 当 mode='fork' 时必传。五维参数必须与父进程 API 请求一致。
   */
  cacheSafeParams?: CacheSafeParams;

  /**
   * Phase 5 Phase D · 是否后台执行。
   * true 时立即返回 agent_id，不阻塞主流程。
   */
  background?: boolean;

  /**
   * Phase 5 Phase D · 子代理当前深度（递归 spawn 用）。
   * 不传则使用 deps.spawnDepth ?? 0。
   */
  currentDepth?: number;
}

/** 启动子代理 TaskLoop 并返回 summary + stats。 */
export async function runSubagent(
  deps: SubagentRunnerDeps,
  opts: RunSubagentOptions,
): Promise<SubagentResult> {
  const inv = opts.invocation;
  validateInvocation(inv);

  // ── 递归深度保护 ──
  const effectiveDepth = opts.currentDepth ?? deps.spawnDepth ?? 0;
  const isolation = deps.isolation ? normalizeIsolation(deps.isolation) : undefined;
  if (isolation && !canSpawn(effectiveDepth, isolation.maxDepth)) {
    throw new AgentError({
      code: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      message: `嵌套深度已达上限（maxDepth=${isolation.maxDepth}，当前 depth=${effectiveDepth}），无法继续派生子代理`,
    });
  }

  const registry = deps.registry ?? createBuiltinSubagentRegistry();
  const def = registry.resolve(inv.subagent_type);
  if (!def) {
    const avail = registry
      .list()
      .map((d) => d.type)
      .join(' / ');
    throw new AgentError({
      code: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      message: `subagent_type 未注册：${String(inv.subagent_type)}，可用：${avail}`,
    });
  }

  // Vision SubAgent 使用专用的 visionProvider
  if (inv.subagent_type === 'Vision') {
    if (!deps.visionProvider) {
      throw new AgentError({
        code: ErrorCodes.SUBAGENT_FAILED,
        message: 'Vision SubAgent 需要配置视觉模型（VLLM）Provider',
      });
    }
  }

  // ── 后台模式 ──
  if (opts.background) {
    return runSubagentBackground(deps, opts, def.type, inv.prompt);
  }

  // ── 构建 toolFilter ──
  // 硬不变量（所有路径统一）：无论 def 白名单来自内置 def / 自定义 agent / preset /
  // toolsets，`isDelegateBlockedFor(type, name)` 一律先过一遍 —— 除 Implement 外，
  // 子代理只做只读调研与验证，拿不到写工具（EDIT_TOOL_NAMES）、派生工具与主会话状态工具。
  // 白名单含 `'*'` 时表示“除 blocked 外的全量工具”（toolsets:['all'] / preset:'general'）。
  //
  // M3-H：可写能力 = 类型在 WRITER_SUBAGENT_TYPES 且 `subagent.writeEnabled !== false`。
  // v1.6：团队成员（自定义 agent）带 `writeScope` 时也可写，但只限作用域内。
  // 两个条件任一不满足 → 写工具仍被拦（自定义 agent / toolsets:['writer'] 误用 也不会生效）。
  const scopeWrite = (opts.writeScope?.length ?? 0) > 0;
  const writeCapable = (isWriterSubagentType(def.type) || scopeWrite) && deps.writeEnabled !== false;
  // v2.7.2 · 成员的终端写权限与「审批门/审计」必须同一个判据：
  // 之前门按 writeCapable、bash 按 teamMember，导致「无 scope 的成员」与
  // `subagent.writeEnabled=false` 两种配置下终端写入完全无门无审计。
  const mayBashWrite = opts.teamMember === true && deps.writeEnabled !== false;
  const writableLike = writeCapable || mayBashWrite;
  // v1.6 · 把本次作用域并进 ctx：否则 `isDelegateBlockedFor` 会在工具层
  // 把编辑类当“非 Writer 类型”拦掉，toolGuard 永远执行不到。
  const delegateCtx = scopeWrite && deps.delegateContext
    ? { ...deps.delegateContext, writeScope: opts.writeScope }
    : deps.delegateContext;
  const allowsWildcard = def.allowedTools.has('*');
  const toolFilter: TaskLoopToolFilter = (tool) => {
    // v2.7.2 · 成员专属收窄（不进全局黑名单，避免误伤 planner preset / toolsets:['plan']）：
    // - create_plan/update_plan：计划文件归 Leader，且它们不经 scope 守卫；
    // - create_skill：会写 `.devseeker/skills/**`（成员读 deny-list 内、且作用域外）；
    // - memory：可增删持久记忆（后续进 system prompt），属会话级资产；
    // - report_progress：团队进度条只能由 Leader 上报。
    if (opts.teamMember && MEMBER_EXCLUSIVE_DENY.includes(tool.name.toLowerCase())) return false;
    if (isDelegateBlockedFor(def.type, tool.name, delegateCtx)) return false;
    if (!writeCapable && isEditTool(tool.name)) return false;
    return allowsWildcard || def.allowedTools.has(tool.name);
  };
  if (isWriterSubagentType(def.type) && !writeCapable) {
    log.info(
      { subagentType: def.type },
      'subagent is a writer type but subagent.writeEnabled=false → running read-only',
    );
  }

  // ── Fork 上下文构建 ──
  const isFork = opts.mode === 'fork';
  const forkMessages = isFork ? opts.forkContextMessages : undefined;

  // Fork 时检测递归 fork
  if (isFork && forkMessages && forkMessages.length > 0) {
    const systemMsg = forkMessages.find((m) => m.role === 'system');
    if (systemMsg && typeof systemMsg.content === 'string' && isInsideFork(systemMsg.content)) {
      throw new AgentError({
        code: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
        message: '嵌套 fork 检测到：子代理 system prompt 包含 FORK_BOILERPLATE_TAG，禁止嵌套 fork。请使用 fresh 模式',
      });
    }
  }

  // 超时优先级：调用方显式 timeout > 角色期望上限（def.timeoutMs）> 全局默认。
  // 修复：旧实现忽略角色差异，Verify/Debug 跑长测试会被 120s 默认值中途杀死，
  // 而 prompt 却告诉它们 bash 上限 300s（自相矛盾）。
  const timeoutMs = inv.timeout && inv.timeout > 0
    ? inv.timeout
    : (def.timeoutMs && def.timeoutMs > 0 ? def.timeoutMs : DEFAULT_TIMEOUT_MS);

  // ContextManager
  // 注意：缺省**不能**用 128k 冒充 —— TaskLoop 的 90% 安全帽用的是 provider.contextWindow，
  // 两边窗口不一致时会出现「按 128k 压缩、却被 32k 安全帽拦下」的矛盾（现场报错正是这种形态）。
  // 未显式给 contextWindow 时，一律回退到**实际 provider** 的窗口。
  const providerWindow = deps.provider.contextWindow || 128_000;
  const ctxWindow = inv.subagent_type === 'Vision'
    ? (deps.visionProvider?.contextWindow || deps.contextWindow || 128_000)
    : (deps.contextWindow ?? providerWindow);
  const tokenCalibrator = deps.tokenCalibrator;
  const effectiveWindow = effectiveContextWindow(ctxWindow, deps.requestLimits?.maxRequestBytes);
  const contextManager = new ContextManager({
    // 与主 loop 同口径：有效窗口 = min(模型窗口, 请求体预算/4)
    contextWindow: effectiveWindow,
    // 输出预留也按有效窗口夹取，避免小窗口下 inputBudget 被压到 1 token。
    outputReserve: resolveOutputReserve(4096, effectiveWindow),
    protectedTurns: 2,
    ...(deps.compactionPolicy ?? {}),
    ...(tokenCalibrator ? { tokenScale: () => tokenCalibrator.ratio() } : {}),
  });

  // workspace 上下文注入
  const envBlock = buildEnvironmentBlock(deps.workspaceRoot);
  const userPrompt = envBlock
    ? `${inv.prompt}\n\n${envBlock}`
    : inv.prompt;

  // SSE 断裂重试 + summary 取法优化
  let lastError: AgentError | null = null;

  /**
   * M3-H · 可写子代理的写前快照（与主会话同一条 checkpoint 会话）。
   * 失败完全吐掉：checkpoint 不可用不能阻塞代码修改。
   */
  const snapshotSubagentWrite = (toolName: string, toolArgs: unknown): void => {
    const coordinator = deps.checkpointCoordinator;
    if (!coordinator || !TRACKED_WRITE_TOOLS.has(toolName)) return;
    // turn 级聚合（同步、内部 fire-and-forget 读文件）
    coordinator.onToolExec(toolName, toolArgs);
    const sessionId = deps.checkpointSessionId;
    if (!sessionId) return;
    // step 粒度：逐 step 可 revert
    const messages = [...(deps.checkpointMessages?.() ?? [])].filter((m) => m.role !== 'system');
    void coordinator
      .createStepCheckpoint({ sessionId, messages, toolName, toolArgs })
      .catch((e: unknown) => {
        log.warn({ err: String(e), tool: toolName }, 'subagent step checkpoint failed (ignored)');
      });
  };

  // M5-U6 · 子代理跑过的命令（≤8 条，去重后取尾部）：回传给母代理，避免重复验证/重复排查
  const commandsRun: string[] = [];

  for (let attempt = 0; attempt <= MAX_STREAM_BROKEN_RETRIES; attempt++) {
    let lastAssistantText = '';
    // 保留最后一个非空轮次的文本：若模型最后一轮只发工具调用/只出推理，
    // 仍能回退到上一轮的正文作为 summary，避免“结束但未返回任何文本”硬失败。
    let lastNonEmptyText = '';
    let toolCallCount = 0;
    let endReason: TaskEvent | null = null;

    const collect = (ev: TaskEvent): void => {
      if (ev.type === 'turn_start') {
        if (lastAssistantText.trim().length > 0) lastNonEmptyText = lastAssistantText;
        lastAssistantText = '';
      } else if (ev.type === 'text_delta') {
        lastAssistantText += ev.text;
      } else if (ev.type === 'stream_restart') {
        // M6-6 · N-01：同轮重试 → 本轮已收集的正文作废，summary 不能把两段拼起来
        lastAssistantText = '';
      } else if (ev.type === 'tool_exec_end') {
        toolCallCount++;
      } else if (ev.type === 'task_end') {
        endReason = ev;
      } else if (ev.type === 'tool_exec_start' && writeCapable) {
        // M3-H · 子代理写动作落到主会话同一 checkpoint 会话：
        // turn 级聚合（onToolExec，同步、fire-and-forget 读快照）
        // + step 粒度（createStepCheckpoint，供逐 step revert）。
        snapshotSubagentWrite(ev.name, ev.args);
      }
      if (ev.type === 'tool_exec_start' && ev.name === 'bash') {
        const rawArgs = ev.args as Record<string, unknown> | undefined;
        const cmd = typeof rawArgs?.['command'] === 'string' ? (rawArgs['command'] as string) : '';
        if (cmd && !commandsRun.includes(cmd)) commandsRun.push(cmd.slice(0, 200));
      }
      opts.onEvent?.(ev);
    };

    // 模型隔离：Vision 子代理走视觉 provider，其余走主 provider。
    // modelOverride 不在此处选 provider（旧代码误用三元短路了 Vision 分支），
    // 而是透传给 TaskLoop（见下）——它复用同一 provider 的 baseURL/apiKey，仅覆盖 model name。
    const effectiveProvider =
      inv.subagent_type === 'Vision' && deps.visionProvider
        ? deps.visionProvider
        : deps.provider;

    // System prompt：
    // 1) useNewPrompt 显式开启且为内置 → 用新版 Agent 模板；
    // 2) def.systemPrompt 非空 → 用它（内置 6 种只读 prompt / preset prompt / 自定义 agent）；
    // 3) 兜底：动态 def（toolsets/preset:'general'|'verifier'）的 systemPrompt 为空串时，
    //    回退到 buildAgentPrompt，避免子代理零角色定义（旧 BUG：空 prompt → 不知要输出总结 → 空 summary 报错）。
    let effectiveSystemPrompt: string;
    if (deps.useNewPrompt && def.isBuiltin) {
      effectiveSystemPrompt = buildAgentPrompt({ goal: inv.prompt });
    } else if (def.systemPrompt && def.systemPrompt.trim().length > 0) {
      effectiveSystemPrompt = def.systemPrompt;
    } else {
      effectiveSystemPrompt = buildAgentPrompt({
        goal: inv.prompt,
        depth: effectiveDepth,
        ...(isolation ? { maxDepth: isolation.maxDepth } : {}),
      });
    }
    // v2.8.3 · 团队成员不是只读子代理，而是专家模式成员：
    // 用主智能体同一套 L0/L1（含工具契约 + skills）/L2（rules + memory）重组，
    // 再拼接 AGENT.md 的成员身份段。失败回退原 prompt，不阻断派发。
    if (opts.teamMember && deps.buildTeamMemberPrompt) {
      try {
        effectiveSystemPrompt = await deps.buildTeamMemberPrompt({
          systemPrompt: effectiveSystemPrompt,
          agentType: def.type,
          ...(opts.writeScope?.length ? { writeScope: opts.writeScope } : {}),
        });
      } catch (e) {
        log.warn(
          { err: String(e), subagentType: def.type },
          'buildTeamMemberPrompt failed; fallback to AGENT.md prompt',
        );
      }
    }
    // 昵称人格化：主助手有自定义昵称时，子代理身份句从 "of DevSeeker" 跟随
    effectiveSystemPrompt = applyNicknameToSubagentPrompt(effectiveSystemPrompt, deps.nickname);
    if (isFork) {
      effectiveSystemPrompt = buildForkSystemPrompt(effectiveSystemPrompt, effectiveDepth, isolation?.maxDepth ?? 3);
    }

    const loop = new TaskLoop({
      provider: effectiveProvider,
      toolRegistry: deps.toolRegistry,
      systemPrompt: effectiveSystemPrompt,
      ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
      ...(deps.modelOverride ? { modelOverride: deps.modelOverride } : {}),
      // v2.1.3 · 身份透传（ToolContext.agentId）。
      // 注意：**不给子代理装 SP-1 安全点** —— 发给子代理的消息是
      // `send_message` 里 `await resume()` 同步投递的，再让它消费邮箱会把
      // 已经处理过的消息在下次运行时重注入一遍。邮箱消费只属于主 loop。
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
      maxTurns: def.maxTurns,
      onEvent: collect,
      toolFilter,
      // M3-H · 写类子代理必须走主会话同一审批门 + 审计 sink（否则就是静默写入）。
      // 只读子代理不注入：它们保持自动执行，行为与旧版完全一致。
      // v2.7.2 · 成员与专家模式同源：bash 可写、审批策略同 Leader。
      // 之前对成员关掉审批门 → 全量终端下等于无人把关（rm/git push 都能跑）；
      // 打开但**不传策略**又会让 safe 命令也弹确认（默认表 destructive→confirm）。
      // 正确做法是两者一起给：审批门 + 项目 policy（safe=auto / risky=confirm）。
      ...(writableLike && deps.approvalGate ? { approvalGate: deps.approvalGate } : {}),
      ...(writableLike && deps.getApprovalPolicy
        ? (() => {
          const pol = deps.getApprovalPolicy();
          return {
            ...(pol.overrides.length > 0 ? { approvalOverrides: pol.overrides } : {}),
            ...(pol.policyTable && Object.keys(pol.policyTable).length > 0
              ? { approvalPolicyTable: pol.policyTable }
              : {}),
          };
        })()
        : {}),
      ...(writableLike && deps.auditSink ? { auditSink: deps.auditSink } : {}),
      // v1.6 · 成员受限写：参数级作用域校验（越界直接拒绝，不进审批门）
      // v2.6 · 团队成员额外挂两件事：读面 deny-list（读 .env/.git 等直接拒）
      //        与同文件写锁（`onToolSettled` 成对释放，避免锁表残留）。
      ...(scopeWrite || opts.teamMember
        ? {
          toolGuard: ({ name, args }: { name: string; args: Record<string, unknown> }) => {
            if (opts.teamMember) {
              const readDenied = checkReadDeny({
                name,
                args,
                ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
              });
              if (readDenied) return readDenied;
            }
            const scopeDenied = checkWriteScope({
              name,
              args,
              scope: opts.writeScope,
              ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
            });
            if (scopeDenied) return scopeDenied;
            // 锁只在真正要写时申请；同 owner 可重入（同一成员连续写同一文件不互斥）
            if (opts.teamMember && deps.writeLocks && isWriteTool(name)) {
              const owner = opts.agentId ?? 'member';
              for (const target of extractWriteTargets(name, args)) {
                const rel = toWorkspaceRelPath(target, deps.workspaceRoot);
                const got = deps.writeLocks.acquire(rel, owner);
                if (!got.ok) {
                  return `文件正被 ${got.owner ?? '其他成员'} 写入（同一文件同一时刻只允许一个成员写），请稍后重试或改让主智能体处理`;
                }
              }
            }
            return null;
          },
          ...(opts.teamMember && deps.writeLocks
            ? {
              onToolSettled: ({ name, args }: { name: string; args: Record<string, unknown>; ok: boolean }) => {
                if (!isWriteTool(name)) return;
                // 只释放**本次调用实际加过的**路径：并行组里同一成员可能同时在写两个文件，
                // 用 releaseOwner 会把另一个仍在执行中的写锁一起放掉。
                const owner = opts.agentId ?? 'member';
                for (const target of extractWriteTargets(name, args)) {
                  deps.writeLocks!.release(toWorkspaceRelPath(target, deps.workspaceRoot), owner);
                }
              },
            }
            : {}),
        }
        : {}),
      // 子代理能力策略：工具层硬约束"不越出角色范围"。只读类型的写动作在 toolFilter 与
      // 工具层被拦掉（自动执行、不弹审批）；Implement 的编辑工具已放行，落地前必经 approvalGate，
      // bash 仍保持只读（allowBashWrite=false），写代码只能走编辑工具。
      delegate: {
        role: def.type,
        // v2.7.2 · 团队成员与专家模式同源：终端可写（写路径不受 scope 约束，
        // 由 Leader 验收）；其他子代理仍只读。`writeEnabled=false` 时一并退回只读。
        allowBashWrite: mayBashWrite,
        ...(def.readPathPrefixes && def.readPathPrefixes.length > 0
          ? { readPathPrefixes: def.readPathPrefixes }
          : {}),
        ...(def.urlHostWhitelist && def.urlHostWhitelist.length > 0
          ? { urlHostWhitelist: def.urlHostWhitelist }
          : {}),
      },
      contextManager,
      ...(deps.codebaseIndex ? { codebaseIndex: deps.codebaseIndex } : {}),
      ...(deps.editContext ? { editContext: deps.editContext } : {}),
      ...(deps.requestLimits ? { requestLimits: deps.requestLimits } : {}),
      ...(tokenCalibrator ? { tokenCalibrator } : {}),
    });

    const timer = setTimeout(() => loop.abort(), timeoutMs);
    const parentAbort = (): void => loop.abort();
    if (opts.signal) {
      if (opts.signal.aborted) {
        loop.abort();
      } else {
        opts.signal.addEventListener('abort', parentAbort, { once: true });
      }
    }

    try {
      // Fork 模式：先用 forkMessages 初始化历史（若 TaskLoop 支持）
      await loop.send(userPrompt, inv.images);
      lastError = null;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', parentAbort);

      // ── 成功：提取结果 ──
      const end = endReason as TaskEvent | null;
      if (!end || end.type !== 'task_end') {
        throw new AgentError({
          code: ErrorCodes.SUBAGENT_FAILED,
          message: `子代理 ${def.type} 未正常结束`,
        });
      }
      if (end.reason === 'aborted') {
        throw new AgentError({
          code: ErrorCodes.SUBAGENT_INTERRUPTED_BY_RESTART,
          message: `子代理 ${def.type} 被中断（超时或父任务取消）`,
        });
      }
      if (end.reason === 'error') {
        // 上下文超限（安全帽 / Provider 400）：回传已收集的部分成果，不整轮丢弃。
        if (end.errorCode === ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW) {
          return buildOverflowResult(
            def.type,
            lastAssistantText.trim() || lastNonEmptyText.trim(),
            toolCallCount,
            loop.getEditedFiles(),
            commandsRun,
          );
        }
        throw new AgentError({
          code: ErrorCodes.SUBAGENT_FAILED,
          message: `子代理 ${def.type} 失败：${end.errorMessage ?? end.reason}`,
        });
      }
      if (end.reason === 'max_turns') {
        // 轮次用尽 → 降级回传已收集的部分成果（与下方 completed-无文本的降级同型）。
        // 旧行为直接抛 SUBAGENT_FAILED：30-60 次工具调用收集的调研材料被整体丢弃，
        // 母代理只能拿到一句"失败"（验收反馈：多子系统调研 1 成 1 败，失败者成果全废）。
        const partial = lastAssistantText.trim() || lastNonEmptyText.trim();
        const stats: SubagentRunStats = { toolCalls: toolCallCount };
        const editedFiles = loop.getEditedFiles();
        const summary = partial.length > 0
          ? `⚠️ 子代理 ${def.type} 达到轮次上限（${def.maxTurns} 轮，已执行 ${toolCallCount} 次工具调用），任务未全部完成，以下为已收集的部分成果：\n\n${partial}`
          : `⚠️ 子代理 ${def.type} 达到轮次上限（${def.maxTurns} 轮，已执行 ${toolCallCount} 次工具调用）且未输出文本总结。如需继续：请把任务拆分为更小的子任务后重新派发，并在 prompt 里明确要求先输出总结再继续探索。`;
        return {
          summary,
          stats,
          partial: true,
          ...(editedFiles.length > 0 ? { editedFiles } : {}),
          ...(commandsRun.length > 0 ? { commandsRun: commandsRun.slice(-8) } : {}),
          ...attachBrowserVerify(def.type, summary),
        };
      }

      const summary = (lastAssistantText.trim() || lastNonEmptyText.trim());
      if (summary.length === 0) {
        // 降级：子代理正常结束（completed）但未输出正文。
        // 旧版在此硬抛 SUBAGENT_FAILED——但工作可能已做完（已执行 N 次工具），
        // 仅因没“说话”就全盘作废代价过大。改为返回带工具轨迹的降级总结。
        const degraded = toolCallCount > 0
          ? `（子代理 ${def.type} 已执行 ${toolCallCount} 次工具调用但未输出文本总结。请基于上述工具执行结果继续，必要时重新派发并在 prompt 里明确要求输出总结。）`
          : `（子代理 ${def.type} 未执行任何工具也未输出文本。）`;
        const stats: SubagentRunStats = { toolCalls: toolCallCount };
        const editedFiles = loop.getEditedFiles();
        return {
          summary: degraded,
          stats,
          ...(editedFiles.length > 0 ? { editedFiles } : {}),
          ...(commandsRun.length > 0 ? { commandsRun: commandsRun.slice(-8) } : {}),
          ...attachBrowserVerify(def.type, degraded),
        };
      }

      const stats: SubagentRunStats = { toolCalls: toolCallCount };
      // CVW · 子代理编辑清单回传主 loop（绝不让子代理成为验证门的盲区）
      const editedFiles = loop.getEditedFiles();
      return {
        summary,
        stats,
        ...(editedFiles.length > 0 ? { editedFiles } : {}),
        ...(commandsRun.length > 0 ? { commandsRun: commandsRun.slice(-8) } : {}),
        ...attachBrowserVerify(def.type, summary),
      };
    } catch (e) {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', parentAbort);

      const err = toAgentError(e, ErrorCodes.SUBAGENT_FAILED);
      // M5-B2 · 失败也必须回传已落盘的改动：旧实现在此直接抛错，
      // 主 loop 只知道“子代理失败”，不知道它已经改了文件 → 验证门盲区。
      const salvage = loop.getEditedFiles();
      const failure = err as AgentError & { editedFiles?: readonly string[]; commandsRun?: readonly string[] };
      if (salvage.length > 0) failure.editedFiles = salvage;
      if (commandsRun.length > 0) failure.commandsRun = commandsRun.slice(-8);
      lastError = err;

      // 上下文超限：**不再整轮丢弃**。子代理已经跑过的 N 次工具调用正是调研成果，
      // 旧行为抛 SUBAGENT_FAILED → 母代理只拿到一句“失败”，几十次检索全废。
      // 改为降级回传部分成果（partial=true），母代理据此继续或拆分重派。
      if (err.code === ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW) {
        return buildOverflowResult(
          def.type,
          lastAssistantText.trim() || lastNonEmptyText.trim(),
          toolCallCount,
          salvage,
          commandsRun,
        );
      }

      // 只有瞬态错误才重试
      const isRecoverable =
        err.code === ErrorCodes.PROVIDER_STREAM_BROKEN ||
        err.code === ErrorCodes.PROVIDER_BAD_REQUEST;
      if (!isRecoverable || attempt >= MAX_STREAM_BROKEN_RETRIES) {
        throw err;
      }

      const delay = STREAM_BROKEN_BACKOFF_MS * Math.pow(2, attempt);
      log.info(
        { subagentType: def.type, attempt: attempt + 1, maxRetries: MAX_STREAM_BROKEN_RETRIES, delayMs: delay, errCode: err.code },
        'SSE broken in subagent, retrying with exponential backoff',
      );

      opts.onEvent?.({
        type: 'text_delta',
        taskId: '',
        text: `\n\n⚠️ [子代理流中断重试 ${attempt + 1}/${MAX_STREAM_BROKEN_RETRIES}]\n`,
      });

      await new Promise((r) => setTimeout(r, delay));
    }
  }

  throw lastError ?? new AgentError({
    code: ErrorCodes.SUBAGENT_FAILED,
    message: `子代理执行失败（未知原因）`,
  });
}

/**
 * 后台模式：包装 runSubagent 到 BackgroundAgent。
 * 立即返回 agent_id，不阻塞主流程。
 */
async function runSubagentBackground(
  deps: SubagentRunnerDeps,
  opts: RunSubagentOptions,
  agentType: string,
  prompt: string,
): Promise<SubagentResult> {
  const { agentId } = runBackgroundAgent(
    async (bgAgentId): Promise<{ summary: string; toolCalls: number; partial?: boolean }> => {
      // 去掉 background 标记，递归调用自身（同步执行）
      const syncOpts: RunSubagentOptions = {
        ...opts,
        background: false,
        // v1.6 · 后台子代理也要有身份：否则 send_message 的 from 会回落成 leader，
        // 成员→Leader 的消息会变成 dm--leader--leader 自聊。
        agentId: bgAgentId,
      };
      const result = await runSubagent(deps, syncOpts);
      return {
        summary: result.summary,
        toolCalls: result.stats?.toolCalls ?? 0,
        // partial 透传：max_turns 降级回传的部分成果在后台路径同样要标记
        ...(result.partial ? { partial: true } : {}),
      };
    },
    (ev) => opts.onEvent?.(ev),
    agentType,
    prompt,
  );

  return {
    summary: `[BackgroundAgent: ${agentId}] 子代理已在后台启动（type=${agentType}）。`,
    stats: { toolCalls: 0 },
  };
}

/**
 * 上下文超限 → **降级回传部分成果**（partial=true）。
 *
 * 旧行为：抛 SUBAGENT_FAILED，主代理只拿到一句“失败”，子代理已执行的几十次
 * 检索/工具调用全部丢失。这里把已收集的正文 + 跑过的命令 + 已改文件交回去，
 * 主代理可据此继续，或拆分任务重派。
 */
function buildOverflowResult(
  agentType: string,
  partialText: string,
  toolCalls: number,
  editedFiles: readonly string[],
  commands: readonly string[],
): SubagentResult {
  const partial = partialText.trim();
  const summary = partial.length > 0
    ? `⚠️ 子代理 ${agentType} 的上下文已超限（已执行 ${toolCalls} 次工具调用），任务未全部完成；以下为已收集的部分成果：\n\n${partial}`
    : `⚠️ 子代理 ${agentType} 的上下文已超限（已执行 ${toolCalls} 次工具调用）且未输出文本总结。请把任务拆分为更小的子任务后重新派发，并在 prompt 里限定单次调研范围（例如只看一个目录/一个模块）。`;
  return {
    summary,
    stats: { toolCalls },
    partial: true,
    ...(editedFiles.length > 0 ? { editedFiles } : {}),
    ...(commands.length > 0 ? { commandsRun: commands.slice(-8) } : {}),
    ...attachBrowserVerify(agentType, summary),
  };
}

/**
 * MM-6 · 把 Browser 子代理总结里的 `<browser_verify>` 块解析成机器可读证据。
 *
 * 角色闸门在 `parseBrowserVerifyFor` 里（非 Browser 角色返回 undefined）：
 * 其他角色的 prompt 没有这个契约，搜到同名标签只会是模型复述模板。
 * 没有块时返回空对象而不是伪造 `unverified`——调用方据此保持「未提供证据」。
 */
function attachBrowserVerify(
  agentType: string,
  summary: string,
): Pick<SubagentResult, 'browserVerify'> | Record<string, never> {
  const parsed = parseBrowserVerifyFor(agentType, summary);
  return parsed ? { browserVerify: parsed } : {};
}

function buildEnvironmentBlock(workspaceRoot?: string): string {
  if (!workspaceRoot) return '';
  const workspaceName = workspaceRoot.split(/[/\\]/).pop() ?? workspaceRoot;
  return [
    '<environment_details>',
    `Workspace: ${workspaceName}`,
    `Root: ${workspaceRoot}`,
    '</environment_details>',
  ].join('\n');
}

function validateInvocation(inv: SubagentInvocation): void {
  if (!inv || typeof inv !== 'object') {
    throw new AgentError({
      code: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      message: 'invocation 必须为对象',
    });
  }
  if (typeof inv.subagent_type !== 'string' || inv.subagent_type.trim().length === 0) {
    throw new AgentError({
      code: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      message: `subagent_type 非法：${String(inv.subagent_type)}，必须是非空字符串`,
    });
  }
  if (typeof inv.description !== 'string' || inv.description.trim().length === 0) {
    throw new AgentError({
      code: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      message: 'description 不能为空',
    });
  }
  if (typeof inv.prompt !== 'string' || inv.prompt.trim().length === 0) {
    throw new AgentError({
      code: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      message: 'prompt 不能为空',
    });
  }
  if (inv.timeout !== undefined) {
    if (typeof inv.timeout !== 'number' || !Number.isFinite(inv.timeout) || inv.timeout < 0) {
      throw new AgentError({
        code: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
        message: 'timeout 必须为非负数（ms）',
      });
    }
  }
}

/** 导出子类型的 def，便于测试/UI 引用 */
export { getSubagentDefinition } from './definitions.js';
export * from './types.js';
