/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Context 管理器（W8.1 + W8.2）
 *
 * 职责：
 * 1. 滑动窗口三阶段压缩：轻度（截断 tool_result）→ 中度（摘要旧轮次）→ 重度（丢弃旧轮次）
 * 2. Token 预算动态分配：system 15% + 最近 N 轮 40% + 其余历史 45%
 *
 * 设计决策：
 * - 精确 token 计数需要 tokenizer（tiktoken），MVP 用字符估算（1 token ≈ 4 chars for English / 2 chars for CJK）
 * - 后续可替换为精确计数器
 * - 压缩策略渐进触发：token 用量 70% → 轻度 → 85% → 中度 → 95% → 重度
 */

import type { Message } from '../../providers/types.js';
import type { RequestLimits } from '../../providers/request-budget.js';
import { isToolPairingBalancedBefore, splitForSemanticCompaction } from '../../providers/request-budget.js';
import { estimateRequestTokens, estimateTextTokens, estimateTokens, estimateToolSchemaTokens } from './token-estimate.js';

// ─────────── 配置 ───────────

export interface ContextManagerOptions {
  /** 模型上下文窗口大小（从 provider.contextWindow 取） */
  contextWindow: number;
  /** 输出 token 预留（provider maxTokens，默认 4096） */
  outputReserve: number;
  /** system prompt 预算占比（默认 0.15） */
  systemBudgetRatio: number;
  /** 最近 N 轮不压缩（默认 2） */
  protectedTurns: number;
  /**
   * 字符→token 估算系数。
   * 不传则按 CJK 占比动态估算（纯中文 ≈2 字符/token，纯英文 ≈4，线性插值）；
   * 显式传入时按固定系数估算（保留旧行为，便于测试与回滚）。
   */
  charsPerToken?: number;
  /**
   * M1-C · 轻度压缩阈值（占输入预算比例，默认 0.35）。
   * 旧默认是 0.70——在 1M 上下文下等于 70 万 token 才动手，实测几乎不触发，
   * 导致每轮全量重发、token 成本翻倍。
   */
  softThreshold: number;
  /** M1-C · 中度压缩阈值（默认 0.55） */
  hardThreshold: number;
  /** v3.6.2 · provider usage 校准系数（1 = 不校准）。 */
  tokenScale?: () => number;
}

const DEFAULT_OPTS: ContextManagerOptions = {
  contextWindow: 1_000_000, // 默认对齐 DeepSeek V4 的 1M 上下文
  outputReserve: 16384, // 大上下文模型需要更多输出预留（原 4096 对长输出场景偏小）
  systemBudgetRatio: 0.15,
  protectedTurns: 2,
  softThreshold: 0.35,
  hardThreshold: 0.55,
};

// ─────────── Token 估算（M4-B2 · 单一事实源） ───────────
// 实现已抽到 ./token-estimate.js，供 ContextManager / Provider / TaskLoop 共用，
// 避免“两套账本互相打架”（D6）。此处 re-export 保持既有引用不破。
export { estimateRequestTokens, estimateTextTokens, estimateTokens, estimateToolSchemaTokens };

// ─────────── 消息轮次分组 ───────────

export interface MessageTurn {
  /** 该轮起始索引（messages 数组中） */
  startIdx: number;
  /** 该轮消息数（user + assistant + 关联 tool_results） */
  count: number;
  /** 估算 token 数 */
  tokens: number;
}

/**
 * 将消息列表按轮次分组。
 * 规则：每遇到一条 user 消息，开始新一轮。
 * system 消息不计入任何轮次。
 */
export function groupTurns(messages: readonly Message[], charsPerToken?: number): MessageTurn[] {
  const turns: MessageTurn[] = [];
  let currentTurn: MessageTurn | null = null;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'system') continue;

    if (msg.role === 'user') {
      // 新轮次开始
      if (currentTurn) turns.push(currentTurn);
      currentTurn = { startIdx: i, count: 1, tokens: 0 };
    } else if (currentTurn) {
      currentTurn.count++;
    } else {
      // 没有 user 前导的 assistant/tool（session 恢复等），也算一轮
      currentTurn = { startIdx: i, count: 1, tokens: 0 };
    }
  }
  if (currentTurn) turns.push(currentTurn);

  // 估算每轮 token
  for (const turn of turns) {
    const slice = messages.slice(turn.startIdx, turn.startIdx + turn.count);
    turn.tokens = estimateTokens(slice, charsPerToken);
  }

  return turns;
}

// ─────────── 三阶段压缩 ───────────

export type CompressionLevel = 'none' | 'light' | 'medium' | 'heavy';

/**
 * 根据使用率决定压缩级别。
 *
 * 默认阀值保持旧行为（0.70 / 0.85 / 0.95），ContextManager 内部会传入
 * 自己的 `softThreshold` / `hardThreshold`（默 0.35 / 0.55）——
 * 工具函数本身仍可用于兼容旧调用与单测。
 */
export function decideCompression(
  usageRatio: number,
  softThreshold = 0.70,
  hardThreshold = 0.85,
): CompressionLevel {
  if (usageRatio < softThreshold) return 'none';
  if (usageRatio < hardThreshold) return 'light';
  if (usageRatio < 0.95) return 'medium';
  return 'heavy';
}

