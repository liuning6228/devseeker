/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * MemberTaskStore（v2.8.6）
 *
 * 常驻成员的任务队列持久化（`member_tasks`，schema v8）。
 *
 * 为什么要落库（对齐 deepseek-harness 的 jobs/jobs-local）：
 * - 扩展重载/崩溃后，已入队未执行的任务不能凭空消失；
 * - 执行中的任务在重载后无法继续，必须回退为 queued 由成员重新领取；
 * - 任务生命周期（queued/running/done/failed/cancelled）可审计。
 *
 * 本类只做数据存取，不感知运行时；所有方法同步（SQLite 原生驱动）。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import { deleteMetaString, getMetaString, setMetaString } from '../storage/sqlite-db.js';
import type { Message } from '../../providers/types.js';
import { validateTaskDependencies } from './task-graph.js';

/** 成员上下文的 meta 键前缀（`member_context.<agentId>`）。 */
const CONTEXT_KEY_PREFIX = 'member_context.';
/** 成员创建时描述快照的 meta 键前缀（`member_descriptor.<agentId>`）。 */
const DESCRIPTOR_KEY_PREFIX = 'member_descriptor.';
/** 单个成员上下文的最大序列化字节数（超出按「用户轮次」丢弃最旧段）。 */
export const MEMBER_CONTEXT_MAX_BYTES = 512 * 1024;
/** 最多保留的消息条数。 */
export const MEMBER_CONTEXT_MAX_MESSAGES = 80;
/** 单条消息内容上限（防止一次巨大工具输出撑爆上下文）。 */
const MESSAGE_CONTENT_MAX = 20_000;
const TOOL_ARGS_MAX = 8_000;

export type MemberTaskState =
  | 'queued'
  | 'running'
  | 'waiting_clarification'
  | 'done'
  | 'in_review'
  | 'accepted'
  | 'changes_requested'
  | 'failed'
  | 'cancelled';

/** v3.1.0 · 评审结论（reviewer 写回任务板）。 */
export interface TaskReview {
  readonly verdict: 'approved' | 'changes_requested';
  readonly findings: readonly string[];
  readonly reviewerId: string;
  readonly reviewerName: string;
  readonly reviewedAt: number;
  readonly files?: readonly string[];
  readonly tests?: readonly string[];
}

