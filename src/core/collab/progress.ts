/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 进度上报（FR-7）—— 只 5 个字段，**由主智能体总结**，不是数据聚合。
 *
 * ## 为什么这么简单
 *
 * 早期设计里有阶段树、阻塞区、逐 agent 状态行。用户的反馈是：
 * 「整体进度只需要显示进度即可」「进度不是各个子agent结果，而是主agent
 * 根据各个子agent的开发进度总结的」「不需要实时更新，只要在子agent的
 * 关键节点更新即可」。
 *
 * 所以这里只有：百分比 + 一句话 + 更新时间。
 *
 * ## 允许回退
 *
 * `percent` 可以下降（发现新问题、方案变更）。**不做单调递增断言** ——
 * 强行单调会让进度失去意义（明明退回去了还显示 80%）。
 */

/** 进度变动原因（决定是否值得推送） */
export type ProgressReason =
  | 'phase_change'
  | 'agent_done'
  | 'agent_blocked'
  | 'plan_change'
  | 'manual';

/** 进度快照（5 字段，持久化到 `progress_snapshots` 或内存） */
export interface ProgressReport {
  readonly sessionId: string;
  readonly teamId: string;
  /** 0–100，允许回退 */
  readonly percent: number;
  /** 一句话，主智能体生成；不超过 60 字 */
  readonly summary: string;
  readonly updatedAt: number;
  readonly reason?: ProgressReason;
}

/** 把任意输入夹到 0–100 的整数 */
export function clampPercent(n: unknown): number {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(100, Math.max(0, Math.round(v)));
}

/** 摘要长度上限 */
export const PROGRESS_SUMMARY_MAX = 60;

/** 截断过长摘要（不报错，直接截） */
export function trimSummary(text: string): string {
  const oneLine = (text ?? '').replace(/\s+/g, ' ').trim();
  return oneLine.length <= PROGRESS_SUMMARY_MAX
    ? oneLine
    : `${oneLine.slice(0, PROGRESS_SUMMARY_MAX)}…`;
}

/** 触发推送的最小百分比变化 */
export const PROGRESS_MIN_DELTA = 5;

/** 触发推送的最小时间间隔（ms）—— 关键节点不受此限 */
export const PROGRESS_MIN_INTERVAL_MS = 30_000;

/**
 * 是否应该推送这次进度更新。
 *
 * 规则（优先级从高到低）：
 * 1. 首次（无 previous）→ 推
 * 2. 阶段变化 / 计划变化 / 阻塞 → 推（关键节点，无视节流）
 * 3. 摘要变化 → 推
 * 4. 百分比变化 ≥ 5 且距上次 ≥ 30s → 推
 * 5. 其余不推
 */
export function shouldPublish(
  previous: ProgressReport | undefined,
  next: ProgressReport,
): boolean {
  if (!previous) return true;

  // 关键节点：无视节流
  if (next.reason === 'phase_change' || next.reason === 'plan_change' || next.reason === 'agent_blocked') {
    return true;
  }

  // 摘要变了就值得告诉用户
  if (next.summary !== previous.summary) return true;

  // 小步前进按「幅度 + 时间」节流
  const delta = Math.abs(next.percent - previous.percent);
  if (delta >= PROGRESS_MIN_DELTA) return true;

  if (delta > 0 && next.updatedAt - previous.updatedAt >= PROGRESS_MIN_INTERVAL_MS) {
    return true;
  }

  return false;
}

/**
 * 生成给用户看的一行文案，如 `45% · 支付通道已完成，正在联调`。
 *
 * 为什么把百分比和摘要放一行：UI 上它们是同一块信息，分开排版会显得空。
 */
export function formatProgress(report: ProgressReport): string {
  return `${clampPercent(report.percent)}% · ${trimSummary(report.summary)}`;
}
