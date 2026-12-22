/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Provider 请求体字节预算（v3.6.0）
 *
 * token 预算不能保证 HTTP 请求体不超限：单条 tool 输出就可能几百 KB。
 * 这里在发送前按**真实 UTF-8 字节数**做硬约束：
 * 1. 单条 message content 上限；
 * 2. 总请求体超预算时，优先省略旧的/大的消息内容；
 * 3. 压缩后仍超限 → 由 Provider 返回明确错误，不发送坏请求。
 */

import type { ContentPart, Message } from './types.js';

export interface RequestLimits {
  /** 总请求体 UTF-8 字节上限；0/undefined = 不限制 */
  readonly maxRequestBytes?: number;
  /** 单条 message content 的 UTF-8 字节上限；0/undefined = 不限制 */
  readonly maxMessageBytes?: number;
  /** v3.6.1 · 工具结果超过该字符数时 head/tail 修剪 */
  readonly toolResultPruneChars?: number;
  readonly toolResultHeadChars?: number;
  readonly toolResultTailChars?: number;
}

export const DEFAULT_MAX_REQUEST_BYTES = 128 * 1024;
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;
/** 工具结果超过该字符数时保留 head/tail（只在请求体超预算时启用） */
export const TOOL_RESULT_PRUNE_CHARS = 8192;
export const TOOL_RESULT_HEAD_CHARS = 4096;
export const TOOL_RESULT_TAIL_CHARS = 1024;
/** marker 预留：避免 head/tail 配置刚好把阈值吃满。 */
const TOOL_PRUNE_MARKER_RESERVE = 64;

/** 代码/英文的粗略 UTF-8 字节→token 比；用于把字节预算折算成有效上下文窗口。 */
const BYTES_PER_TOKEN = 4;
/** 请求体预算上限：1MB 足以覆盖 1M 上下文模型的 25% 工作集，避免无节制上行。 */
const MAX_REQUEST_BYTES_CAP = 1024 * 1024;
/** 请求体预算下限：防止小窗口模型把单条工具结果都发不出去。 */
const MIN_REQUEST_BYTES = 64 * 1024;

/**
 * 未显式配置时，按模型上下文窗口派生请求体字节预算。
 *
 * 旧默认固定 128KB：对 1M 上下文的 DeepSeek/Qwen 来说只有约 3–4 万 token，
 * token 压缩（35%/55% 窗口）永远不触发，只剩每轮机械折叠历史。
 * 这里取窗口的 25%（按 4 bytes/token），并夹在 [64KB, 1MB]：
 * - 1M 窗口 → 1MB（约 25 万 token 的传输上限）
 * - 128K 窗口 → 128KB
 * - 32K 窗口 → 64KB
 */
export function deriveMaxRequestBytes(contextWindow?: number): number {
  const ctx = contextWindow && Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.floor(contextWindow)
    : 128_000;
  const byWindow = Math.floor(ctx * BYTES_PER_TOKEN * 0.25);
  return Math.max(MIN_REQUEST_BYTES, Math.min(MAX_REQUEST_BYTES_CAP, byWindow));
}

/** 未显式配置时，单条消息上限随请求体预算缩放：1MB 请求体 → 128KB 单条。 */
export function deriveMaxMessageBytes(maxRequestBytes: number): number {
  const byBudget = Math.floor(Math.max(0, maxRequestBytes) / 8);
  return Math.max(64 * 1024, Math.min(256 * 1024, byBudget));
}

/**
 * 把「请求体字节上限」折算成 ContextManager 的有效上下文窗口。
 *
 * 只有这样 35%/55% 的 token 压缩阈值才会在 90% 字节折叠之前触发；
 * 否则 1M 窗口 + 128KB 请求体会出现「token 压缩永不触发、机械折叠每轮发生」。
 */
export function effectiveContextWindow(
  contextWindow?: number,
  maxRequestBytes?: number,
): number {
  const ctx = contextWindow && Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.floor(contextWindow)
    : 128_000;
  if (!maxRequestBytes || !Number.isFinite(maxRequestBytes) || maxRequestBytes <= 0) return ctx;
  const byBytes = Math.floor(maxRequestBytes / BYTES_PER_TOKEN);
  return Math.max(4_096, Math.min(ctx, byBytes));
}

