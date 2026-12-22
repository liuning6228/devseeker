/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Agent 运行指标埋点（M1-E）
 *
 * 目的：把「轮次/请求、工具失败率、TTFT、token 成本、压缩比」变成可回归的数字，
 * 否则优化只能靠感觉。每次 `TaskLoop.send()` 结束追加一行 JSON 到
 * `<workspaceRoot>/.devseeker/logs/metrics.jsonl`，供 `devSeeker.showMetrics`
 * 与离线脚本做 A/B 对比。
 *
 * 设计约束：
 * - 只写本地文件、不做网络上报；
 * - 写失败绝不影响主流程（调用方 `void` 掉，内部吞异常）；
 * - 单行 JSON，便于 `jq`/脚本直接消费。
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('core.metrics');

/** 单次 `send()` 的运行指标 */
export interface AgentRunMetrics {
  /** ISO 时间戳 */
  ts: string;
  taskId: string;
  /** 是否正常收尾 */
  ok: boolean;
  /** 终止错误码（ok=false 时有值） */
  errorCode?: string;
  /** 实际消耗的 LLM 轮次 */
  turns: number;
  /** 工具调用总数 */
  toolCalls: number;
  /** 工具失败数（phase=executed 且 ok=false） */
  toolFailures: number;
  /** 超时类失败数 */
  toolTimeouts: number;
  /** 参数非法（JSON 解析失败/缺参）数 */
  toolArgsInvalid: number;
  /** 首个增量 token 的时延（ms，单次任务取首轮） */
  ttftMs?: number;
  /** 累计 prompt tokens */
  promptTokens: number;
  /** 累计 completion tokens */
  completionTokens: number;
  /** 累计缓存命中 tokens */
  cachedTokens: number;
  /** 上下文压缩占输入预算的最高比例（0-1） */
  maxCompressedRatio?: number;
  /** 触发过的最高压缩级别 */
  compressionLevel?: 'none' | 'light' | 'medium' | 'heavy';
  /** 输入历史峰值（消息条数） */
  historyPeak: number;
  /**
   * 请求体字节预算触发的折叠次数。
   *
   * 旧指标只记 token 压缩级别，导致 128KB 下每轮机械折叠历史时
   * `compressionLevel` 仍是 `none`，仪表盘看不出问题。
   */
  byteBudgetFolds?: number;
  /** 因字节预算被丢弃/替换的消息总数 */
  droppedMessages?: number;
  /** 单次折叠丢弃消息数的最大值 */
  maxRemovedMessages?: number;
  /** 因字节预算被丢弃的工具调用组总数 */
  droppedSegments?: number;
  /** 写回历史前的工具结果字节总数（截断后） */
  toolResultBytes?: number;
  /** 单条工具结果最大字节数（截断后） */
  maxToolResultBytes?: number;
  /** 任务活跃耗时（ms；对齐历史字段名，不再包含任务空闲/跨日等待） */
  durationMs: number;
  /** Phase 2 · 任务活跃耗时（send 开始到结束，ms） */
  activeDurationMs?: number;
  /** Phase 2 · 墙钟耗时（loop 创建至今，用于识别长空闲/跨日复用） */
  wallClockMs?: number;
  /** Phase 2 · 语义摘要失败次数 */
  summaryFailures?: number;
  /** Phase 2 · 终端 shell integration 降级到 child_process 的次数 */
  terminalFallbacks?: number;
  /** Phase 2 · wait_agent 因 TOOL.EXEC.TIMEOUT 超时的次数 */
  waitAgentTimeouts?: number;
  /**
   * M5-O1 · 被「重复调用机械防护」拦下的调用次数。
   *
   * 该数值直接反映模型在原地打转的程度：> 0 说明提示词层面的 failure-policy
   * 没兜住，需要回看当轮工具序列。可选是为了兼容旧版本写下的 jsonl。
   */
  repeatBlocked?: number;
  /** M5-O1 · 本轮自动检索提示（codeHints）成功送达的次数 */
  codeHintsHit?: number;
  /**
   * M7-0 · `<edit_context>` 无处挂载而退化为 user 消息的次数。
   *
   * 前缀缓存纪律的"漏风计数"：正常应为 0；持续非零说明有轮次没产生 tool 结果，
   * 需要回看该任务的工具序列，而不是放任缓存纪律静默退化。
   */
  editContextFallback?: number;
  /**
   * M7-1 · 运行中追加指令（steering）生效的条数。
   *
   * 这是"用户中途改主意"的频度计量：长期为 0 说明打断式交互还没被真正替代掉，
   * 需要回看 UI 是否把输入送进了队列。
   */
  steeringApplied?: number;
  /**
   * M7-8 · 本次收尾是否给出了任务形态要求的合格证据。
   * false = 以"未验证"收尾（证据缺失，已被如实标注，不得伪装成"已完成"）。
   */
  evidenceProvided?: boolean;
  /** M7-8 · 缺失的证据类型（逗号分隔，如 "browser-verify"）；evidenceProvided=false 时有值 */
  evidenceMissingKind?: string;
}

