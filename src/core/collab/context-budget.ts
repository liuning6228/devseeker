/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 上下文预算与尾部注入（设计 §6.7）
 *
 * 协作消息不能直接塞进 work 上下文：那会挤掉工具结果，而且一旦插在中间，
 * fork 子代理共享的 prompt cache 前缀 hash 会整体失效。
 *
 * 因此本模块只做两件事：
 * 1. **压缩聊天消息**（4 步固定顺序）；
 * 2. **渲染尾部注入块**（固定 XML，便于模型识别与测试断言）。
 *
 * ## 压缩顺序（设计 §6.7，不得调换）
 *
 * | 顺序 | 输入 | 输出 |
 * |---|---|---|
 * | 1 | P3 | 合并成 `（N 条闲聊已略过）` |
 * | 2 | P2 | 只留「首句 + 末句」 |
 * | 3 | P1 | 全文 |
 * | 4 | 产生过 replan/handoff 的消息 | **永久全文**（即使原优先级是 P2） |
 *
 * ## work 侧为什么不动
 *
 * 工作消息的压缩已有 `ContextManager`（滑动窗口 + 轮内压缩 + 语义摘要）。
 * 在这里再压一遍会造成双重压缩、且两套预算口径不一致。
 * `ContextBudgeter.pack()` 因此**只读 work 计数、只产出 chat 注入**，
 * 并把 work 原样返回 —— 这是刻意的边界，不是遗漏。
 */

import type { DeliveryPriority } from './types.js';

/** 上下文预算配置（默认值取自设计 §6.7） */
export interface ContextBudgetConfig {
  /** 工作上下文占比 */
  readonly workRatio: number;
  /** 聊天上下文占比 */
  readonly chatRatio: number;
  /** 聊天上下文最多保留的原文条数 */
  readonly chatMaxItems: number;
  /** 摘要最大字符 */
  readonly digestMaxChars: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudgetConfig = {
  workRatio: 0.7,
  chatRatio: 0.3,
  chatMaxItems: 6,
  digestMaxChars: 2000,
};

/** 一条待注入的聊天消息（与 `ChatMessage` 解耦，便于单测） */
export interface ChatInjectionItem {
  readonly messageId: string;
  readonly ts: number;
  readonly from: string;
  readonly text: string;
  readonly priority: DeliveryPriority;
  readonly mentions?: readonly string[];
  /**
   * 该消息是否触发过 replan / handoff。
   * 为 true 时**永久保留全文**（设计 §6.7 第 4 步）。
   */
  readonly sticky?: boolean;
}

/** 注入块元信息 */
export interface ChatInjectionMeta {
  readonly priority: DeliveryPriority;
  readonly from: string;
  readonly threadKey: string;
  readonly turn: number;
}

/** 压缩结果 */
export interface CompressedChat {
  readonly items: readonly ChatInjectionItem[];
  /** 被 P3 合并掉的条数（渲染成一行提示） */
  readonly skippedChatter: number;
  /** 因超出 `chatMaxItems` 被丢弃的条数 */
  readonly dropped: number;
}

/** 取文本首句 */
function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const m = flat.match(/^[^。！？!?.;；\n]{1,120}/);
  return (m?.[0] ?? flat.slice(0, 120)).trim();
}

/** 取文本末句 */
function lastSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const parts = flat.split(/[。！？!?]/).map((s) => s.trim()).filter(Boolean);
  const last = parts.length > 0 ? parts[parts.length - 1]! : flat;
  return last.length <= 120 ? last : last.slice(-120);
}

/** P2 摘要：首句 + 末句（相同则只保留一次） */
export function summarizeP2(text: string): string {
  const head = firstSentence(text);
  const tail = lastSentence(text);
  return head === tail ? head : `${head}……${tail}`;
}

/**
 * 压缩聊天消息（设计 §6.7 的 4 步）。
 *
 * 输入顺序即时间顺序；输出保持原顺序。
 */
export function compressChatItems(
  input: readonly ChatInjectionItem[],
  cfg: ContextBudgetConfig = DEFAULT_CONTEXT_BUDGET,
): CompressedChat {
  let skippedChatter = 0;
  const kept: ChatInjectionItem[] = [];

  for (const item of input) {
    // 第 4 步优先于优先级：sticky 永久全文
    if (item.sticky) {
      kept.push(item);
      continue;
    }
    if (item.priority === 'P3') {
      skippedChatter += 1;
      continue;
    }
    if (item.priority === 'P2') {
      kept.push({ ...item, text: summarizeP2(item.text) });
      continue;
    }
    kept.push(item);
  }

  // 只保留最近 chatMaxItems 条（保尾部：近的更重要）
  const max = Math.max(1, cfg.chatMaxItems);
  const dropped = Math.max(0, kept.length - max);
  const tail = dropped > 0 ? kept.slice(dropped) : kept;
  return { items: tail, skippedChatter, dropped };
}

