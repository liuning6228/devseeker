/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M4-B2 · 统一 token 估算（D6 修复 · 单一事实源）
 *
 * 背景：此前存在两套互相打架的估算账本 ——
 *   - `ContextManager.estimateTokens`：CJK 感知，但把**不上行**的 `reasoningContent`
 *     也计入 → 开启 thinking 后高估、提前触发压缩、切掉真实内容；
 *   - `Provider.countTokens`：`length/4`、非 CJK 感知 → 中文被低估约 2×，
 *     且它单独驱动 90% 溢出安全帽 → 护栏可能不触发。
 *
 * 本模块作为唯一实现，供 ContextManager / Provider / TaskLoop 共用。
 *
 * 约定：
 * - 按内容组成的 CJK 占比动态估算：中文 ≈2 字符/token，英文/代码 ≈4。
 * - **不计入 `reasoningContent`**：思维链不随请求上行，计入即高估。
 * - 传入 `charsPerToken` 时退回“总字符 / 固定系数”的旧算法（保留兼容与回滚）。
 */

import type { Message, ToolSchema } from '../../providers/types.js';

/** CJK 字符判定（中日韩统一表意文字 + 假名 + 全角标点） */
const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/**
 * 按内容组成的 token 估算：
 * 中文 ≈ 2 字符/token，英文/代码 ≈ 4 字符/token（旧版统一 /3.5 对中文低估近一倍）。
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) cjk++;
  }
  const other = text.length - cjk;
  return cjk / 2 + other / 4;
}

/**
 * 估算消息的 token 数。
 *
 * - 不传 `charsPerToken`：按 CJK 占比动态估算（推荐，默认路径）
 * - 传 `charsPerToken`：退回“总字符数 / 系数”的旧算法（保留兼容）
 */
export function estimateTokens(messages: readonly Message[], charsPerToken?: number): number {
  let totalChars = 0;
  let dynamic = 0;
  const fixed = typeof charsPerToken === 'number' && charsPerToken > 0 ? charsPerToken : undefined;

  for (const msg of messages) {
    totalChars += 4; // role + formatting overhead
    if (typeof msg.content === 'string') {
      totalChars += msg.content.length;
      if (!fixed) dynamic += estimateTextTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text') {
          totalChars += part.text.length;
          if (!fixed) dynamic += estimateTextTokens(part.text);
        } else if (part.type === 'image_url') {
          totalChars += 85; // low-detail image ≈ 85 tokens
          if (!fixed) dynamic += 85 * 3.5;
        }
      }
    }
    if (msg.toolCalls) {
      for (const tc of msg.toolCalls) {
        const argsLen = (tc.name?.length ?? 0) + (tc.argsRaw?.length ?? 0) + 8;
        totalChars += argsLen;
        if (!fixed) dynamic += estimateTextTokens(tc.argsRaw ?? '') + (tc.name?.length ?? 0) / 4 + 2;
      }
    }
    // 注：`reasoningContent` 不上行，故意不计入（M4-B2 · D6）
  }

  if (fixed) return Math.ceil(totalChars / fixed);
  // 每条消息 4 字符的格式开销换算成 token（英文口径 /4）
  const overheadTokens = messages.length * 1;
  return Math.ceil(dynamic + overheadTokens);
}

/** 工具 schema 也随请求上行，校准/预算时必须计入。 */
export function estimateToolSchemaTokens(tools?: readonly ToolSchema[]): number {
  if (!tools || tools.length === 0) return 0;
  return Math.ceil(estimateTextTokens(JSON.stringify(tools)));
}

/** 一次请求的 prompt 估算：消息 + tool schema。 */
export function estimateRequestTokens(
  messages: readonly Message[],
  tools?: readonly ToolSchema[],
): number {
  return estimateTokens(messages) + estimateToolSchemaTokens(tools);
}