/**
 * M1-C · 分级截断上限（字符）。
 *
 * 旧版一刀切 2000 字符：读一个 300 行文件只剩头尾，模型只能重读，
 * 反而把 token 花得更多（实测重读循环）。按工具类型给不同上限：
 * 可“续读”的大输出（read_file）留得多，一次性命令输出（bash）留得少。
 */
const LIGHT_TOOL_RESULT_LIMITS: Readonly<Record<string, number>> = {
  read_file: 12_000,
  bash: 6_000,
  grep_code: 4_000,
  get_repo_map: 6_000,
  search_codebase: 8_000,
};
/** 未列出的工具默认上限 */
const LIGHT_DEFAULT_LIMIT = 8_000;

/**
 * 中段截断后追加的“如何取回”指引（按工具类型不同）。
 * 只说“已截断”会让模型直接重跑同一个调用，白白多一轮。
 */
function buildTruncationHint(toolName: string, omittedChars: number): string {
  const head = `\n\n... [已省略中段 ${omittedChars} 字符] ...\n\n`;
  switch (toolName) {
    case 'read_file':
      return `${head}继续读取请用 read_file 的 start_line / end_line 参数分段读（不要重复读整个文件）。\n\n`;
    case 'bash':
      return `${head}输出过长；如需其余部分请用 bash 重定向到临时文件后用 read_file 分段读。\n\n`;
    case 'grep_code':
    case 'search_codebase':
      return `${head}命中过多；请缩小查询范围（更精确的 pattern / glob / 目录）后重试。\n\n`;
    default:
      return `${head}需要其余内容请缩小单次调用范围后重试。\n\n`;
  }
}

/** 轻度：按工具类型分级截断超长 tool_result（保留首 70% + 尾 20%） */
function applyLightCompression(messages: Message[], maxToolResultChars?: number): Message[] {
  return messages.map((msg) => {
    if (msg.role !== 'tool' || typeof msg.content !== 'string') return msg;
    const toolName = msg.name ?? '';
    const limit = maxToolResultChars ?? LIGHT_TOOL_RESULT_LIMITS[toolName] ?? LIGHT_DEFAULT_LIMIT;
    if (msg.content.length <= limit) return msg;
    const headLen = Math.floor(limit * 0.7);
    const tailLen = Math.floor(limit * 0.2);
    const head = msg.content.slice(0, headLen);
    const tail = msg.content.slice(-tailLen);
    const omitted = msg.content.length - headLen - tailLen;
    return { ...msg, content: `${head}${buildTruncationHint(toolName, omitted)}${tail}` };
  });
}

// ─────────── 轮内压缩（单轮长任务的唯一出路） ───────────

/** 轮内压缩参数 */
export interface IntraTurnOptions {
  /** 尾部保留原样的消息条数（最近上下文；默认 6） */
  keepTail?: number;
  /** 工具结果桩保留的正文前缀字符数（默认 400） */
  stubChars?: number;
  /** 中间 assistant 正文保留字符数（toolCalls 一律原样保留以维持配对） */
  assistantChars?: number;
}

const DEFAULT_INTRA_TURN: Required<IntraTurnOptions> = {
  keepTail: 6,
  stubChars: 400,
  assistantChars: 400,
};

/** 首个 user 消息之后的索引（system 单独算） */
function headEndIndex(messages: readonly Message[]): number {
  const sysEnd = messages[0]?.role === 'system' ? 1 : 0;
  for (let i = sysEnd; i < messages.length; i++) {
    if (messages[i].role === 'user') return i + 1;
  }
  return sysEnd;
}

/**
 * **轮内压缩**：一轮内塞了几十次工具调用（子代理典型形态）时，
 * medium/heavy 的「丢整轮」完全使不上力（只有 1–2 轮可保护）→ 历史永远压不下去。
 *
 * 做法：保留 system / 首条 user（任务本体）/ 尾部 keepTail 条消息，
 * 把**中间区段**的 tool_result 换成短桩、assistant 正文截短；
 * **不删任何消息**（assistant.toolCalls 与 tool 回复的配对必须保持，否则 API 直接 400）。
 */
export function applyIntraTurnCompression(
  messages: readonly Message[],
  options: IntraTurnOptions = {},
): Message[] {
  const opts = { ...DEFAULT_INTRA_TURN, ...options };
  const headEnd = headEndIndex(messages);
  const tailStart = Math.max(headEnd, messages.length - Math.max(1, opts.keepTail));
  if (tailStart <= headEnd) return messages.map((m) => ({ ...m }));

  const stubbed = messages.map((msg, index) => {
    if (index < headEnd || index >= tailStart) return { ...msg };
    if (msg.role === 'tool' && typeof msg.content === 'string') {
      const original = msg.content;
      if (original.length <= opts.stubChars) return { ...msg };
      const head = original.slice(0, opts.stubChars);
      return {
        ...msg,
        content:
          `[历史工具结果已压缩：${msg.name ?? 'tool'} 原 ${original.length} 字符，仅保留开头 ${opts.stubChars} 字符]\n` +
          `${head}\n... [已省略 ${original.length - opts.stubChars} 字符]`,
      };
    }
    if (msg.role === 'assistant' && typeof msg.content === 'string') {
      if (msg.content.length <= opts.assistantChars) return { ...msg };
      return { ...msg, content: `${msg.content.slice(0, opts.assistantChars)}… [已截短]` };
    }
    return { ...msg };
  });

  // 尾部保留的“最近工具结果”也要服从单条上限（一次 bash 就可能 32KB）：
  // 保留最近上下文 ≠ 保留几万字的原始输出。
  return applyLightCompression(stubbed);
}