/** XML 属性转义 */
function esc(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** XML 正文转义（防止正文里的 `</chat_injection>` 提前闭合边界） */
function escText(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 渲染尾部注入块（格式固定，见设计 §6.7）。
 *
 * ```xml
 * <chat_injection priority="P1" from="leader" thread="group--dev-team" at="turn:7">
 *   <msg id="m_123" ts="1767220222000" mentions="agent-1">
 *     建议保留旧签名，新增兼容层
 *   </msg>
 * </chat_injection>
 * ```
 */
export function renderChatInjection(
  items: readonly ChatInjectionItem[],
  meta: ChatInjectionMeta,
  opts: {
    readonly skippedChatter?: number;
    readonly dropped?: number;
    readonly maxChars?: number;
  } = {},
): string {
  if (items.length === 0) return '';
  const maxChars = opts.maxChars ?? DEFAULT_CONTEXT_BUDGET.digestMaxChars;

  const head: string[] = [];
  head.push(
    `<chat_injection priority="${esc(meta.priority)}" from="${esc(meta.from)}" thread="${esc(meta.threadKey)}" at="turn:${meta.turn}">`,
  );
  if ((opts.skippedChatter ?? 0) > 0) {
    head.push(`  <!-- （${opts.skippedChatter} 条闲聊已略过） -->`);
  }
  if ((opts.dropped ?? 0) > 0) {
    head.push(`  <!-- （另有 ${opts.dropped} 条较早消息因预算被省略） -->`);
  }

  const FOOTER = '</chat_injection>';
  const closing = `  <!-- （另 ${'${omitted}'} 条消息因预算未展开） -->`;

  // 逐条累加：超预算就整条丢弃（**不按字符切**，否则会产出半截 <msg>）。
  // 例外：第一条就超 → 仅截断它的**正文**，保证至少有一条消息且 XML 仍然完整。
  const body: string[] = [];
  let omitted = 0;
  let size = head.join('\n').length + FOOTER.length + 8;

  const renderMsg = (item: ChatInjectionItem, text: string): string => {
    const mentions = item.mentions && item.mentions.length > 0
      ? ` mentions="${esc(item.mentions.join(','))}"`
      : '';
    return [
      `  <msg id="${esc(item.messageId)}" ts="${item.ts}" from="${esc(item.from)}"${mentions}>`,
      `    ${escText(text)}`,
      '  </msg>',
    ].join('\n');
  };

  for (const item of items) {
    let block = renderMsg(item, item.text);
    if (size + block.length + 1 > maxChars) {
      if (body.length > 0) {
        omitted += 1;
        continue;
      }
      // 单条就超预算：按正文截断，保留完整 XML 结构
      const overflow = size + block.length + 1 - maxChars;
      const keep = Math.max(0, item.text.length - overflow - 1);
      block = renderMsg(item, keep > 0 ? `${item.text.slice(0, keep)}…` : '（正文过长已省略）');
    }
    body.push(block);
    size += block.length + 1;
  }

  const lines = [...head, ...body];
  if (omitted > 0) {
    lines.push(closing.replace('${omitted}', String(omitted)));
  }
  lines.push(FOOTER);
  return lines.join('\n');
}

/**
 * 预算打包（设计 §6.7 的 `pack()`）。
 *
 * @param work  工作消息 —— **原样返回**（压缩归 `ContextManager`，见文件头说明）
 * @param chat  聊天消息
 * @param budget 本轮可用 token 预算（仅用于计算 chat 条数上限，不做 token 级切分）
 */
export class ContextBudgeter {
  constructor(private readonly cfg: ContextBudgetConfig = DEFAULT_CONTEXT_BUDGET) {}

  pack<T>(input: {
    readonly work: readonly T[];
    readonly chat: readonly ChatInjectionItem[];
    readonly budget: number;
    readonly meta: ChatInjectionMeta;
  }): { messages: readonly T[]; injection: string | null; dropped: number } {
    void input.budget; // token 级切分由 ContextManager 负责，这里只按条数封顶
    const compressed = compressChatItems(input.chat, this.cfg);
    if (compressed.items.length === 0) {
      return { messages: input.work, injection: null, dropped: compressed.dropped };
    }
    const injection = renderChatInjection(compressed.items, input.meta, {
      skippedChatter: compressed.skippedChatter,
      dropped: compressed.dropped,
      maxChars: this.cfg.digestMaxChars,
    });
    return { messages: input.work, injection, dropped: compressed.dropped };
  }
}