export function normalizeRequestLimits(limits?: RequestLimits): RequestLimits | undefined {
  const maxRequestBytes = limits?.maxRequestBytes && limits.maxRequestBytes > 0
    ? Math.floor(limits.maxRequestBytes)
    : undefined;
  const maxMessageBytes = limits?.maxMessageBytes && limits.maxMessageBytes > 0
    ? Math.floor(limits.maxMessageBytes)
    : undefined;
  const configuredThreshold = limits?.toolResultPruneChars && limits.toolResultPruneChars > 0
    ? Math.floor(limits.toolResultPruneChars)
    : undefined;
  let headChars = limits?.toolResultHeadChars && limits.toolResultHeadChars > 0
    ? Math.floor(limits.toolResultHeadChars)
    : undefined;
  let tailChars = limits?.toolResultTailChars && limits.toolResultTailChars > 0
    ? Math.floor(limits.toolResultTailChars)
    : undefined;
  const hasToolPrune = configuredThreshold !== undefined
    || headChars !== undefined
    || tailChars !== undefined;
  if (maxRequestBytes === undefined && maxMessageBytes === undefined && !hasToolPrune) return undefined;

  if (headChars !== undefined || tailChars !== undefined) {
    // 只在用户显式配置 head/tail 时夹紧；只配阈值时保留运行时默认值。
    const effectiveThreshold = configuredThreshold ?? TOOL_RESULT_PRUNE_CHARS;
    const available = Math.max(0, effectiveThreshold - TOOL_PRUNE_MARKER_RESERVE);
    const effectiveHead = headChars ?? TOOL_RESULT_HEAD_CHARS;
    const effectiveTail = tailChars ?? TOOL_RESULT_TAIL_CHARS;
    if (effectiveHead + effectiveTail > available) {
      if (available <= 0) {
        headChars = undefined;
        tailChars = undefined;
      } else {
        const scale = available / (effectiveHead + effectiveTail);
        const scaledHead = Math.max(0, Math.floor(effectiveHead * scale));
        const scaledTail = Math.max(0, available - scaledHead);
        headChars = scaledHead || undefined;
        tailChars = scaledTail || undefined;
      }
    }
  }

  return {
    ...(maxRequestBytes !== undefined ? { maxRequestBytes } : {}),
    ...(maxMessageBytes !== undefined ? { maxMessageBytes } : {}),
    ...(configuredThreshold !== undefined ? { toolResultPruneChars: configuredThreshold } : {}),
    ...(headChars !== undefined ? { toolResultHeadChars: headChars } : {}),
    ...(tailChars !== undefined ? { toolResultTailChars: tailChars } : {}),
  };
}

export function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

/** 只截断文本；图片 URL 等非文本内容保持原样。 */
export function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (!text || maxBytes <= 0) return { text, truncated: false };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  const marker = `\n…[内容已截断：原始 ${buf.length} bytes，保留前 ${maxBytes} bytes]`;
  const reserve = Buffer.byteLength(marker, 'utf8');
  const keep = Math.max(0, maxBytes - reserve);
  let cut = buf.subarray(0, keep).toString('utf8');
  // 编码截断可能留下替换字符；去掉尾部损坏字符
  if (cut.endsWith('\ufffd')) cut = cut.slice(0, -1);
  return {
    text: `${cut}${marker}`,
    truncated: true,
  };
}

/** 多 part 内容按整条序列化字节上限裁剪；图片等非文本 part 保持原样。 */
function capContentParts(content: readonly ContentPart[], maxBytes: number): {
  content: ContentPart[];
  truncated: boolean;
} {
  let parts: ContentPart[] = content.map((part) => (
    part.type === 'text' ? { ...part } : part
  ));
  if (serializedBytes(parts) <= maxBytes) {
    return { content: parts, truncated: false };
  }

  let truncated = false;
  // 找到当前最大的 text part，按超出量削减；循环直到整条 content 达标或只剩不可拆的图片。
  for (let guard = 0; guard < parts.length + 16; guard++) {
    const currentBytes = serializedBytes(parts);
    if (currentBytes <= maxBytes) break;
    let largestIndex = -1;
    let largestBytes = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.type !== 'text') continue;
      const bytes = Buffer.byteLength(part.text, 'utf8');
      if (bytes > largestBytes) {
        largestBytes = bytes;
        largestIndex = i;
      }
    }
    if (largestIndex < 0) break;

    const target = Math.max(0, largestBytes - (currentBytes - maxBytes));
    const part = parts[largestIndex] as Extract<ContentPart, { type: 'text' }>;
    parts = parts.map((candidate, index) => {
      if (index !== largestIndex) return candidate;
      if (target <= 0) return { ...part, text: '' };
      return { ...part, text: truncateUtf8Bytes(part.text, target).text };
    });
    truncated = true;
    if (serializedBytes(parts) >= currentBytes) {
      // 极端情况下 marker 让内容变长：直接清空该 part，保证循环收敛。
      parts = parts.map((candidate, index) => (
        index === largestIndex ? { ...part, text: '' } : candidate
      ));
    }
  }
  return { content: parts, truncated };
}