/**
 * 找最旧的一组可删除消息：assistant(带 toolCalls) + 其后匹配的 tool 回复。
 * 返回起始下标（删除长度由调用方计算）；没有可删组时返回 -1。
 */
function findOldestDroppableGroup(
  messages: readonly Message[],
  headEnd: number,
  tailStart: number,
): { start: number; count: number } | null {
  for (let i = headEnd; i < tailStart; i++) {
    const msg = messages[i];
    if (msg.role !== 'assistant' || !msg.toolCalls || msg.toolCalls.length === 0) continue;
    const ids = new Set(msg.toolCalls.map((tc) => tc.id));
    let end = i + 1;
    while (end < tailStart && messages[end].role === 'tool' && ids.has(messages[end].toolCallId ?? '')) {
      end++;
    }
    return { start: i, count: end - i };
  }
  return null;
}

/**
 * M1-C · 提取旧轮次的机械摘要（与 medium 压缩共用）。
 * 供 history 层在 heavy 时把旧轮次永久替换为摘要使用。
 */
export function buildMechanicalSummary(
  messages: readonly Message[],
  turns: readonly MessageTurn[],
  turnCount: number,
): string {
  const summaryParts: string[] = ['[Context Summary - earlier conversation compressed]'];
  for (let i = 0; i < turnCount && i < turns.length; i++) {
    const turn = turns[i];
    const slice = messages.slice(turn.startIdx, turn.startIdx + turn.count);
    for (const m of slice) {
      if (m.role === 'user') {
        const text = typeof m.content === 'string' ? m.content.slice(0, 100) : '[image]';
        summaryParts.push(`User: ${text}${m.content && typeof m.content === 'string' && m.content.length > 100 ? '...' : ''}`);
      } else if (m.role === 'assistant') {
        const text = (typeof m.content === 'string' ? m.content : '').slice(0, 100);
        if (text) summaryParts.push(`Assistant: ${text}${text.length >= 100 ? '...' : ''}`);
        if (m.toolCalls?.length) {
          summaryParts.push(`  Tools: ${m.toolCalls.map((tc) => tc.name).join(', ')}`);
        }
      } else if (m.role === 'tool') {
        const text = (typeof m.content === 'string' ? m.content : '').slice(0, 80);
        summaryParts.push(`  [${m.name ?? 'tool'}]: ${text}${text.length >= 80 ? '...' : ''}`);
      }
    }
  }
  return summaryParts.join('\n');
}

/** 中度：把旧轮次摘要为一条 summary assistant 消息 */
function applyMediumCompression(
  messages: Message[],
  turns: MessageTurn[],
  protectedCount: number,
): Message[] {
  if (turns.length <= protectedCount) return messages;

  const result: Message[] = [];
  // 保留 system
  let sysEnd = 0;
  if (messages[0]?.role === 'system') {
    result.push(messages[0]);
    sysEnd = 1;
  }

  // 摘要的旧轮次范围
  const oldTurnCount = turns.length - protectedCount;
  const oldEndIdx = turns[oldTurnCount - 1].startIdx + turns[oldTurnCount - 1].count;

  result.push({ role: 'assistant', content: buildMechanicalSummary(messages, turns, oldTurnCount) });
  result.push({ role: 'user', content: '[Continue from above summary]' });

  // 保留受保护的最近轮次
  for (let i = oldEndIdx; i < messages.length; i++) {
    result.push(messages[i]);
  }

  return result;
}

/** 重度：丢弃最旧轮次，仅保留受保护的最近轮次 */
function applyHeavyCompression(
  messages: Message[],
  turns: MessageTurn[],
  protectedCount: number,
): Message[] {
  if (turns.length <= protectedCount) return messages;

  const result: Message[] = [];
  // 保留 system
  if (messages[0]?.role === 'system') result.push(messages[0]);

  // 仅保留最近 protectedCount 轮
  const keptTurnStart = turns[turns.length - protectedCount].startIdx;
  for (let i = keptTurnStart; i < messages.length; i++) {
    result.push(messages[i]);
  }

  return result;
}

// ─────────── 主入口 ───────────

export interface CompressResult {
  messages: Message[];
  level: CompressionLevel;
  originalTokens: number;
  compressedTokens: number;
  savingsPercent: number;
}

export class ContextManager {
  private readonly opts: ContextManagerOptions;

  constructor(opts: Partial<ContextManagerOptions> = {}) {
    this.opts = { ...DEFAULT_OPTS, ...opts };
  }

  private estimate(messages: readonly Message[]): number {
    const raw = estimateTokens(messages, this.opts.charsPerToken);
    const scale = this.opts.tokenScale?.() ?? 1;
    return Number.isFinite(scale) && scale > 0 ? Math.round(raw * scale) : raw;
  }

  /** 输入 token 预算 = contextWindow - outputReserve（M5-A2：下限 1，避免小窗口下算出负预算让压缩失效） */
  get inputBudget(): number {
    return Math.max(1, this.opts.contextWindow - this.opts.outputReserve);
  }