/** metrics.jsonl 相对 workspace 的路径 */
export const METRICS_RELATIVE_PATH = join('.devseeker', 'logs', 'metrics.jsonl');

/**
 * 运行期累加器：TaskLoop 在跑的过程中 record*，收尾时 snapshot() 出完整记录。
 */
export class AgentRunMetricsAccumulator {
  private turns = 0;
  private toolCalls = 0;
  private toolFailures = 0;
  private toolTimeouts = 0;
  private toolArgsInvalid = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private cachedTokens = 0;
  private ttftMs: number | undefined;
  private maxCompressedRatio: number | undefined;
  private compressionLevel: 'none' | 'light' | 'medium' | 'heavy' = 'none';
  private historyPeak = 0;
  private byteBudgetFolds = 0;
  private droppedMessages = 0;
  private maxRemovedMessages = 0;
  private droppedSegments = 0;
  private toolResultBytes = 0;
  private maxToolResultBytes = 0;
  private repeatBlocked = 0;
  private codeHintsHit = 0;
  private editContextFallback = 0;
  private steeringApplied = 0;
  private evidenceProvided = true;
  private evidenceMissingKind: string | undefined;
  private readonly createdAt = Date.now();
  private activeStartedAt = this.createdAt;
  private summaryFailures = 0;
  private terminalFallbacks = 0;
  private waitAgentTimeouts = 0;

  /** 每次 send() 开始调用：活跃耗时从任务真正开跑时刻起算 */
  beginRun(now = Date.now()): void {
    this.activeStartedAt = now;
  }

  activeElapsedMs(now = Date.now()): number {
    return Math.max(0, now - this.activeStartedAt);
  }

  wallClockMs(now = Date.now()): number {
    return Math.max(0, now - this.createdAt);
  }

  /** 本任务累计 token（prompt + completion） */
  getTotalTokens(): number {
    return this.promptTokens + this.completionTokens;
  }

  /** 语义摘要失败一次 */
  recordSummaryFailure(times = 1): void {
    if (times > 0) this.summaryFailures += times;
  }

  /** 终端回退 child_process 一次 */
  recordTerminalFallback(times = 1): void {
    if (times > 0) this.terminalFallbacks += times;
  }

  /** wait_agent 超时一次 */
  recordWaitAgentTimeout(times = 1): void {
    if (times > 0) this.waitAgentTimeouts += times;
  }

  /** 一轮 LLM 调用完成 */
  recordTurn(historySize: number): void {
    this.turns++;
    if (historySize > this.historyPeak) this.historyPeak = historySize;
  }

  /** 首个增量 token（仅记首次） */
  recordTtft(ms: number): void {
    if (this.ttftMs === undefined) this.ttftMs = ms;
  }

  /** usage 事件 */
  recordUsage(promptTokens: number, completionTokens: number, cachedTokens = 0): void {
    this.promptTokens += promptTokens || 0;
    this.completionTokens += completionTokens || 0;
    this.cachedTokens += cachedTokens || 0;
  }

  /** 工具执行结果 */
  recordToolOutcome(ok: boolean, errorCode?: string): void {
    this.toolCalls++;
    if (ok) return;
    this.toolFailures++;
    if (errorCode && errorCode.includes('TIMEOUT')) this.toolTimeouts++;
    if (
      errorCode &&
      (errorCode.includes('ARGS_INVALID') || errorCode.includes('ARGS_INVALID_JSON'))
    ) {
      this.toolArgsInvalid++;
    }
  }

  /** 参数非法（parse-error 阶段） */
  recordArgsInvalid(): void {
    this.toolCalls++;
    this.toolFailures++;
    this.toolArgsInvalid++;
  }