function capContent(
  content: Message['content'],
  maxBytes: number,
): { content: Message['content']; truncated: boolean } {
  if (typeof content === 'string') {
    const r = truncateUtf8Bytes(content, maxBytes);
    return { content: r.text, truncated: r.truncated };
  }
  if (Array.isArray(content)) {
    return capContentParts(content, maxBytes);
  }
  return { content, truncated: false };
}

/** 单条消息内容上限；返回新数组，不改原 history。 */
export function capMessageContents(
  messages: readonly Message[],
  maxMessageBytes?: number,
  opts?: { preserveSystemContent?: boolean },
): { messages: Message[]; truncated: number } {
  if (!maxMessageBytes || maxMessageBytes <= 0) {
    return { messages: messages.slice(), truncated: 0 };
  }
  let truncated = 0;
  const out = messages.map((m) => {
    if (opts?.preserveSystemContent && m.role === 'system') return m;
    const r = capContent(m.content, maxMessageBytes);
    if (r.truncated) truncated++;
    return r.truncated ? { ...m, content: r.content } : m;
  });
  return { messages: out, truncated };
}

/** 切点之前是否没有未完成的 assistant toolCalls（tool pairing 平衡）。 */
export function isToolPairingBalancedBefore(
  messages: readonly Message[],
  index: number,
): boolean {
  if (index <= 0) return true;
  if (index > messages.length) return false;
  let open = 0;
  for (let i = 0; i < index; i++) {
    const m = messages[i]!;
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      open += m.toolCalls.length;
    } else if (m.role === 'tool') {
      open -= 1;
      if (open < 0) return false;
    }
  }
  return open === 0;
}

/**
 * 发送前修复 tool pairing：
 * - assistant 的 toolCalls 只要有一条没有对应 tool 回复，整组 toolCalls 移除；
 * - 没有 assistant 声明的 tool 回复一律丢弃。
 * 返回新数组，不改原 history。
 */
export function repairToolPairing(messages: readonly Message[]): {
  messages: Message[];
  removedToolCalls: number;
  removedToolResults: number;
} {
  const answeredIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId) answeredIds.add(m.toolCallId);
  }

  let removedToolCalls = 0;
  const declaredIds = new Set<string>();
  const kept: Message[] = [];
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const unanswered = m.toolCalls.filter((tc) => !answeredIds.has(tc.id));
      if (unanswered.length > 0) {
        const { toolCalls, ...rest } = m;
        removedToolCalls += toolCalls.length;
        kept.push(rest);
        continue;
      }
      for (const tc of m.toolCalls) declaredIds.add(tc.id);
    }
    kept.push({ ...m });
  }

  let removedToolResults = 0;
  const repaired = kept.filter((m) => {
    if (m.role === 'tool' && m.toolCallId && !declaredIds.has(m.toolCallId)) {
      removedToolResults++;
      return false;
    }
    return true;
  });

  return { messages: repaired, removedToolCalls, removedToolResults };
}

function messageWeight(m: Message): number {
  return serializedBytes({
    role: m.role,
    content: m.content,
    toolCalls: m.toolCalls?.map((tc) => ({ name: tc.name, argsRaw: tc.argsRaw })),
  });
}

/** 汇总被省略的用户任务标题，避免丢弃旧任务后完全丢失任务意图。 */
function summarizeUserTaskTitles(groups: readonly Message[][]): string {
  const titles: string[] = [];
  for (const group of groups) {
    for (const m of group) {
      if (m.role !== 'user' || typeof m.content !== 'string') continue;
      const firstLine = m.content.split('\n').find((line) => line.trim())?.trim();
      if (!firstLine) continue;
      const title = firstLine.slice(0, 120);
      if (!titles.includes(title)) titles.push(title);
    }
  }
  return titles.slice(-3).join('；');
}