  /** system prompt 预算 */
  get systemBudget(): number {
    return Math.floor(this.inputBudget * this.opts.systemBudgetRatio);
  }

  /** 历史预算（含 tool_results） */
  get historyBudget(): number {
    return this.inputBudget - this.systemBudget;
  }

  /**
   * 对消息列表执行滑动窗口压缩。
   * @param messages 待压缩的消息列表
   * @param forceLevel 强制使用的压缩级别（用于 context_overflow 恢复等场景）。
   *                   不传时根据使用率自动选择。
   * @returns 压缩后的消息 + 元数据
   */
  compress(messages: readonly Message[], forceLevel?: CompressionLevel): CompressResult {
    const mutable = messages.map((m) => ({ ...m }));
    const originalTokens = this.estimate(mutable);
    const usageRatio = originalTokens / this.inputBudget;

    let level =
      forceLevel ?? decideCompression(usageRatio, this.opts.softThreshold, this.opts.hardThreshold);
    let result = mutable;

    // 渐进压缩：light → medium → heavy，直到 token 在预算内
    const maxAttempts = forceLevel ? 1 : 3; // 强制压缩时只执行一次（跳过渐进升级）
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (level === 'none') break;

    const turns = groupTurns(result, this.opts.charsPerToken);

      switch (level) {
        case 'light':
          result = applyLightCompression(result);
          break;
        case 'medium':
          result = applyMediumCompression(result, turns, this.opts.protectedTurns);
          break;
        case 'heavy':
          result = applyHeavyCompression(result, turns, this.opts.protectedTurns);
          break;
      }

      const newTokens = this.estimate(result);
      let newRatio = newTokens / this.inputBudget;

      // 轮内压缩：单轮（或轮数 <= protectedTurns）时 medium/heavy 丢不了整轮，
      // 只能把中间区段的 tool_result 换成短桩；否则「几十次工具调用」的单轮永远压不下去。
      if (newRatio >= this.opts.hardThreshold) {
        const intra = applyIntraTurnCompression(result);
        const intraTokens = this.estimate(intra);
        if (intraTokens < newTokens) {
          result = intra;
          newRatio = intraTokens / this.inputBudget;
        }
      }

      // 如果还在超限，升级压缩级别
      const nextLevel = decideCompression(newRatio, this.opts.softThreshold, this.opts.hardThreshold);
      if (nextLevel === level || nextLevel === 'none') break;
      level = nextLevel;
    }

    const compressedTokens = this.estimate(result);
    const savingsPercent = originalTokens > 0
      ? Math.round(((originalTokens - compressedTokens) / originalTokens) * 100)
      : 0;

    return {
      messages: result,
      level,
      originalTokens,
      compressedTokens,
      savingsPercent,
    };
  }

  /**
   * 为 Provider createMessage 计算 maxTokens。
   * 逻辑：contextWindow - (历史 token 数) - 安全余量
   */
  computeMaxTokens(currentHistoryTokens: number): number {
    const remaining = this.opts.contextWindow - currentHistoryTokens - 500; // 500 安全余量
    return Math.max(Math.min(remaining, this.opts.outputReserve), 256);
  }

  /**
   * **紧急裁量**：把消息列表压到 targetTokens 以内（用于 90% 安全帽前的最后一道闸）。
   *
   * 与 {@link compress} 的分工：compress 是「每轮常规压缩」，受 protectedTurns / 压缩级别约束；
   * 本方法只认目标值，逐级加压（短桩 → 更短桩 → 丢最旧工具调用组），**不丢**：
   * system、首条 user（任务本体）、尾部最近消息。
   *
   * 不修改入参；返回新数组。无论是否达标都返回**尽力结果**（调用方自行再估算判定）。
   */
  trimToBudget(messages: readonly Message[], targetTokens: number): Message[] {
    const target = Math.max(1, Math.floor(targetTokens));
    let result = messages.map((m) => ({ ...m }));
    if (this.estimate(result) <= target) return result;

    // 第一轮：逐级缩短工具结果桩（不动消息条数，配对绝对安全）
    for (const stubChars of [1200, 400, 120, 0]) {
      result = applyIntraTurnCompression(result, { keepTail: 6, stubChars, assistantChars: 400 });
      if (this.estimate(result) <= target) return result;
    }

    // 第二轮：丢弃最旧的「assistant(toolCalls) + tool 回复」组（保留首条 user 与尾部）
    for (;;) {
      if (this.estimate(result) <= target) return result;
      const headEnd = headEndIndex(result);
      const tailStart = Math.max(headEnd, result.length - 6);
      if (tailStart <= headEnd) return result;
      const group = findOldestDroppableGroup(result, headEnd, tailStart);
      if (!group) return result;
      result = [...result.slice(0, group.start), ...result.slice(group.start + group.count)];
    }
  }
}

// ─────────── §8.14 · LLM 语义摘要压缩 ───────────

/**
 * 将一条消息截断为单行摘要文本（用于构建摘要 prompt）。
 */
