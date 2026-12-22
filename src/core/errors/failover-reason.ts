/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * FailoverReason —— 错误分类路由
 *
 * 用于精准路由降级策略（含 v3.9.3 任务级终止 `task_stopped`）：
 * - rate_limit / timeout / overloaded → 降级到下一 Level
 * - context_overflow → 同级压缩重试
 * - billing / auth → 不降级（跨级大概率也失败）
 * - stream_broken → 同级重推
 * - format → 不降级（消息格式错误，换模型也没用）
 * - aborted → 不降级（用户主动中止，重启任务违背用户意图）
 *
 * 来源：6 项目 8 维度对比分析 +   failover-error.ts 9 种分类
 */

export type FailoverReason =
  | 'rate_limit'       // 429 / too many requests (temporary)
  | 'daily_quota'      // 429 / daily quota exhausted (not retryable)
  | 'timeout'          // ECONNRESET / EPIPE / ETIMEDOUT 等 11 种 socket 错误
  | 'overloaded'       // 529 / server overloaded
  | 'billing'          // 402 / insufficient quota
  | 'auth'             // 401 / 403 / invalid/expired key
  | 'format'           // 400 / bad request (消息格式错误)
  | 'stream_broken'    // SSE 中间断连
  | 'context_overflow' // context length exceeded
  | 'model_not_found'  // 404 / model not found
  | 'task_stopped'     // v3.9.3 · 任务级收敛/预算/轮次上限终止 —— 换模型重跑必然再次命中
  | 'aborted';         // 用户主动中止（Stop 按钮）——绝不可 fallback 重启

/** FailoverReason → 降级策略映射 */
export type FallbackStrategy =
  | 'next_level'      // 降级到下一 Level
  | 'same_level_retry' // 同级重试（不降级）
  | 'no_fallback';     // 不降级（跨级大概率也失败）

/** FailoverReason → 降级策略 */
export const FAILOVER_STRATEGY: Record<FailoverReason, FallbackStrategy> = {
  rate_limit: 'next_level',
  daily_quota: 'next_level',    // 每日配额耗尽，不重试直接降级
  timeout: 'next_level',
  overloaded: 'next_level',
  billing: 'no_fallback',
  auth: 'no_fallback',
  format: 'no_fallback',
  stream_broken: 'same_level_retry',
  context_overflow: 'same_level_retry',
  model_not_found: 'next_level',
  task_stopped: 'no_fallback',  // 任务已按本地收敛/预算终止，降级重跑是纯浪费
  aborted: 'no_fallback',       // 用户主动中止：任何重启都是错误行为
};

/** 从 ErrorCode 字符串推断 FailoverReason */
export function classifyErrorCode(code: string): FailoverReason {
  // 用户主动中止优先判定：绝不可落到下面的兜底 timeout 分支导致 fallback 重启任务。
  // 精确匹配 'LOOP.ABORTED' 而非 'ABORTED'，避免误伤 socket 错误 ECONNABORTED。
  if (code.includes('LOOP.ABORTED')) return 'aborted';
  if (code.includes('DAILY_QUOTA_EXCEEDED')) return 'daily_quota';
  if (code.includes('RATE_LIMITED')) return 'rate_limit';
  if (code.includes('NET.TIMEOUT') || code.includes('NET.UNREACHABLE')) return 'timeout';
  if (code.includes('SERVER_OVERLOADED') || code.includes('NET.OVERLOADED')) return 'overloaded';
  if (code.includes('SERVER_5XX')) return 'overloaded'; // 5xx 统一归为 overloaded
  if (code.includes('BILLING') || code.includes('INSUFFICIENT_QUOTA')) return 'billing';
  if (code.includes('AUTH') || code.includes('INVALID_API_KEY') || code.includes('EXPIRED') || code.includes('SESSION_EXPIRED')) return 'auth';
  if (code.includes('REQUEST.PAYLOAD') || code.includes('REQUEST.TOO_LARGE')) return 'format';
  if (code.includes('BAD_REQUEST')) return 'format';
  if (code.includes('STREAM.BROKEN') || code.includes('STREAM_BROKEN')) return 'stream_broken';
  if (code.includes('CONTEXT_OVERFLOW')) return 'context_overflow';
  if (code.includes('MODEL_NOT_FOUND') || code.includes('NOT_FOUND')) return 'model_not_found';
  // v3.9.3 · 任务级终止（无进展收敛/预算/轮次上限）不可跨 Level 重跑：
  // 旧实现落到兜底 timeout → next_level，导致同一任务在 L1/L2/L3 各空转 25 轮。
  if (
    code.includes('TASK.NO_PROGRESS')
    || code.includes('TASK.BUDGET.EXCEEDED')
    || code.includes('TASK.LOOP.INFINITE')
  ) {
    return 'task_stopped';
  }
  // 兜底：未知错误视为 timeout（可重试）
  return 'timeout';
}

/** 11 种 Socket 错误码（对齐   failover-error.ts） */
export const SOCKET_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETRESET',
  'EPIPE',
  'EAI_AGAIN',
]);

/** 检查错误是否为 socket 层错误 */
export function isSocketError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as Record<string, unknown>;
  const code = (err as any).code ?? (err as any).cause?.code;
  return typeof code === 'string' && SOCKET_ERROR_CODES.has(code);
}

/** 从 socket 错误获取 FailoverReason（统一归为 timeout） */
export function classifySocketError(_error: unknown): FailoverReason {
  return 'timeout';
}