  /** 上下文压缩结果（ratio = originalTokens / inputBudget） */
  recordCompression(
    ratio: number,
    level: 'none' | 'light' | 'medium' | 'heavy',
  ): void {
    if (this.maxCompressedRatio === undefined || ratio > this.maxCompressedRatio) {
      this.maxCompressedRatio = ratio;
    }
    const rank = { none: 0, light: 1, medium: 2, heavy: 3 } as const;
    if (rank[level] > rank[this.compressionLevel]) this.compressionLevel = level;
  }

  /** 字节预算折叠一次（removed = 本次请求视图少掉的消息数） */
  recordByteBudgetFold(removedMessages: number, droppedGroups = 0): void {
    this.byteBudgetFolds += 1;
    this.droppedMessages += Math.max(0, removedMessages);
    this.droppedSegments += Math.max(0, droppedGroups);
    if (removedMessages > this.maxRemovedMessages) this.maxRemovedMessages = removedMessages;
  }

  /** 工具结果写回历史前的字节数（截断后） */
  recordToolResultBytes(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.toolResultBytes += bytes;
    if (bytes > this.maxToolResultBytes) this.maxToolResultBytes = bytes;
  }

  /** M5-O1 · 重复调用被拦一次（与 TaskLoop 的拦截点一一对应） */
  recordRepeatBlocked(times = 1): void {
    if (times > 0) this.repeatBlocked += times;
  }

  /** M5-O1 · 代码检索提示成功注入一轮 */
  recordCodeHintsHit(times = 1): void {
    if (times > 0) this.codeHintsHit += times;
  }

  /** M7-0 · 编辑上下文退化为 user 消息一次（缓存纪律漏风） */
  recordEditContextFallback(times = 1): void {
    if (times > 0) this.editContextFallback += times;
  }

  /** M7-1 · 一批追加指令进入上下文（按条数累加，不是按批次） */
  recordSteering(times = 1): void {
    if (times > 0) this.steeringApplied += times;
  }

  /**
   * M7-8 · 记一次证据缺口：收尾仍存在任务形态要求的、未补齐的合格证据。
   * 多次调用只保留"是否缺证"的或结果，并累积缺失类型集合。
   */
  recordEvidenceGap(missingKinds: readonly string[]): void {
    if (missingKinds.length === 0) return;
    this.evidenceProvided = false;
    const set = new Set(
      [...(this.evidenceMissingKind ? this.evidenceMissingKind.split(',') : []), ...missingKinds],
    );
    this.evidenceMissingKind = [...set].join(',');
  }

  /** 收尾快照 */
  snapshot(taskId: string, ok: boolean, errorCode?: string): AgentRunMetrics {
    return {
      ts: new Date().toISOString(),
      taskId,
      ok,
      ...(errorCode ? { errorCode } : {}),
      turns: this.turns,
      toolCalls: this.toolCalls,
      toolFailures: this.toolFailures,
      toolTimeouts: this.toolTimeouts,
      toolArgsInvalid: this.toolArgsInvalid,
      ...(this.ttftMs !== undefined ? { ttftMs: this.ttftMs } : {}),
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      cachedTokens: this.cachedTokens,
      ...(this.maxCompressedRatio !== undefined
        ? { maxCompressedRatio: Number(this.maxCompressedRatio.toFixed(3)) }
        : {}),
      compressionLevel: this.compressionLevel,
      historyPeak: this.historyPeak,
      byteBudgetFolds: this.byteBudgetFolds,
      droppedMessages: this.droppedMessages,
      maxRemovedMessages: this.maxRemovedMessages,
      droppedSegments: this.droppedSegments,
      toolResultBytes: this.toolResultBytes,
      maxToolResultBytes: this.maxToolResultBytes,
      durationMs: this.activeElapsedMs(),
      activeDurationMs: this.activeElapsedMs(),
      wallClockMs: this.wallClockMs(),
      summaryFailures: this.summaryFailures,
      terminalFallbacks: this.terminalFallbacks,
      waitAgentTimeouts: this.waitAgentTimeouts,
      repeatBlocked: this.repeatBlocked,
      codeHintsHit: this.codeHintsHit,
      editContextFallback: this.editContextFallback,
      steeringApplied: this.steeringApplied,
      evidenceProvided: this.evidenceProvided,
      ...(this.evidenceMissingKind ? { evidenceMissingKind: this.evidenceMissingKind } : {}),
    };
  }
}

/**
 * 追加一条指标记录。失败只 warn，绝不抛给调用方。
 */