export interface MemberTaskInput {
  readonly taskId: string;
  readonly sessionId: string;
  readonly teamId: string;
  readonly agentId: string;
  readonly memberName: string;
  readonly kind: 'assign' | 'message';
  readonly prompt: string;
  readonly createdAt: number;
  /** 依赖的任务 id；依赖未完成时任务保持 queued 但不执行。 */
  readonly blockedBy?: readonly string[];
  /** 任务契约（workstreamId/acceptance/interfaces/testCommand 等）。 */
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface MemberTaskRow {
  taskId: string;
  sessionId: string;
  teamId: string;
  agentId: string;
  memberName: string;
  kind: 'assign' | 'message';
  prompt: string;
  state: MemberTaskState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  resultOk?: boolean;
  resultSummary?: string;
  error?: string;
  blockedBy: string[];
  revision: number;
  meta: Record<string, unknown>;
  review?: TaskReview;
}

/**
 * 成员创建时的描述快照（v2.10.0）。
 *
 * 恢复时用它回答“这个成员当初以什么身份/模型/作用域创建”，
 * 不必从当前 AGENT.md 反推（AGENT.md 可能已被改写）。
 */
export interface MemberDescriptor {
  readonly agentId: string;
  readonly agentName: string;
  readonly memberName: string;
  readonly role: string;
  readonly scope: readonly string[];
  readonly providerId?: string;
  readonly maxTurns?: number;
  readonly promptLength?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface RawRow {
  task_id: string;
  session_id: string;
  team_id: string;
  agent_id: string;
  member_name: string;
  kind: string;
  prompt: string;
  state: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  result_ok: number | null;
  result_summary: string | null;
  error: string | null;
  blocked_by: string | null;
  revision: number | null;
  meta_json: string | null;
  review_json: string | null;
}

function parseBlockedBy(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseTaskReview(raw: string | null): TaskReview | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as TaskReview;
    if (parsed?.verdict !== 'approved' && parsed?.verdict !== 'changes_requested') {
      return undefined;
    }
    if (!Array.isArray(parsed.findings)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function rowToTask(r: RawRow): MemberTaskRow {
  const review = parseTaskReview(r.review_json);
  return {
    taskId: r.task_id,
    sessionId: r.session_id,
    teamId: r.team_id,
    agentId: r.agent_id,
    memberName: r.member_name,
    kind: r.kind === 'message' ? 'message' : 'assign',
    prompt: r.prompt,
    state: r.state as MemberTaskState,
    createdAt: r.created_at,
    ...(r.started_at !== null ? { startedAt: r.started_at } : {}),
    ...(r.finished_at !== null ? { finishedAt: r.finished_at } : {}),
    ...(r.result_ok !== null ? { resultOk: r.result_ok === 1 } : {}),
    ...(r.result_summary !== null ? { resultSummary: r.result_summary } : {}),
    ...(r.error !== null ? { error: r.error } : {}),
    blockedBy: parseBlockedBy(r.blocked_by),
    revision: Number(r.revision ?? 0),
    meta: parseJsonObject(r.meta_json),
    ...(review ? { review } : {}),
  };
}

function truncateText(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = s.slice(0, Math.floor(max * 0.7));
  const tail = s.slice(-Math.floor(max * 0.2));
  return `${head}\n…[已截断 ${s.length - head.length - tail.length} 字]…\n${tail}`;
}

/** 压缩单条消息：去掉仅内部使用的字段，截断超大正文/参数/图片。 */
function shrinkMessage(m: Message): Message {
  const { reasoningContent: _drop, ...rest } = m;
  let content = rest.content;
  if (typeof content === 'string') {
    content = truncateText(content, MESSAGE_CONTENT_MAX);
  } else if (Array.isArray(content)) {
    content = content.map((p) =>
      p.type === 'text'
        ? { ...p, text: truncateText(p.text, MESSAGE_CONTENT_MAX) }
        : p.image_url.url.startsWith('data:') && p.image_url.url.length > 4000
          ? { type: 'text' as const, text: '[图片已省略]' }
          : p,
    );
  }
  const toolCalls = rest.toolCalls?.map((tc) => ({
    id: tc.id,
    name: tc.name,
    argsRaw: truncateText(tc.argsRaw ?? '', TOOL_ARGS_MAX),
  }));
  return { ...rest, content, ...(toolCalls ? { toolCalls } : {}) };
}

/**
 * 成员上下文裁剪：
 * - 只保留最近若干条消息；
 * - 起点对齐到 `user` 消息（避免以孤立的工具结果开头）；
 * - 超出字节上限时按「用户轮次」丢弃最旧段。
 */
export function trimMemberContext(
  messages: readonly Message[],
  maxBytes = MEMBER_CONTEXT_MAX_BYTES,
  maxMessages = MEMBER_CONTEXT_MAX_MESSAGES,
): Message[] {
  const shrunk = messages.map(shrinkMessage);
  let start = Math.max(0, shrunk.length - maxMessages);
  while (start < shrunk.length && shrunk[start]?.role !== 'user') start += 1;
  let slice = shrunk.slice(start);

  while (slice.length > 0 && JSON.stringify(slice).length > maxBytes) {
    let nextUser = 1;
    while (nextUser < slice.length && slice[nextUser]?.role !== 'user') nextUser += 1;
    if (nextUser >= slice.length) break;
    slice = slice.slice(nextUser);
  }
  // 单个用户轮次仍然过大：先保留首条 user + 最近一半消息，极端情况下只留任务提示。
  if (slice.length > 1 && JSON.stringify(slice).length > maxBytes) {
    slice = [slice[0]!, ...slice.slice(-Math.max(1, Math.floor(maxMessages / 2)))];
  }
  if (slice.length > 1 && JSON.stringify(slice).length > maxBytes) {
    slice = [slice[0]!];
  }
  return slice;
}

export class MemberTaskStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  /**
   * v3.6.4 · 新任务统一校验入口。
   * 恢复/重排历史任务不应调用本方法，避免旧数据卡住恢复。
   */
  validateCreate(input: Pick<MemberTaskInput, 'taskId' | 'teamId' | 'blockedBy'>): {
    readonly ok: boolean;
    readonly message?: string;
  } {
    const issues = validateTaskDependencies(
      this.listTeam(input.teamId).map((row) => ({
        taskId: row.taskId,
        blockedBy: row.blockedBy,
        state: row.state,
      })),
      {
        taskId: input.taskId,
        blockedBy: input.blockedBy ?? [],
      },
    );
    return issues.length === 0
      ? { ok: true }
      : { ok: false, message: issues.map((issue) => issue.message).join('；') };
  }

  enqueue(input: MemberTaskInput): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO member_tasks
         (task_id, session_id, team_id, agent_id, member_name, kind, prompt, state, created_at, blocked_by, revision, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, 0, ?)`,
      )
      .run(
        input.taskId,
        input.sessionId,
        input.teamId,
        input.agentId,
        input.memberName,
        input.kind,
        input.prompt,
        input.createdAt,
        input.blockedBy && input.blockedBy.length > 0 ? JSON.stringify(input.blockedBy) : null,
        input.meta && Object.keys(input.meta).length > 0 ? JSON.stringify(input.meta) : null,
      );
  }

  markRunning(taskId: string, now: number, expectedRevision?: number): boolean {
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = 'running', started_at = ?, revision = revision + 1
          WHERE task_id = ? AND state = 'queued'
            ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined
          ? [now, taskId]
          : [now, taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  finish(
    taskId: string,
    result: { ok: boolean; summary?: string; error?: string },
    now: number,
    expectedRevision?: number,
  ): boolean {
    const r = this.db
      .prepare(
        `UPDATE member_tasks
         SET state = ?, finished_at = ?, result_ok = ?, result_summary = ?, error = ?,
             revision = revision + 1
         WHERE task_id = ? AND state IN ('queued','running','waiting_clarification')
           ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined
          ? [result.ok ? 'done' : 'failed', now, result.ok ? 1 : 0, result.summary ?? null, result.error ?? null, taskId]
          : [result.ok ? 'done' : 'failed', now, result.ok ? 1 : 0, result.summary ?? null, result.error ?? null, taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /**
   * 终止任务（v3.4.0：failed/changes_requested 也可 cancel，便于收口）。
   * running 任务请先 interrupt_agent，避免与执行器结算竞争。
   */
  cancel(taskId: string, now: number, expectedRevision?: number): boolean {
    const r = this.db
      .prepare(
        `UPDATE member_tasks SET state = 'cancelled', finished_at = ?, revision = revision + 1
         WHERE task_id = ? AND state IN
           ('queued','waiting_clarification','failed','changes_requested')
           ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined ? [now, taskId] : [now, taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /**
   * v3.4.0 · Leader 主动中断的结算。
   *
   * 与失败区分：state 可为 failed 或 in_review（接管验收）；仍写 error/summary
   * 供任务板与汇报展示，但 result_ok 保持 0，避免被误当成成员完成。
   */
  settleInterrupted(
    taskId: string,
    result: {
      state: 'failed' | 'in_review';
      summary?: string;
      error?: string;
      meta?: Readonly<Record<string, unknown>>;
    },
    now: number,
    expectedRevision?: number,
  ): boolean {
    const row = this.get(taskId);
    if (!row) return false;
    const meta = result.meta ? { ...row.meta, ...result.meta } : row.meta;
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = ?, finished_at = ?, result_ok = 0, result_summary = ?, error = ?,
                meta_json = ?, revision = revision + 1
          WHERE task_id = ? AND state IN ('queued','running','waiting_clarification')
            ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined
          ? [result.state, now, result.summary ?? null, result.error ?? null, JSON.stringify(meta), taskId]
          : [result.state, now, result.summary ?? null, result.error ?? null, JSON.stringify(meta), taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** 成员发起澄清：任务进入 waiting_clarification（不计完成，不继续写）。 */
  markWaitingClarification(
    taskId: string,
    clarification: { question: string; context?: string },
    now: number,
  ): boolean {
    const row = this.get(taskId);
    if (!row || row.state !== 'running') return false;
    const meta = {
      ...row.meta,
      clarification: {
        ...clarification,
        status: 'waiting',
        askedAt: now,
      },
    };
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = 'waiting_clarification', meta_json = ?, revision = revision + 1
          WHERE task_id = ? AND state = 'running'`,
      )
      .run(JSON.stringify(meta), taskId) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** Leader 已答复：任务恢复 running，答复写入 meta 供恢复/审计。 */
  markClarificationAnswered(taskId: string, answer: string, now: number): boolean {
    const row = this.get(taskId);
    if (!row || row.state !== 'waiting_clarification') return false;
    const clarification =
      row.meta.clarification && typeof row.meta.clarification === 'object'
        ? (row.meta.clarification as Record<string, unknown>)
        : {};
    const meta = {
      ...row.meta,
      clarification: { ...clarification, status: 'answered', answer, answeredAt: now },
    };
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = 'running', meta_json = ?, revision = revision + 1
          WHERE task_id = ? AND state = 'waiting_clarification'`,
      )
      .run(JSON.stringify(meta), taskId) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** 澄清超时：任务恢复 running（由工具返回错误并提示停止），meta 标记 timeout。 */
  markClarificationTimeout(taskId: string, now: number): boolean {
    const row = this.get(taskId);
    if (!row || row.state !== 'waiting_clarification') return false;
    const clarification =
      row.meta.clarification && typeof row.meta.clarification === 'object'
        ? (row.meta.clarification as Record<string, unknown>)
        : {};
    const meta = {
      ...row.meta,
      clarification: { ...clarification, status: 'timeout', timedOutAt: now },
    };
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = 'running', meta_json = ?, revision = revision + 1
          WHERE task_id = ? AND state = 'waiting_clarification'`,
      )
      .run(JSON.stringify(meta), taskId) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** 合并任务 meta（验收证据/评审目标等），保留已有字段。 */
  patchMeta(
    taskId: string,
    patch: Readonly<Record<string, unknown>>,
    expectedRevision?: number,
  ): boolean {
    const row = this.get(taskId);
    if (!row) return false;
    const meta = { ...row.meta, ...patch };
    const r = this.db
      .prepare(
        `UPDATE member_tasks SET meta_json = ?, revision = revision + 1
          WHERE task_id = ? ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined
          ? [JSON.stringify(meta), taskId]
          : [JSON.stringify(meta), taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** 写回评审结论（任务板事实源）。 */
  saveReview(taskId: string, review: TaskReview): boolean {
    const r = this.db
      .prepare(
        `UPDATE member_tasks SET review_json = ?, revision = revision + 1 WHERE task_id = ?`,
      )
      .run(JSON.stringify(review), taskId) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** 崩溃/重载恢复：把该成员卡在 running/等待澄清的任务回退为 queued。 */
  requeueRunningForAgent(agentId: string): number {
    const r = this.db
      .prepare(
        `UPDATE member_tasks SET state = 'queued', started_at = NULL, revision = revision + 1
         WHERE agent_id = ? AND state IN ('running','waiting_clarification')`,
      )
      .run(agentId) as { changes?: number };
    return Number(r?.changes ?? 0);
  }

  /** 面板销毁/会话切换：本会话所有 running/等待澄清回退 queued，供下次恢复。 */
  requeueAllRunning(sessionId?: string): number {
    const r = sessionId
      ? (this.db
          .prepare(
            `UPDATE member_tasks SET state = 'queued', started_at = NULL, revision = revision + 1
             WHERE session_id = ? AND state IN ('running','waiting_clarification')`,
          )
          .run(sessionId) as { changes?: number })
      : (this.db
          .prepare(
            `UPDATE member_tasks SET state = 'queued', started_at = NULL, revision = revision + 1
             WHERE state IN ('running','waiting_clarification')`,
          )
          .run() as { changes?: number });
    return Number(r?.changes ?? 0);
  }

  /** 团队删除：该成员所有未完成任务一并取消。 */
  cancelQueuedForAgent(agentId: string, now: number): number {
    const r = this.db
      .prepare(
        `UPDATE member_tasks SET state = 'cancelled', finished_at = ?, revision = revision + 1
         WHERE agent_id = ? AND state IN ('queued','running','waiting_clarification')`,
      )
      .run(now, agentId) as { changes?: number };
    return Number(r?.changes ?? 0);
  }

  /** 取该成员的待执行任务（按创建时间升序；依赖未完成的任务跳过）。 */
  takeQueued(agentId: string, limit = 20): MemberTaskRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM member_tasks WHERE agent_id = ? AND state = 'queued'
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(agentId, Math.max(limit * 4, 50)) as RawRow[];
    const ready: MemberTaskRow[] = [];
    for (const row of rows.map(rowToTask)) {
      if (!this.areDependenciesDone(row)) continue;
      ready.push(row);
      if (ready.length >= limit) break;
    }
    return ready;
  }

  get(taskId: string): MemberTaskRow | undefined {
    const row = this.db
      .prepare(`SELECT * FROM member_tasks WHERE task_id = ?`)
      .get(taskId) as RawRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  list(agentId: string, limit = 50): MemberTaskRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM member_tasks WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(agentId, limit) as RawRow[];
    return rows.map(rowToTask);
  }

  listTeam(teamId: string, limit = 500): MemberTaskRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM member_tasks WHERE team_id = ? ORDER BY created_at ASC LIMIT ?`)
      .all(teamId, limit) as RawRow[];
    return rows.map(rowToTask);
  }

  countQueued(agentId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM member_tasks WHERE agent_id = ? AND state = 'queued'`)
      .get(agentId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** 未完成任务数（queued + running）：异常恢复时判断该成员是否需要续跑。 */
  countPending(agentId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM member_tasks
         WHERE agent_id = ? AND state IN ('queued','running','waiting_clarification')`,
      )
      .get(agentId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** 团队级未完成任务数（任务板完成判定）。 */
  countPendingTeam(teamId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM member_tasks
         WHERE team_id = ? AND state IN ('queued','running','waiting_clarification')`,
      )
      .get(teamId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * 团队级“未收口”任务数：包含成员已完成但尚未 accepted 的任务，
   * 以及 failed（必须由 Leader reopen 或 cancel 才能收口）。
   * Leader 硬收口门/任务板 UI 用这个值，而不只是执行中的任务。
   */
  countOpenTeam(teamId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM member_tasks
         WHERE team_id = ? AND state IN
           ('queued','running','waiting_clarification','done','in_review','changes_requested','failed')
           AND kind = 'assign'`,
      )
      .get(teamId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Leader 验收：done/in_review → accepted。 */
  accept(taskId: string, now: number, expectedRevision?: number): boolean {
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = 'accepted', finished_at = COALESCE(finished_at, ?), revision = revision + 1
          WHERE task_id = ? AND state IN ('done','in_review')
            ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined
          ? [now, taskId]
          : [now, taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** Leader 驳回：done/in_review → changes_requested，并记录原因。 */
  requestChanges(taskId: string, reason: string, now: number, expectedRevision?: number): boolean {
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = 'changes_requested', error = ?, finished_at = ?, revision = revision + 1
          WHERE task_id = ? AND state IN ('done','in_review','accepted')
            ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined
          ? [reason, now, taskId]
          : [reason, now, taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** 重新打开：changes_requested/failed → queued，清除上一轮确认/证据/评审，等待重新派发。 */
  reopen(taskId: string, expectedRevision?: number): boolean {
    const row = this.get(taskId);
    if (!row || !['changes_requested', 'failed'].includes(row.state)) return false;
    const meta = { ...row.meta };
    delete meta.confirmation;
    delete meta.verification;
    delete meta.clarification;
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = 'queued', started_at = NULL, finished_at = NULL,
                error = NULL, meta_json = ?, review_json = NULL, revision = revision + 1
          WHERE task_id = ? AND state IN ('changes_requested','failed')
            ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined
          ? [JSON.stringify(meta), taskId]
          : [JSON.stringify(meta), taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /**
   * 依赖是否全部完成。
   *
   * v3.4.0 · 同时认 done 与 accepted：验收后任务仍是 done 的等价完成态，
   * 否则“已验收”反而会让下游永远阻塞。in_review 仍视为未完成，等 Leader 验收。
   * failed/cancelled 仍视为阻塞。
   */
  areDependenciesDone(task: Pick<MemberTaskRow, 'blockedBy'>): boolean {
    if (task.blockedBy.length === 0) return true;
    const placeholders = task.blockedBy.map(() => '?').join(',');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM member_tasks
          WHERE task_id IN (${placeholders}) AND state IN ('done','accepted')`,
      )
      .get(...task.blockedBy) as { n?: number } | undefined;
    return Number(row?.n ?? 0) === task.blockedBy.length;
  }

  /** 团队内所有「依赖已完成且仍在排队」的任务，用于依赖释放。 */
  listReadyQueued(teamId: string, limit = 200): MemberTaskRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM member_tasks WHERE team_id = ? AND state = 'queued'
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(teamId, limit) as RawRow[];
    return rows.map(rowToTask).filter((row) => this.areDependenciesDone(row));
  }

  /**
   * 改派任务（任务板 claim/reassign 的持久化原语）。
   * expectedRevision 不匹配时返回 false，避免覆盖其他成员的并发修改。
   */
  reassign(
    taskId: string,
    agentId: string,
    memberName: string,
    expectedRevision?: number,
  ): boolean {
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET agent_id = ?, member_name = ?, revision = revision + 1
          WHERE task_id = ? AND state IN ('queued','running')
            ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined
          ? [agentId, memberName, taskId]
          : [agentId, memberName, taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /** 把任务放回 queued（reopen/release）；用于任务板重新调度。 */
  release(taskId: string, expectedRevision?: number): boolean {
    const r = this.db
      .prepare(
        `UPDATE member_tasks
            SET state = 'queued', started_at = NULL, revision = revision + 1
          WHERE task_id = ? AND state IN ('queued','running')
            ${expectedRevision === undefined ? '' : 'AND revision = ?'}`,
      )
      .run(
        ...(expectedRevision === undefined ? [taskId] : [taskId, expectedRevision]),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  /**
   * v2.8.10 · 持久化成员对话上下文（跨任务 + 崩溃恢复）。
   *
   * 存 meta 表（`member_context.<agentId>`），零 schema 迁移；写入前按消息数/字节数裁剪。
   * 失败静默：上下文持久化不能影响成员执行。
   */
  saveContext(agentId: string, messages: readonly Message[]): void {
    try {
      const trimmed = trimMemberContext(messages);
      if (trimmed.length === 0) {
        deleteMetaString(this.db, CONTEXT_KEY_PREFIX + agentId);
        return;
      }
      setMetaString(this.db, CONTEXT_KEY_PREFIX + agentId, JSON.stringify(trimmed));
    } catch {
      /* 上下文持久化失败不阻断执行 */
    }
  }

  /** 读取成员上下文；无记录/解析失败返回 undefined。 */
  loadContext(agentId: string): Message[] | undefined {
    try {
      const raw = getMetaString(this.db, CONTEXT_KEY_PREFIX + agentId);
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return undefined;
      const out = parsed.filter(
        (m): m is Message =>
          !!m &&
          typeof m === 'object' &&
          ['system', 'user', 'assistant', 'tool'].includes((m as Message).role),
      );
      return out.length > 0 ? out : undefined;
    } catch {
      return undefined;
    }
  }

  /** 删除团队时清掉成员上下文。 */
  clearContext(agentId: string): void {
    try {
      deleteMetaString(this.db, CONTEXT_KEY_PREFIX + agentId);
    } catch {
      /* ignore */
    }
  }

  /** 保存成员创建时的描述快照（每次重建运行时覆盖）。 */
  saveDescriptor(agentId: string, descriptor: MemberDescriptor): void {
    try {
      setMetaString(this.db, DESCRIPTOR_KEY_PREFIX + agentId, JSON.stringify(descriptor));
    } catch {
      /* 描述快照失败不阻断执行 */
    }
  }

  loadDescriptor(agentId: string): MemberDescriptor | undefined {
    try {
      const raw = getMetaString(this.db, DESCRIPTOR_KEY_PREFIX + agentId);
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as MemberDescriptor;
      if (!parsed || typeof parsed.agentId !== 'string' || typeof parsed.agentName !== 'string') {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  clearDescriptor(agentId: string): void {
    try {
      deleteMetaString(this.db, DESCRIPTOR_KEY_PREFIX + agentId);
    } catch {
      /* ignore */
    }
  }

  /** 删除团队/成员：上下文与描述快照一起清。 */
  clearMemberState(agentId: string): void {
    this.clearContext(agentId);
    this.clearDescriptor(agentId);
  }
}
