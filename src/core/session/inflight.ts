/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 在飞任务标记（v2.1 · 重启恢复）
 *
 * ## 解决什么问题
 *
 * `persistCurrentSession()` 的唯一调用点是 `runWithProvider` 的 `finally`
 * （`panel.ts`），也就是说**只有任务收尾才落库**。扩展宿主被 kill、VS Code
 * 崩溃、断电时，本轮已产生的全部消息直接消失，而且用户下次打开时
 * 没有任何提示——不知道自己上次被打断过。
 *
 * 本模块只做两件事：
 * 1. 任务开始时把一个极小的标记写进 `meta` 表（不新建表）；
 * 2. 启动时读回来，判断是否值得提示用户。
 *
 * ## 三条纪律
 *
 * - **只提示，不自动续跑**：与 `tryRestoreLatestSession()` 的既有产品决策
 *   一致（「用户需要手动点击历史会话才能恢复内容」）。自动续跑还会重复
 *   副作用、白烧 token。
 * - **不注册定时器**：契约 C6（`mention-obligation.ts` 已明令）。
 * - **陈旧即静默清除**：超过 TTL 或会话已被删除，直接删标记，不打扰用户。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import {
  deleteMetaString,
  getMetaString,
  setMetaString,
} from '../storage/sqlite-db.js';

/** meta 表中的键名（单面板同一时刻只有一个任务，见 `startTask`） */
export const INFLIGHT_TASK_KEY = 'inflight.task';

/** 标记的存活上限：超过即视为陈旧，静默清除 */
export const INFLIGHT_TTL_MS = 24 * 60 * 60 * 1000;

/** 用户输入摘录上限（字符） */
export const INFLIGHT_HEAD_MAX = 200;

export interface InflightTask {
  readonly sessionId: string;
  readonly taskId: string;
  readonly startedAt: number;
  /** 用户输入摘录，仅用于提示文案，不参与恢复 */
  readonly userInputHead: string;
}

/** 把用户输入压成单行摘录 */
export function makeInflightHead(userInput: string | null | undefined): string {
  const oneLine = (userInput ?? '').replace(/\s+/g, ' ').trim();
  return oneLine.length <= INFLIGHT_HEAD_MAX
    ? oneLine
    : `${oneLine.slice(0, INFLIGHT_HEAD_MAX)}…`;
}

/**
 * 构造标记。
 *
 * `sessionId` / `taskId` 为空时返回 `undefined` —— 没有会话归属的标记
 * 无法被恢复，写进去只会制造脏数据。
 */
export function buildInflightTask(input: {
  readonly sessionId: string | undefined;
  readonly taskId: string | undefined;
  readonly userInput: string | null | undefined;
  readonly now: number;
}): InflightTask | undefined {
  const sessionId = (input.sessionId ?? '').trim();
  if (!sessionId) return undefined;
  return {
    sessionId,
    taskId: (input.taskId ?? '').trim(),
    startedAt: input.now,
    userInputHead: makeInflightHead(input.userInput),
  };
}

export function serializeInflightTask(task: InflightTask): string {
  return JSON.stringify({
    sessionId: task.sessionId,
    taskId: task.taskId,
    startedAt: task.startedAt,
    userInputHead: task.userInputHead,
  });
}

/**
 * 解析标记。
 *
 * 任何字段不合法 → 返回 `undefined`（宁可当没有，也不要拿半条记录去提示用户）。
 * 单独导出是为了让单测不依赖 sqlite。
 */
export function parseInflightTask(raw: string | null | undefined): InflightTask | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const o = parsed as Record<string, unknown>;
  const sessionId = typeof o.sessionId === 'string' ? o.sessionId.trim() : '';
  const startedAt = typeof o.startedAt === 'number' ? o.startedAt : NaN;
  if (!sessionId || !Number.isFinite(startedAt)) return undefined;
  return {
    sessionId,
    taskId: typeof o.taskId === 'string' ? o.taskId : '',
    startedAt,
    userInputHead: typeof o.userInputHead === 'string' ? o.userInputHead : '',
  };
}

/** 是否已超过存活上限 */
export function isInflightStale(task: InflightTask, now: number): boolean {
  if (!Number.isFinite(task.startedAt)) return true;
  const age = now - task.startedAt;
  // 未来时间戳（时钟回拨）也按陈旧处理，避免永远提示
  return age > INFLIGHT_TTL_MS || age < 0;
}

/**
 * 是否应该提示用户。
 *
 * 三个条件全部满足才提示：标记存在、未过期、会话仍然存在。
 */
export function shouldPromptInflight(
  task: InflightTask | undefined,
  opts: {
    readonly now: number;
    readonly sessionExists: (sessionId: string) => boolean;
  },
): boolean {
  if (!task) return false;
  if (isInflightStale(task, opts.now)) return false;
  return opts.sessionExists(task.sessionId);
}

/** 提示文案（单条字符串，便于直接喂给 showWarningMessage） */
export function inflightPromptMessage(task: InflightTask): string {
  const head = task.userInputHead ? `「${task.userInputHead}」` : '（无输入摘录）';
  return `上次的任务被中断了：${head}。需要打开那个会话看看吗？`;
}

// ─────────── DB 读写（薄封装，逻辑全在上面） ───────────

export function writeInflightTask(db: SqliteDatabaseLike, task: InflightTask): void {
  setMetaString(db, INFLIGHT_TASK_KEY, serializeInflightTask(task));
}

export function readInflightTask(db: SqliteDatabaseLike): InflightTask | undefined {
  return parseInflightTask(getMetaString(db, INFLIGHT_TASK_KEY));
}

export function clearInflightTask(db: SqliteDatabaseLike): void {
  deleteMetaString(db, INFLIGHT_TASK_KEY);
}