export async function appendRunMetrics(
  workspaceRoot: string,
  metrics: AgentRunMetrics,
): Promise<void> {
  try {
    const filePath = join(workspaceRoot, METRICS_RELATIVE_PATH);
    await mkdir(dirname(filePath), { recursive: true });
    await appendFile(filePath, JSON.stringify(metrics) + '\n', 'utf8');
  } catch (e) {
    log.warn({ err: String(e) }, 'failed to append run metrics');
  }
}

/** 汇总多条指标（供 showMetrics 命令使用） */
export interface AgentMetricsSummary {
  runs: number;
  okRuns: number;
  avgTurns: number;
  avgToolCalls: number;
  toolFailureRate: number;
  avgTtftMs?: number;
  avgPromptTokens: number;
  cacheHitRate: number;
  avgDurationMs: number;
  maxHistoryPeak: number;
  /** M5-O1 · 累计被拦的重复调用次数 */
  totalRepeatBlocked: number;
  /** M5-O1 · 累计自动检索提示送达次数 */
  totalCodeHintsHit: number;
  /** M7-0 · 累计编辑上下文退化次数（缓存纪律漏风，正常为 0） */
  totalEditContextFallback: number;
  /** M7-1 · 累计运行中追加指令生效条数 */
  totalSteeringApplied: number;
  /** M7-8 · 以"未验证"收尾（缺合格证据）的次数 */
  unverifiedCompletions: number;
  /** Phase 2 · 累计语义摘要失败次数 */
  totalSummaryFailures: number;
  /** Phase 2 · 累计终端降级次数 */
  totalTerminalFallbacks: number;
  /** Phase 2 · 累计 wait_agent 超时次数 */
  totalWaitAgentTimeouts: number;
}

/** 对指标记录做聚合 */
export function summarizeRunMetrics(records: readonly AgentRunMetrics[]): AgentMetricsSummary {
  if (records.length === 0) {
    return {
      runs: 0,
      okRuns: 0,
      avgTurns: 0,
      avgToolCalls: 0,
      toolFailureRate: 0,
      avgPromptTokens: 0,
      cacheHitRate: 0,
      avgDurationMs: 0,
      maxHistoryPeak: 0,
      totalRepeatBlocked: 0,
      totalCodeHintsHit: 0,
      totalEditContextFallback: 0,
      totalSteeringApplied: 0,
      unverifiedCompletions: 0,
      totalSummaryFailures: 0,
      totalTerminalFallbacks: 0,
      totalWaitAgentTimeouts: 0,
    };
  }
  const sum = (pick: (r: AgentRunMetrics) => number): number =>
    records.reduce((acc, r) => acc + pick(r), 0);
  const totalToolCalls = sum((r) => r.toolCalls);
  const ttfts = records.map((r) => r.ttftMs).filter((v): v is number => typeof v === 'number');
  const promptTokens = sum((r) => r.promptTokens);
  return {
    runs: records.length,
    okRuns: records.filter((r) => r.ok).length,
    avgTurns: Number((sum((r) => r.turns) / records.length).toFixed(1)),
    avgToolCalls: Number((totalToolCalls / records.length).toFixed(1)),
    toolFailureRate:
      totalToolCalls > 0 ? Number((sum((r) => r.toolFailures) / totalToolCalls).toFixed(3)) : 0,
    ...(ttfts.length > 0
      ? { avgTtftMs: Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) }
      : {}),
    avgPromptTokens: Math.round(promptTokens / records.length),
    cacheHitRate:
      promptTokens > 0 ? Number((sum((r) => r.cachedTokens) / promptTokens).toFixed(3)) : 0,
    avgDurationMs: Math.round(sum((r) => r.durationMs) / records.length),
    maxHistoryPeak: Math.max(...records.map((r) => r.historyPeak)),
    // 旧记录没有这些字段 → 按 0 计，不影响其余聚合
    totalRepeatBlocked: sum((r) => r.repeatBlocked ?? 0),
    totalCodeHintsHit: sum((r) => r.codeHintsHit ?? 0),
    totalEditContextFallback: sum((r) => r.editContextFallback ?? 0),
    totalSteeringApplied: sum((r) => r.steeringApplied ?? 0),
    unverifiedCompletions: records.filter((r) => r.evidenceProvided === false).length,
    totalSummaryFailures: sum((r) => r.summaryFailures ?? 0),
    totalTerminalFallbacks: sum((r) => r.terminalFallbacks ?? 0),
    totalWaitAgentTimeouts: sum((r) => r.waitAgentTimeouts ?? 0),
  };
}