/** 机械摘要：保留工具名计数、任务标题和最后一条中间结论。 */
function summarizeOmittedGroups(groups: readonly Message[][]): string {
  const toolCounts = new Map<string, number>();
  let lastAssistant = '';
  for (const group of groups) {
    for (const m of group) {
      if (m.role === 'assistant' && m.toolCalls) {
        for (const tc of m.toolCalls) {
          toolCounts.set(tc.name, (toolCounts.get(tc.name) ?? 0) + 1);
        }
      }
      if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
        lastAssistant = m.content.trim();
      }
    }
  }
  const tools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => `${name}×${count}`)
    .join('、');
  const taskTitles = summarizeUserTaskTitles(groups);
  return `[当前任务较早的 ${groups.length} 段工具交换已压缩`
    + `${tools ? `；工具：${tools}` : ''}`
    + `${taskTitles ? `；任务提示：${taskTitles}` : ''}`
    + `${lastAssistant ? `；最近中间结论：${lastAssistant.slice(0, 400)}` : ''}]`;
}

export interface CompactMessagesResult {
  readonly messages: Message[];
  readonly originalBytes: number;
  readonly finalBytes: number;
  readonly omitted: number;
  readonly truncated: number;
  /** v3.6.1 · 为满足字节预算整段丢弃的旧交换/段数 */
  readonly droppedGroups: number;
  /** v3.6.1 · 被 head/tail 修剪的超大工具结果数 */
  readonly prunedToolResults: number;
}

function pruneBudgets(
  totalChars: number,
  threshold: number,
  headChars: number,
  tailChars: number,
): { marker: string; headKeep: number; tailKeep: number; removedStart: number; removedEnd: number } {
  const marker = `\n\n[... tool result middle pruned: ${totalChars} chars ...]\n\n`;
  const markerChars = Array.from(marker).length;
  const budget = Math.max(0, threshold - markerChars);
  let headKeep = Math.min(headChars, budget);
  let tailKeep = Math.min(tailChars, Math.max(0, budget - headKeep));
  // head+tail 配置可能大于阈值：按预算缩放，保证修剪后不会变长
  if (headKeep + tailKeep > budget) {
    const scale = budget / Math.max(1, headKeep + tailKeep);
    headKeep = Math.floor(headKeep * scale);
    tailKeep = Math.max(0, budget - headKeep);
  }
  return {
    marker,
    headKeep,
    tailKeep,
    removedStart: headKeep,
    removedEnd: totalChars - tailKeep,
  };
}

function pruneStringContent(
  text: string,
  threshold: number,
  headChars: number,
  tailChars: number,
): string | null {
  const chars = Array.from(text);
  if (chars.length <= threshold) return null;
  const b = pruneBudgets(chars.length, threshold, headChars, tailChars);
  const head = chars.slice(0, b.headKeep).join('');
  const tail = b.tailKeep > 0 ? chars.slice(-b.tailKeep).join('') : '';
  const result = `${head}${b.marker}${tail}`;
  // 极小阈值下 marker 本身就可能超限：此时放弃修剪，交给后续内容省略/分组丢弃。
  return Array.from(result).length <= threshold ? result : null;
}

/** 支持 ContentPart[]：只裁剪 text 块，图片等非文本块保持原顺序。 */
function pruneArrayContent(
  content: readonly ContentPart[],
  threshold: number,
  headChars: number,
  tailChars: number,
): ContentPart[] | null {
  const totalChars = content.reduce((sum, part) => (
    part.type === 'text' ? sum + Array.from(part.text).length : sum
  ), 0);
  if (totalChars <= threshold) return null;
  const b = pruneBudgets(totalChars, threshold, headChars, tailChars);

  const pruned: ContentPart[] = [];
  let consumed = 0;
  let markerInserted = false;
  for (const part of content) {
    if (part.type !== 'text') {
      pruned.push(part);
      continue;
    }
    const points = Array.from(part.text);
    const blockStart = consumed;
    const blockEnd = blockStart + points.length;
    const headEnd = Math.min(points.length, Math.max(0, b.headKeep - blockStart));
    const tailStart = Math.min(points.length, Math.max(0, b.removedEnd - blockStart));
    const intersectsRemoved = blockStart < b.removedEnd && blockEnd > b.removedStart;
    const marker = intersectsRemoved && !markerInserted ? b.marker : '';
    if (marker) markerInserted = true;
    const text = points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join('');
    if (text.length > 0) pruned.push({ ...part, text });
    consumed = blockEnd;
  }

  if (!markerInserted) return null;
  const after = pruned.reduce((sum, part) => (
    part.type === 'text' ? sum + Array.from(part.text).length : sum
  ), 0);
  return after <= threshold && after < totalChars ? pruned : null;
}