export function summarizeForPrompt(msg: Message): string {
  if (msg.role === 'user') {
    const text = typeof msg.content === 'string' ? msg.content : '[image]';
    return text.slice(0, 400);
  }
  if (msg.role === 'assistant') {
    const parts: string[] = [];
    if (msg.toolCalls?.length) {
      for (const tc of msg.toolCalls) {
        parts.push(`tool_call:${tc.name}`);
      }
    }
    const text = typeof msg.content === 'string' ? msg.content.slice(0, 300) : '';
    if (text) parts.push(text);
    return parts.join(' | ') || '[empty assistant]';
  }
  if (msg.role === 'tool') {
    const text = typeof msg.content === 'string' ? msg.content.slice(0, 400) : '';
    return `[${msg.name ?? 'tool'}]: ${text}`;
  }
  return '';
}

/** 构建摘要 prompt */
export function buildCompactionPrompt(messagesToCompact: Message[]): string {
  const lines: string[] = [
    '请对以下对话轮次做语义摘要。',
    '用 <compacted_turns> XML 格式输出。',
    '每个 <turn> 用一句话描述关键动作和结果。',
    '必须保留（后续任务依赖这些事实）：',
    '- 工作区根/绝对路径是否已确认；',
    '- 已读、已改的文件路径与关键函数/符号名；',
    '- 执行过的命令、退出码、失败原因；',
    '- 已确认的根因、设计决策与约束；',
    '- 未完成事项与下一步。',
    '可以丢弃：逐行 diff、完整堆栈、大段日志、重复的工具输出。',
    '不确定是否有用的内容，宁可保留文件路径与错误摘要。',
    '',
    '--- messages to compact ---',
  ];
  for (let i = 0; i < messagesToCompact.length; i++) {
    const m = messagesToCompact[i]!;
    lines.push(`[${i}] role=${m.role} ${summarizeForPrompt(m)}`);
  }
  return lines.join('\n');
}

/** 从 LLM 返回的文本中提取 <compacted_turns> XML 块 */
export function extractCompactedXml(text: string): string | null {
  const match = text.match(/<compacted_turns[\s\S]*?<\/compacted_turns>/);
  return match ? match[0] : null;
}

/** 用语义摘要替换旧轮次 */
export function replaceWithSummary(
  messages: Message[],
  oldEndIdx: number,
  summaryXml: string,
): Message[] {
  const result: Message[] = [];
  // 保留 system（第一条）
  if (messages[0]?.role === 'system') result.push(messages[0]);
  // 注入摘要消息
  result.push({
    role: 'assistant',
    content: summaryXml,
    _compacted: true,
  });
  // 保留 protected 轮次 + 后续消息
  for (let i = oldEndIdx; i < messages.length; i++) {
    result.push(messages[i]);
  }
  return result;
}

/** 估算被压缩轮次的原始 token 数（用于 cost 校验） */
export function estimateCompactCost(compactableMessages: Message[]): number {
  return estimateTokens(compactableMessages) * 0.2;
}

export interface SummaryStreamEvent {
  type: string;
  text?: string;
  content?: string;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  reason?: string;
  message?: string;
}

export interface SummaryProvider {
  id?: string;
  modelId?: string;
  createMessage: (opts: {
    messages: Message[];
    signal?: AbortSignal;
    requestLimits?: RequestLimits;
    maxTokens?: number;
    modelOverride?: string;
    /** 摘要请求显式关闭思考模式，避免推理 token 挤占输出预算导致 length 截断 */
    thinking?: 'on' | 'off';
  }) => AsyncIterable<SummaryStreamEvent>;
}

export interface SummaryUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}

export interface SummaryCallResult {
  summary: string;
  providerId?: string;
  model?: string;
  usage?: SummaryUsage;
}

export interface CompactWithSummaryOptions {
  messages: Message[];
  turns: MessageTurn[];
  compactableTurnCount: number;
  protectedCount: number;
  /**
   * 当前任务在 messages 中的起始下标。
   * 传入后改用 task-aware 切分：当前任务 prompt 与所有 steering 永不进入摘要。
   */
  currentTaskStartIndex?: number;
  provider: SummaryProvider;
  signal?: AbortSignal;
  /** v3.6.0 · 语义摘要回环请求同样受主 agent 字节预算保护 */
  requestLimits?: RequestLimits;
  /** 摘要调用复用当前 system prompt，避免丢失角色/工具约束。 */
  systemPrompt?: string;
  maxTokens?: number;
  timeoutMs?: number;
  modelOverride?: string;
  onError?: (error: unknown) => void;
}

/**
 * 用 LLM 回环调用做语义摘要（§8.14）。
 * 成功返回压缩后的消息数组；失败返回 null（回退机械压缩）。
 */
