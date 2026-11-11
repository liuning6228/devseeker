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
  /**
   * v2.6 · 中断点进度。旧标记没有该字段，解析时保持缺省（不写键），
   * 因此 `toEqual` 型断言与历史数据都不会被影响。
   */
  readonly progress?: InflightProgress;
}

/**
 * 中断点进度（v2.6 · 可续跑）。
 *
 * 为什么需要：只有 `userInputHead` 时，用户点「继续」也只能看到一句
 * 「上次在做 X」，模型更不知道已经走到第几轮、改过哪些文件，于是要么
 * 从头重做、要么重复改同一批文件。这里把「走到哪」的最小充分信息记下来，
 * 供重启后的续跑指令使用（不参与任何权限/安全判断，纯提示数据）。
 */
export interface InflightProgress {
  /** 中断时已完成的轮次（1-based） */
  readonly lastTurn: number;
  /** 最后一条 assistant 文本摘录（单行） */
  readonly lastAssistantHead: string;
  /** 本轮已改过的文件（照原样保留，仅展示用，不做路径归一） */
  readonly editedFiles: readonly string[];
  /** 中断时累计的工具调用次数 */
  readonly toolCalls: number;
}

/** assistant 摘录上限（字符） */
export const INFLIGHT_ASSISTANT_HEAD_MAX = 160;

/** 记录的文件数上限，防止长任务把 meta 撑大 */
export const INFLIGHT_FILES_MAX = 8;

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
    ...(task.progress ? { progress: task.progress } : {}),
  });
}

/**
 * 构造进度快照（纯函数，便于单测）。
 *
 * 所有字段都做了裁剪与钳制：meta 表是每轮都要覆盖写的热点，
 * 不能让一次超长 assistant 输出把标记撑成几十 KB。
 */
export function buildInflightProgress(input: {
  readonly lastTurn: number;
  readonly assistantText: string | null | undefined;
  readonly editedFiles: readonly string[] | null | undefined;
  readonly toolCalls: number;
}): InflightProgress {
  const turn = Number.isFinite(input.lastTurn) ? Math.max(0, Math.floor(input.lastTurn)) : 0;
  const calls = Number.isFinite(input.toolCalls) ? Math.max(0, Math.floor(input.toolCalls)) : 0;
  const files = (input.editedFiles ?? []).filter((f) => typeof f === 'string' && f.trim().length > 0);
  return {
    lastTurn: turn,
    lastAssistantHead: makeInflightHead(input.assistantText).slice(0, INFLIGHT_ASSISTANT_HEAD_MAX),
    editedFiles: files.slice(0, INFLIGHT_FILES_MAX),
    toolCalls: calls,
  };
}

/** 在保留原有字段的前提下附加进度（不改入参） */
export function withInflightProgress(
  task: InflightTask,
  progress: InflightProgress,
): InflightTask {
  return { ...task, progress };
}

/** 解析进度的宽松实现：任何字段不合法就整体丢弃，不让半条记录污染文案 */
export function parseInflightProgress(raw: unknown): InflightProgress | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const lastTurn = typeof o.lastTurn === 'number' && Number.isFinite(o.lastTurn) ? o.lastTurn : NaN;
  if (!Number.isFinite(lastTurn)) return undefined;
  const toolCalls = typeof o.toolCalls === 'number' && Number.isFinite(o.toolCalls) ? o.toolCalls : 0;
  const editedFiles = Array.isArray(o.editedFiles)
    ? o.editedFiles.filter((f): f is string => typeof f === 'string').slice(0, INFLIGHT_FILES_MAX)
    : [];
  return {
    lastTurn: Math.max(0, Math.floor(lastTurn)),
    lastAssistantHead: typeof o.lastAssistantHead === 'string'
      ? o.lastAssistantHead.slice(0, INFLIGHT_ASSISTANT_HEAD_MAX)
      : '',
    editedFiles,
    toolCalls: Math.max(0, Math.floor(toolCalls)),
  };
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
  const progress = parseInflightProgress(o.progress);
  return {
    sessionId,
    taskId: typeof o.taskId === 'string' ? o.taskId : '',
    startedAt,
    userInputHead: typeof o.userInputHead === 'string' ? o.userInputHead : '',
    ...(progress ? { progress } : {}),
  };
}

/** 把进度压成一句人类可读的位置描述（无进度时返回空串） */
export function formatInflightProgress(progress: InflightProgress | undefined): string {
  if (!progress) return '';
  const parts: string[] = [];
  if (progress.lastTurn > 0) parts.push(`第 ${progress.lastTurn} 轮`);
  if (progress.toolCalls > 0) parts.push(`${progress.toolCalls} 次工具调用`);
  if (progress.editedFiles.length > 0) parts.push(`改了 ${progress.editedFiles.length} 个文件`);
  return parts.length > 0 ? `（${parts.join('，')}）` : '';
}

/**
 * 续跑指令（v2.6）。
 *
 * 这是一条 user 消息，进入历史后模型就能看到「上次在哪被打断、已经改过什么」。
 * 措辞刻意强调「先自查再继续」：中断点可能落在写文件/跑测试的中途，
 * 磁盘状态与历史记录未必一致，盲信历史会二次破坏。
 */
export function buildResumePrompt(task: InflightTask, extraNote?: string): string {
  const p = task.progress;
  const lines = [
    '（系统）上一次任务在运行中途被中断，请接着中断前的状态继续，不要从头重做。',
    task.userInputHead ? `原任务：${task.userInputHead}` : '',
    p && p.lastTurn > 0 ? `中断位置：第 ${p.lastTurn} 轮，已执行 ${p.toolCalls} 次工具调用。` : '',
    p?.lastAssistantHead ? `中断前最后一句：「${p.lastAssistantHead}」` : '',
    p && p.editedFiles.length > 0
      ? `本轮已改文件：${p.editedFiles.join('、')}（不要重复改，除非需要修正）`
      : '',
    (extraNote ?? '').trim(),
    '请先自查当前工作区状态（读关键文件 / 看已有 diff），确认哪些已完成、哪些还没做，再继续推进。',
    '如果中断发生在写文件或跑测试的过程中，先验证那一步的结果。',
  ].filter((l) => l.length > 0);
  return lines.join('\n');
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
  const at = formatInflightProgress(task.progress);
  return `上次的任务被中断了${at}：${head}。要从断点继续吗？`;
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