/**
 * 超大工具结果先保留 head/tail，再交给后续内容截断/分组丢弃。
 * 只在请求体已超预算时启用，低于压力的对话不改写。
 */
export function pruneLargeToolResults(
  messages: readonly Message[],
  opts: {
    readonly thresholdChars?: number;
    readonly headChars?: number;
    readonly tailChars?: number;
  } = {},
): {
  messages: Message[];
  pruned: number;
} {
  const threshold = opts.thresholdChars && opts.thresholdChars > 0
    ? Math.floor(opts.thresholdChars)
    : TOOL_RESULT_PRUNE_CHARS;
  const headChars = opts.headChars && opts.headChars > 0
    ? Math.floor(opts.headChars)
    : TOOL_RESULT_HEAD_CHARS;
  const tailChars = opts.tailChars && opts.tailChars > 0
    ? Math.floor(opts.tailChars)
    : TOOL_RESULT_TAIL_CHARS;
  let pruned = 0;
  const out = messages.map((m) => {
    if (m.role !== 'tool') return m;
    if (typeof m.content === 'string') {
      const content = pruneStringContent(m.content, threshold, headChars, tailChars);
      if (content === null) return m;
      pruned++;
      return { ...m, content };
    }
    if (Array.isArray(m.content)) {
      const content = pruneArrayContent(m.content, threshold, headChars, tailChars);
      if (content === null) return m;
      pruned++;
      return { ...m, content };
    }
    return m;
  });
  return { messages: out, pruned };
}

/**
 * 按消息边界分组：一条非 tool 消息 + 紧随其后的 tool 回复属于同一组。
 * 这样丢弃旧组时不会拆散 assistant tool_calls 与对应 tool 回复。
 */
function groupToolTurns(messages: readonly Message[]): {
  system: Message[];
  groups: Message[][];
} {
  const system: Message[] = [];
  const groups: Message[][] = [];
  let current: Message[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      system.push(m);
      continue;
    }
    if (m.role === 'tool' && current.length > 0) {
      current.push(m);
      continue;
    }
    if (current.length > 0) groups.push(current);
    current = [m];
  }
  if (current.length > 0) groups.push(current);
  return { system, groups };
}