export async function compactWithSummary(
  opts: CompactWithSummaryOptions,
): Promise<Message[] | null> {
  const { messages, turns, compactableTurnCount, protectedCount, provider, signal } = opts;
  if (compactableTurnCount <= 0) return null;

  // task-aware 切分：当前任务 prompt / steering 永不进入摘要。
  // 旧实现只看“最后 N 轮”，长任务里会把任务本体也摘要掉，模型下一轮就忘了目标。
  if (opts.currentTaskStartIndex !== undefined) {
    const split = splitForSemanticCompaction({
      messages,
      currentTaskStartIndex: opts.currentTaskStartIndex,
      protectTurns: protectedCount,
    });
    if (split.summarize.length === 0) return null;
    const sourceBytes = Buffer.byteLength(JSON.stringify(split.summarize), 'utf8');
    const summaryResult = await summarizeMessagesWithProvider({
      messages: split.summarize,
      provider,
      signal,
      ...(opts.requestLimits ? { requestLimits: opts.requestLimits } : {}),
      ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.modelOverride ? { modelOverride: opts.modelOverride } : {}),
      ...(opts.onError ? { onError: opts.onError } : {}),
    });
    if (!summaryResult) return null;
    const summaryBytes = Buffer.byteLength(summaryResult.summary, 'utf8');
    if (summaryBytes >= sourceBytes) {
      opts.onError?.(new Error(
        `semantic summary is not smaller than source (${summaryBytes} >= ${sourceBytes} bytes)`,
      ));
      return null;
    }
    return [
      ...split.system,
      { role: 'assistant', content: summaryResult.summary, _compacted: true },
      ...split.keep,
    ];
  }

  // 被压缩的原始消息结束索引
  const oldEndIdx = turns[compactableTurnCount - 1].startIdx + turns[compactableTurnCount - 1].count;
  if (!isToolPairingBalancedBefore(messages, oldEndIdx)) {
    opts.onError?.(new Error('semantic summary cut would split an assistant tool-call/result pair'));
    return null;
  }

  // 提取待压缩的消息
  const sysOffset = messages[0]?.role === 'system' ? 1 : 0;
  const toCompact = messages.slice(sysOffset, oldEndIdx);
  if (toCompact.length === 0) return null;

  // 构建摘要 prompt 并回环调用 LLM
  const summaryResult = await summarizeMessagesWithProvider({
    messages: toCompact,
    provider,
    signal,
    ...(opts.requestLimits ? { requestLimits: opts.requestLimits } : {}),
    ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.modelOverride ? { modelOverride: opts.modelOverride } : {}),
    ...(opts.onError ? { onError: opts.onError } : {}),
  });
  if (!summaryResult) return null;
  // v3.6.1 · 摘要必须小于被替换范围，否则回退机械压缩
  const sourceBytes = Buffer.byteLength(JSON.stringify(toCompact), 'utf8');
  const summaryBytes = Buffer.byteLength(summaryResult.summary, 'utf8');
  if (summaryBytes >= sourceBytes) {
    opts.onError?.(new Error(
      `semantic summary is not smaller than source (${summaryBytes} >= ${sourceBytes} bytes)`,
    ));
    return null;
  }

  // 替换消息
  return replaceWithSummary(messages, oldEndIdx, summaryResult.summary);
}

/** 单次摘要请求的目标字符上限（按 summarizeForPrompt 后的文本估算）。 */
const SUMMARY_CHUNK_MAX_CHARS = 48_000;
/** 一次压缩最多拆多少块；超过则增大块大小，避免几十次 LLM 调用。 */
const SUMMARY_MAX_CHUNKS = 8;
/** v3.9.3 · 单次摘要请求默认超时（大块摘要输出 16K token 时 30s 可能不够）。 */
const SUMMARY_CALL_TIMEOUT_MS = 60_000;

/**
 * 把待摘要消息切成若干块。
 *
 * 旧实现把整段历史塞进一次摘要请求：1.6MB 历史 + 128KB 请求体上限时，
 * 摘要请求本身先被裁掉一半，摘要自然丢事实。分块后每块都能完整送达。
 */
