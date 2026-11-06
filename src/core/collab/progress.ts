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
 *
 * ## 为什么需要落库
 *
 * 设计 §6.11 要求 `appendProgressSnapshot(report)` 落库，供重启恢复。
 * 不落库的话，宿主重启后进度区会退回空白，用户不知道团队干到哪了。
 * 实现上不新建表，复用 `meta` 表的键 `progress.<teamId>`（零 schema 变更）。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import { deleteMetaString, getMetaString, setMetaString } from '../storage/sqlite-db.js';

/** 进度变动原因（决定是否值得推送） */
export type ProgressReason =
  /** 任务开始（设计 §6.11：开始/结束都要更新） */
  | 'started'
  /** 任务结束 */
  | 'finished'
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

/** 关键节点：无视节流直接推送（设计 §6.11 的「更新触发」表） */
const KEY_NODE_REASONS: ReadonlySet<ProgressReason> = new Set([
  'started',
  'finished',
  'phase_change',
  'plan_change',
  'agent_blocked',
]);

/**
 * 是否应该推送这次进度更新。
 *
 * 规则（优先级从高到低）：
 * 1. 首次（无 previous）→ 推
 * 2. 关键节点（开始/结束/阶段/计划/阻塞）→ 推（无视节流）
 * 3. 摘要变化 → 推
 * 4. 百分比变化 ≥ 5 → 推；小于 5 则需距上次 ≥ 30s
 * 5. 其余不推
 */
export function shouldPublish(
  previous: ProgressReport | undefined,
  next: ProgressReport,
): boolean {
  if (!previous) return true;

  // 关键节点：无视节流
  if (next.reason && KEY_NODE_REASONS.has(next.reason)) {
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

// ─────────── 持久化（复用 meta 表，零 schema 变更） ───────────

/** meta 键前缀：`progress.<teamId>` */
export const PROGRESS_META_PREFIX = 'progress.';

/** 拼 meta 键 */
export function progressMetaKey(teamId: string): string {
  return `${PROGRESS_META_PREFIX}${teamId}`;
}

/** 序列化（字段白名单，避免把内部字段写盘） */
export function serializeProgressReport(report: ProgressReport): string {
  return JSON.stringify({
    sessionId: report.sessionId,
    teamId: report.teamId,
    percent: clampPercent(report.percent),
    summary: trimSummary(report.summary),
    updatedAt: report.updatedAt,
    ...(report.reason ? { reason: report.reason } : {}),
  });
}

/**
 * 反序列化：字段不合法就返回 `undefined`（宁可当成没有，也不要拿半条数据填 UI）。
 *
 * 单独导出是为了让单测不依赖 sqlite。
 */
export function parseProgressReport(
  raw: string | null | undefined,
): ProgressReport | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const o = parsed as Record<string, unknown>;
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId : '';
  const teamId = typeof o.teamId === 'string' ? o.teamId : '';
  const summary = typeof o.summary === 'string' ? o.summary : '';
  const updatedAt = typeof o.updatedAt === 'number' ? o.updatedAt : NaN;
  if (!sessionId || !teamId || !summary.trim() || !Number.isFinite(updatedAt)) return undefined;
  return {
    sessionId,
    teamId,
    percent: clampPercent(o.percent),
    summary: trimSummary(summary),
    updatedAt,
    ...(typeof o.reason === 'string' ? { reason: o.reason as ProgressReason } : {}),
  };
}

/** 落库（覆盖写） */
export function saveProgressSnapshot(db: SqliteDatabaseLike, report: ProgressReport): void {
  setMetaString(db, progressMetaKey(report.teamId), serializeProgressReport(report));
}

/** 读回；会话不匹配视为无效（防止把别的会话的进度贴到当前团队） */
export function readProgressSnapshot(
  db: SqliteDatabaseLike,
  teamId: string,
  sessionId: string,
): ProgressReport | undefined {
  const parsed = parseProgressReport(getMetaString(db, progressMetaKey(teamId)));
  if (!parsed) return undefined;
  return parsed.sessionId === sessionId ? parsed : undefined;
}

/** 删单个团队的进度 */
export function clearProgressSnapshot(db: SqliteDatabaseLike, teamId: string): void {
  deleteMetaString(db, progressMetaKey(teamId));
}

/** 清空全部进度快照（「清除所有会话历史」时用） */
export function clearAllProgressSnapshots(db: SqliteDatabaseLike): number {
  const rows = db
    .prepare(`SELECT key FROM meta WHERE key LIKE ?`)
    .all(`${PROGRESS_META_PREFIX}%`) as Array<{ key: string }>;
  for (const r of rows) deleteMetaString(db, r.key);
  return rows.length;
}