const BUDGET_NOTE_RE = /^\[(?:更早的 .*已因请求体预算省略|当前任务较早的 .*已压缩)/;

function isBudgetCompactionNote(message: Message): boolean {
  return message.role === 'system'
    && typeof message.content === 'string'
    && BUDGET_NOTE_RE.test(message.content);
}

/**
 * 将 messages 压到 `maxRequestBytes` 以内。
 *
 * 顺序：
 * 1. 单条 content 截断；
 * 2. 仍超限 → 按旧轮次整段丢弃（保留 system 与最近轮次）；
 * 3. 仍超限 → 清空剩余旧消息内容；
 * 4. 仍超限 → 由 Provider 拒绝发送。
 *
 * `measure` 必须测量**包含 tools/options 的完整 body**，否则 tools schema 可能让
 * 预算失真。
 */
export function compactMessagesToByteBudget(input: {
  readonly messages: readonly Message[];
  readonly maxRequestBytes?: number;
  readonly maxMessageBytes?: number;
  readonly toolResultPruneChars?: number;
  readonly toolResultHeadChars?: number;
  readonly toolResultTailChars?: number;
  readonly measure: (messages: readonly Message[]) => number;
  readonly protectTail?: number;
  /** v3.6.1 · 当前任务至少保留最近多少个 assistant/tool 交换（默认 4） */
  readonly protectTurns?: number;
  /** v3.6.1 · 当前任务在 messages 中的起始下标（优先于按最后一个 user 推断） */
  readonly currentTaskStartIndex?: number;
  /** 兼容 role=system 的提示词不参与单条内容截断（payload 修复重试保留成员身份/规则）。 */
  readonly preserveSystemContent?: boolean;
}): CompactMessagesResult {
  // 只保留最新一条预算压缩注记；旧注记长期累积会把历史挤成 90+ 条 system。
  const messages = input.messages.filter((m) => !isBudgetCompactionNote(m));
  const removedBeforeTask = input.currentTaskStartIndex !== undefined
    ? input.messages.slice(0, input.currentTaskStartIndex).filter(isBudgetCompactionNote).length
    : 0;
  const taskStartIndex = input.currentTaskStartIndex !== undefined
    ? Math.max(0, input.currentTaskStartIndex - removedBeforeTask)
    : undefined;
  const originalBytes = input.measure(messages);
  const hasToolPrune = !!(
    (input.toolResultPruneChars && input.toolResultPruneChars > 0)
    || (input.toolResultHeadChars && input.toolResultHeadChars > 0)
    || (input.toolResultTailChars && input.toolResultTailChars > 0)
  );
  // 只配置工具剪枝时，用默认请求体预算作为触发阈值；避免剪枝配置静默失效
  const maxBytes = input.maxRequestBytes && input.maxRequestBytes > 0
    ? input.maxRequestBytes
    : hasToolPrune ? DEFAULT_MAX_REQUEST_BYTES : undefined;
  // 只有请求体已超预算时才修剪工具结果，低于压力不改写
  let working = messages;
  let prunedToolResults = 0;
  if (maxBytes && originalBytes > maxBytes) {
    const pruned = pruneLargeToolResults(working, {
      ...(input.toolResultPruneChars !== undefined ? { thresholdChars: input.toolResultPruneChars } : {}),
      ...(input.toolResultHeadChars !== undefined ? { headChars: input.toolResultHeadChars } : {}),
      ...(input.toolResultTailChars !== undefined ? { tailChars: input.toolResultTailChars } : {}),
    });
    working = pruned.messages;
    prunedToolResults = pruned.pruned;
  }
  const capped = capMessageContents(
    working,
    input.maxMessageBytes,
    input.preserveSystemContent ? { preserveSystemContent: true } : undefined,
  );
  let current = capped.messages;
  let bytes = input.measure(current);
  let omitted = 0;
  let droppedGroups = 0;
  if (!maxBytes || bytes <= maxBytes) {
    return {
      messages: current,
      originalBytes,
      finalBytes: bytes,
      omitted,
      droppedGroups,
      prunedToolResults,
      truncated: capped.truncated,
    };
  }

  // v3.6.1 · 两级压缩：
  // 1) 先只丢最旧的“旧任务”，尽量让当前任务完整保留；
  // 2) 当前任务本身超限时，保留任务 prompt + 最近若干工具交换，
  //    把更早的当前任务交换折叠成一条机械摘要。
  const keepTurns = Math.max(1, Math.floor(input.protectTurns ?? 4));
  let system: Message[];
  let oldGroups: Message[][];
  let currentGroups: Message[][];
  let fixedUserGroup: Message[] | undefined;
  let tailGroups: Message[][];

  const taskStart = taskStartIndex;
  if (taskStart !== undefined && taskStart >= 0 && taskStart < current.length) {
    // 显式任务边界优先：steering 后仍属于当前任务，不会被误判为旧任务
    const oldPart = groupToolTurns(current.slice(0, taskStart));
    const currentPart = groupToolTurns(current.slice(taskStart));
    system = [...oldPart.system, ...currentPart.system];
    oldGroups = oldPart.groups;
    currentGroups = currentPart.groups;
    const userIdx = currentGroups.findIndex((g) => g.some((m) => m.role === 'user'));
    fixedUserGroup = userIdx >= 0 ? currentGroups[userIdx] : undefined;
    tailGroups = userIdx >= 0 ? currentGroups.slice(userIdx + 1) : currentGroups;
  } else {
    const all = groupToolTurns(current);
    system = all.system;
    const groups = all.groups;
    let lastUserIdx = -1;
    for (let i = groups.length - 1; i >= 0; i--) {
      if (groups[i]!.some((m) => m.role === 'user')) {
        lastUserIdx = i;
        break;
      }
    }
    fixedUserGroup = lastUserIdx >= 0 ? groups[lastUserIdx] : undefined;
    oldGroups = lastUserIdx >= 0 ? groups.slice(0, lastUserIdx) : [];
    tailGroups = lastUserIdx >= 0 ? groups.slice(lastUserIdx + 1) : groups;
    currentGroups = fixedUserGroup ? [fixedUserGroup, ...tailGroups] : tailGroups;
  }

  const buildWithOld = (keepOld: number): Message[] => {
    const droppedOld = Math.max(0, oldGroups.length - keepOld);
    const oldTitles = droppedOld > 0
      ? summarizeUserTaskTitles(oldGroups.slice(0, droppedOld))
      : '';
    const note: Message[] = droppedOld > 0
      ? [{
          role: 'system',
          content: `[更早的 ${droppedOld} 段旧任务对话已因请求体预算省略`
            + `${oldTitles ? `；涉及任务：${oldTitles}` : ''}]`,
        }]
      : [];
    return [
      ...system,
      ...note,
      ...oldGroups.slice(droppedOld).flat(),
      ...currentGroups.flat(),
    ];
  };

  const currentAloneFits = input.measure(buildWithOld(0)) <= maxBytes;
  if (currentAloneFits) {
    // 当前任务完整保留；只按需丢弃最旧的旧任务，尽量保留最近旧任务
    let low = 0;
    let high = oldGroups.length;
    let best: Message[] | undefined;
    let bestKeep = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = buildWithOld(mid);
      if (input.measure(candidate) <= maxBytes) {
        best = candidate;
        bestKeep = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    current = best ?? buildWithOld(0);
    droppedGroups = Math.max(0, oldGroups.length - bestKeep);
    bytes = input.measure(current);
  } else {
    // 当前任务本身超限：旧任务全部省略，压缩当前任务的较早工具交换
    const keepTailGroups = (keepTail: number): Message[][] => {
      const required = new Set<number>();
      for (let i = 0; i < tailGroups.length; i++) {
        if (i >= tailGroups.length - keepTail) required.add(i);
        // 当前任务的 user 指令（steering）永不因预算被丢弃。
        if (tailGroups[i]!.some((m) => m.role === 'user')) required.add(i);
      }
      return tailGroups.filter((_, i) => required.has(i));
    };

    const buildCurrent = (keepTail: number): Message[] => {
      const keptTail = keepTailGroups(keepTail);
      const droppedTailGroups = tailGroups.filter((g) => !keptTail.includes(g));
      const notes: Message[] = [];
      if (oldGroups.length > 0) {
        const oldTitles = summarizeUserTaskTitles(oldGroups);
        notes.push({
          role: 'system',
          content: `[更早的 ${oldGroups.length} 段旧任务对话已因请求体预算省略`
            + `${oldTitles ? `；涉及任务：${oldTitles}` : ''}]`,
        });
      }
      if (droppedTailGroups.length > 0) {
        notes.push({
          role: 'system',
          content: summarizeOmittedGroups(droppedTailGroups),
        });
      }
      return [
        ...system,
        ...notes,
        ...(fixedUserGroup ?? []),
        ...keptTail.flat(),
      ];
    };

    // 最大化保留最近交换数量（字节随 keepTail 单调增加）
    let low = 0;
    let high = tailGroups.length;
    let best: Message[] | undefined;
    let bestKeep = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = buildCurrent(mid);
      if (input.measure(candidate) <= maxBytes) {
        best = candidate;
        bestKeep = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const chosenKeep = best ? bestKeep : Math.min(keepTurns, tailGroups.length);
    current = best ?? buildCurrent(chosenKeep);
    droppedGroups = oldGroups.length + Math.max(0, tailGroups.length - keepTailGroups(chosenKeep).length);
    bytes = input.measure(current);
  }

  const protectTail = Math.max(0, input.protectTail ?? 2);
  const tailStart = Math.max(0, current.length - protectTail);
  const protectedIdx = new Set<number>();
  current.forEach((m, i) => {
    if (m.role === 'system' || m.role === 'user' || i >= tailStart) protectedIdx.add(i);
  });

  const candidates = current
    .map((m, i) => ({ i, weight: messageWeight(m) }))
    .filter(({ i }) => !protectedIdx.has(i))
    .sort((a, b) => b.weight - a.weight);

  for (const { i } of candidates) {
    if (bytes <= maxBytes) break;
    const m = current[i]!;
    if (m.content == null || m.content === '') continue;
    current = current.map((x, idx) => idx === i
      ? { ...x, content: `[内容已省略：请求体超过 ${maxBytes} bytes]` }
      : x);
    omitted++;
    bytes = input.measure(current);
  }

  // 仍超限：把剩余旧消息（非 system、非尾部）清空内容
  for (let i = 0; i < tailStart && bytes > maxBytes; i++) {
    if (protectedIdx.has(i)) continue;
    const m = current[i]!;
    if (m.content == null || m.content === '') continue;
    current = current.map((x, idx) => idx === i ? { ...x, content: '' } : x);
    omitted++;
    bytes = input.measure(current);
  }

  return {
    messages: current,
    originalBytes,
    finalBytes: bytes,
    omitted,
    droppedGroups,
    prunedToolResults,
    truncated: capped.truncated,
  };
}

/** 为语义压缩切分：旧任务 + 当前任务早期交换 → summarize；当前任务 prompt + 最近交换 → keep。 */
export function splitForSemanticCompaction(input: {
  readonly messages: readonly Message[];
  readonly currentTaskStartIndex?: number;
  readonly protectTurns?: number;
}): { system: Message[]; summarize: Message[]; keep: Message[] } {
  const protect = Math.max(1, Math.floor(input.protectTurns ?? 4));
  let system: Message[];
  let oldGroups: Message[][];
  let currentGroups: Message[][];

  const start = input.currentTaskStartIndex;
  if (start !== undefined && start >= 0 && start < input.messages.length) {
    const oldPart = groupToolTurns(input.messages.slice(0, start));
    const currentPart = groupToolTurns(input.messages.slice(start));
    system = [...oldPart.system, ...currentPart.system];
    oldGroups = oldPart.groups;
    currentGroups = currentPart.groups;
  } else {
    const all = groupToolTurns(input.messages);
    system = all.system;
    let lastUserIdx = -1;
    for (let i = all.groups.length - 1; i >= 0; i--) {
      if (all.groups[i]!.some((m) => m.role === 'user')) {
        lastUserIdx = i;
        break;
      }
    }
    oldGroups = lastUserIdx >= 0 ? all.groups.slice(0, lastUserIdx) : [];
    currentGroups = lastUserIdx >= 0 ? all.groups.slice(lastUserIdx) : all.groups;
  }

  let userIdx = currentGroups.findIndex((g) => g.some((m) => m.role === 'user'));
  if (userIdx < 0) userIdx = 0;
  const fixedUserGroup = currentGroups[userIdx];
  const tailGroups = currentGroups.slice(userIdx + 1);
  const keepTail = Math.min(protect, tailGroups.length);
  const keptTailGroups: Message[][] = [];
  const summarizedTailGroups: Message[][] = [];
  for (let i = 0; i < tailGroups.length; i++) {
    const group = tailGroups[i]!;
    // 最近交换和当前任务的所有 user 指令（steering）都保留原文。
    if (i >= tailGroups.length - keepTail || group.some((m) => m.role === 'user')) {
      keptTailGroups.push(group);
    } else {
      summarizedTailGroups.push(group);
    }
  }

  return {
    system,
    summarize: [
      ...oldGroups.flat(),
      ...currentGroups.slice(0, userIdx).flat(),
      ...summarizedTailGroups.flat(),
    ],
    keep: [
      ...(fixedUserGroup ? fixedUserGroup : []),
      ...keptTailGroups.flat(),
    ],
  };
}

/** 400 响应是否表示请求体 JSON 被截断/损坏（而非语义格式错误）。 */
export function isPayloadParseError(message: string): boolean {
  return /Failed to parse the request body as JSON|unexpected end of hex escape|Unexpected end of JSON input|request body.*(too large|invalid)|payload.*(too large|invalid)|body.*(too large|truncated)/i
    .test(String(message ?? ''));
}

/** payload 错误修复重试时使用更严格的预算。 */
export function shrinkRequestLimits(limits?: RequestLimits): RequestLimits {
  const normalized = normalizeRequestLimits(limits);
  return {
    maxRequestBytes: Math.min(normalized?.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES, 64 * 1024),
    maxMessageBytes: Math.min(normalized?.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES, 32 * 1024),
    ...(normalized?.toolResultPruneChars !== undefined
      ? { toolResultPruneChars: normalized.toolResultPruneChars }
      : {}),
    ...(normalized?.toolResultHeadChars !== undefined
      ? { toolResultHeadChars: normalized.toolResultHeadChars }
      : {}),
    ...(normalized?.toolResultTailChars !== undefined
      ? { toolResultTailChars: normalized.toolResultTailChars }
      : {}),
  };
}