export function chunkMessagesForSummary(
  messages: readonly Message[],
  maxRequestBytes?: number,
): Message[][] {
  if (messages.length === 0) return [];
  const weights = messages.map((m) => Math.max(1, summarizeForPrompt(m).length + 8));
  const total = weights.reduce((sum, w) => sum + w, 0);
  const budgetChars = maxRequestBytes && maxRequestBytes > 0
    ? Math.max(8_000, Math.min(96_000, Math.floor(maxRequestBytes * 0.6)))
    : SUMMARY_CHUNK_MAX_CHARS;
  const target = Math.max(
    4_000,
    Math.min(budgetChars, Math.max(24_000, Math.ceil(total / SUMMARY_MAX_CHUNKS))),
  );

  const chunks: Message[][] = [];
  let current: Message[] = [];
  let currentChars = 0;
  for (let i = 0; i < messages.length; i++) {
    const weight = weights[i]!;
    if (current.length > 0 && currentChars + weight > target) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(messages[i]!);
    currentChars += weight;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function stripCompactedWrapper(xml: string): string {
  return xml
    .replace(/^<compacted_turns[^>]*>/i, '')
    .replace(/<\/compacted_turns>\s*$/i, '')
    .trim();
}

function mergeSummaryUsage(
  prev: SummaryUsage | undefined,
  next: SummaryUsage | undefined,
): SummaryUsage | undefined {
  if (!prev) return next;
  if (!next) return prev;
  return {
    promptTokens: prev.promptTokens + next.promptTokens,
    completionTokens: prev.completionTokens + next.completionTokens,
    ...(prev.cachedTokens !== undefined || next.cachedTokens !== undefined
      ? { cachedTokens: (prev.cachedTokens ?? 0) + (next.cachedTokens ?? 0) }
      : {}),
  };
}

/** 单次摘要调用（不分块）；chunked 版本在下方编排。 */
async function callSummaryProvider(opts: {
  messages: Message[];
  provider: SummaryProvider;
  signal?: AbortSignal;
  requestLimits?: RequestLimits;
  timeoutMs?: number;
  systemPrompt?: string;
  maxTokens?: number;
  modelOverride?: string;
  onError?: (error: unknown) => void;
}): Promise<SummaryCallResult | null> {
  const { messages, provider, signal } = opts;
  if (messages.length === 0) return null;
  const compactionPrompt = buildCompactionPrompt(messages);
  const summaryMessages: Message[] = [];
  if (opts.systemPrompt?.trim()) {
    summaryMessages.push({ role: 'system', content: opts.systemPrompt });
  }
  summaryMessages.push({ role: 'user', content: compactionPrompt });

  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? SUMMARY_CALL_TIMEOUT_MS);
  const combined = signal ? combineAbortSignals(signal, timeoutSignal) : undefined;
  const combinedSignal = combined?.signal ?? timeoutSignal;
  try {
    let fullResponse = '';
    let doneReason: string | undefined;
    let streamError: string | undefined;
    let usage: SummaryUsage | undefined;
    for await (const ev of provider.createMessage({
      messages: summaryMessages,
      signal: combinedSignal,
      maxTokens: opts.maxTokens ?? 4096,
      // 摘要任务不需要思维链：思考模式会消耗 maxTokens 配额，实测常以 reason=length 收尾导致摘要被丢弃
      thinking: 'off',
      ...(opts.requestLimits ? { requestLimits: opts.requestLimits } : {}),
      ...(opts.modelOverride ? { modelOverride: opts.modelOverride } : {}),
    })) {
      if (combinedSignal.aborted) break;
      if (ev.type === 'stream_restart') {
        fullResponse = '';
        doneReason = undefined;
        streamError = undefined;
        usage = undefined;
        continue;
      }
      if (ev.type === 'text_delta' && ev.text) {
        fullResponse += ev.text;
        continue;
      }
      if (ev.type === 'usage') {
        usage = {
          promptTokens: ev.promptTokens ?? 0,
          completionTokens: ev.completionTokens ?? 0,
          ...(ev.cachedTokens !== undefined ? { cachedTokens: ev.cachedTokens } : {}),
        };
        continue;
      }
      if (ev.type === 'done') {
        doneReason = ev.reason;
        continue;
      }
      if (ev.type === 'error') {
        streamError = ev.message ?? 'summary stream error';
      }
    }

    if (combinedSignal.aborted) {
      opts.onError?.(new Error('summary request aborted or timed out'));
      return null;
    }
    if (streamError) {
      opts.onError?.(new Error(streamError));
      return null;
    }
    if (doneReason && doneReason !== 'stop') {
      opts.onError?.(new Error(`summary stream finished with reason=${doneReason}; summary discarded`));
      return null;
    }
    const summaryXml = extractCompactedXml(fullResponse);
    if (!summaryXml) {
      const preview = fullResponse.replace(/\s+/g, ' ').trim().slice(0, 160);
      opts.onError?.(new Error(
        `summary response did not contain <compacted_turns>${preview ? `；response head: ${preview}` : '；response empty'}`,
      ));
      return null;
    }
    const summaryModel = opts.modelOverride ?? provider.modelId;
    return {
      summary: summaryXml,
      ...(provider.id ? { providerId: provider.id } : {}),
      ...(summaryModel ? { model: summaryModel } : {}),
      ...(usage ? { usage } : {}),
    };
  } catch (error) {
    opts.onError?.(error);
    return null;
  } finally {
    combined?.dispose();
  }
}

function splitMessagesInHalf(messages: readonly Message[]): [Message[], Message[]] | undefined {
  if (messages.length < 2) return undefined;
  const weights = messages.map((m) => Math.max(1, summarizeForPrompt(m).length + 8));
  const total = weights.reduce((sum, w) => sum + w, 0);
  let acc = 0;
  let cut = 1;
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < messages.length - 1; i++) {
    acc += weights[i]!;
    const diff = Math.abs(total - 2 * acc);
    if (diff < best) {
      best = diff;
      cut = i + 1;
    }
  }
  return [messages.slice(0, cut), messages.slice(cut)];
}

/**
 * v3.6.1 · 可复用的语义摘要调用（供 TaskLoop 字节压力前置压缩）。
 *
 * v3.9 · 分块 map-reduce：待摘要历史超过单次请求可承载的大小时，按消息边界切块，
 * 逐块摘要后合并为一个 `<compacted_turns>`。
 * v3.9.3 · 单块因 reason=length 截断时二分重试，不再整单丢弃。
 */
