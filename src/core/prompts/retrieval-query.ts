/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M4-A1 · 检索查询改写（D4 修复）
 *
 * 背景：此前检索提示只用「当前轮原始用户文本」（`userQuery: userInput`），
 * 跟进轮（"继续" / "这个也改一下" / "再补个测试"）时提示退化为无实义短句，
 * `code_hints` / `knowledge_hints` / `memory_tree` / prefetch 全部命中噪声。
 *
 * 本模块把「最近若干轮 user 意图」与当前轮拼接成检索查询，让检索在多轮
 * 场景下仍能命中相关上下文；纯函数、零依赖，便于白盒单测。
 */

import type { Message } from '../../providers/types.js';

export interface RetrievalQueryOptions {
  /** 最多回顾的历史 user 轮数（默认 3） */
  maxTurns?: number;
  /** 每条历史 user 文本的最大字符数（默认 300） */
  perTurnChars?: number;
}

/** 从消息 content 中提取纯文本（兼容 string / ContentPart[] / null） */
function extractText(content: Message['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p.type === 'text')
      .map((p) => (p as { text: string }).text)
      .join('\n');
  }
  return '';
}

/**
 * 构建检索查询：当前轮文本 + 最近 N 条 user 历史（由近及远，去重、截断）。
 * - 首轮（无历史）：返回 `userInput` 原值，行为与旧实现一致。
 * - 有历史：历史文本在前、当前轮在最后，按 "\n" 拼接。
 */
export function buildRetrievalQuery(
  priorMessages: readonly Message[] | undefined,
  userInput: string,
  opts: RetrievalQueryOptions = {},
): string {
  const maxTurns = opts.maxTurns ?? 3;
  const perTurnChars = opts.perTurnChars ?? 300;
  const current = userInput.trim();
  if (!priorMessages || priorMessages.length === 0 || maxTurns <= 0) return userInput;

  const parts: string[] = [];
  const seen = new Set<string>();
  for (let i = priorMessages.length - 1; i >= 0 && parts.length < maxTurns; i--) {
    const m = priorMessages[i];
    if (!m || m.role !== 'user') continue;
    const text = extractText(m.content).trim();
    if (!text) continue;
    const truncated = text.length > perTurnChars ? text.slice(0, perTurnChars) : text;
    const key = truncated.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(truncated);
  }

  if (parts.length === 0) return userInput;
  // 历史由近及远，反转后为「较早 → 较近」，再追加当前轮
  return [...parts.reverse(), current].filter((s) => s.length > 0).join('\n');
}