export async function summarizeMessagesWithProvider(opts: {
  messages: Message[];
  provider: SummaryProvider;
  signal?: AbortSignal;
  requestLimits?: RequestLimits;
  timeoutMs?: number;
  systemPrompt?: string;
  maxTokens?: number;
  modelOverride?: string;
  onError?: (error: unknown) => void;
}): Promise<SummaryCallResult | null> {
  if (opts.messages.length === 0) return null;

  const isFormatRetryable = (err: unknown): boolean =>
    /did not contain <compacted_turns>/.test(err instanceof Error ? err.message : String(err ?? ''));

  const callCatching = async (
    callOpts: Parameters<typeof callSummaryProvider>[0],
  ): Promise<{ result: Awaited<ReturnType<typeof callSummaryProvider>>; error?: unknown }> => {
    let error: unknown;
    const result = await callSummaryProvider({
      ...callOpts,
      onError: (e) => { error = e; },
    });
    return { result, ...(error !== undefined ? { error } : {}) };
  };

  /** v3.9.4 · 单块摘要遇到“缺少 XML 包裹”的格式漂移重试一次。 */
  const callWithFormatRetry = async (
    callOpts: Parameters<typeof callSummaryProvider>[0],
  ): Promise<{ result: Awaited<ReturnType<typeof callSummaryProvider>>; error?: unknown }> => {
    const first = await callCatching(callOpts);
    if (first.result || !isFormatRetryable(first.error)) return first;
    const second = await callCatching(callOpts);
    return {
      result: second.result,
      ...(second.error !== undefined ? { error: second.error } : first.error !== undefined ? { error: first.error } : {}),
    };
  };

  const chunks = chunkMessagesForSummary(opts.messages, opts.requestLimits?.maxRequestBytes);
  if (chunks.length <= 1) {
    const out = await callWithFormatRetry({
      ...opts,
      timeoutMs: opts.timeoutMs ?? SUMMARY_CALL_TIMEOUT_MS,
    });
    if (!out.result) opts.onError?.(out.error ?? new Error('summary request failed'));
    return out.result;
  }

  // 分块时 system prompt 只保留前 4KB（工作区根/角色/核心约束通常在前部），
  // 避免每块重复附带完整长 prompt 把摘要请求自己撑爆。
  const systemPrompt = opts.systemPrompt?.trim()
    ? opts.systemPrompt.slice(0, 4_000)
    : undefined;
  const requestedMaxTokens = Math.max(4096, Math.min(16_384, opts.maxTokens ?? 8192));

  const fragments: string[] = [];
  let usage: SummaryUsage | undefined;
  let lastError: unknown;

  /**
   * v3.9.3 · 按块字符量给输出预算；reason=length 时二分重试。
   *
   * 旧实现把总预算/4/块数再夹到 2048，大块摘要必然 length 截断且整单丢弃。
   * 现在每块独立给足输出 token（4096..requestedMaxTokens），仍不足时拆半重试，
   * 任一最终失败才整体回退机械压缩。
   */
  const summarizeChunk = async (
    chunk: Message[],
    depth: number,
  ): Promise<string[] | null> => {
    if (opts.signal?.aborted) {
      lastError = new Error('summary request aborted or timed out');
      return null;
    }
    const chunkChars = chunk.reduce((sum, m) => sum + summarizeForPrompt(m).length, 0);
    const chunkMaxTokens = Math.max(
      4096,
      Math.min(requestedMaxTokens, Math.ceil(chunkChars / 2)),
    );
    const out = await callWithFormatRetry({
      ...opts,
      messages: chunk,
      ...(systemPrompt ? { systemPrompt } : {}),
      timeoutMs: opts.timeoutMs ?? SUMMARY_CALL_TIMEOUT_MS,
      maxTokens: chunkMaxTokens,
    });
    const result = out.result;
    const callError = out.error;
    if (result) {
      usage = mergeSummaryUsage(usage, result.usage);
      const fragment = stripCompactedWrapper(result.summary);
      return fragment ? [fragment] : [];
    }
    lastError = callError ?? lastError ?? new Error('summary request failed');
    const message = callError instanceof Error ? callError.message : String(callError ?? '');
    const lengthTruncated = /reason=length/.test(message);
    if (lengthTruncated && depth < 3) {
      const halves = splitMessagesInHalf(chunk);
      if (halves) {
        const left = await summarizeChunk(halves[0], depth + 1);
        if (left === null) return null;
        const right = await summarizeChunk(halves[1], depth + 1);
        if (right === null) return null;
        return [...left, ...right];
      }
    }
    return null;
  };

  for (let i = 0; i < chunks.length; i++) {
    const parts = await summarizeChunk(chunks[i]!, 0);
    if (parts === null) {
      opts.onError?.(lastError ?? new Error(`summary chunk ${i + 1}/${chunks.length} failed`));
      return null;
    }
    fragments.push(...parts);
  }
  if (fragments.length === 0) return null;

  const merged = `<compacted_turns>\n${fragments.join('\n')}\n</compacted_turns>`;
  const summaryModel = opts.modelOverride ?? opts.provider.modelId;
  return {
    summary: merged,
    ...(opts.provider.id ? { providerId: opts.provider.id } : {}),
    ...(summaryModel ? { model: summaryModel } : {}),
    ...(usage ? { usage } : {}),
  };
}

/**
 * 合并两个 AbortSignal（polyfill for environments without AbortSignal.any）。
 *
 * M6-3 · D-10：上游监听必须可摘除——s1 通常是任务级 signal，长会话每次压缩都挂一个
 * 监听且不移除，会累积闭包并触发 MaxListenersExceededWarning。
 * 合成 signal abort 时自动摘除；正常结束由调用方 `dispose()`。
 */
export function combineAbortSignals(
  s1: AbortSignal,
  s2: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const dispose = (): void => {
    s1.removeEventListener('abort', onAbort);
    s2.removeEventListener('abort', onAbort);
  };
  function onAbort(): void {
    dispose();
    controller.abort();
  }
  if (s1.aborted || s2.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose };
  }
  s1.addEventListener('abort', onAbort, { once: true });
  s2.addEventListener('abort', onAbort, { once: true });
  return { signal: controller.signal, dispose };
}
