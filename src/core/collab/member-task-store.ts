/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * MemberTaskStore（v2.8.6）
 *
 * 常驻成员的任务队列持久化（`member_tasks`，schema v5）。
 *
 * 为什么要落库（对齐 deepseek-harness 的 jobs/jobs-local）：
 * - 扩展重载/崩溃后，已入队未执行的任务不能凭空消失；
 * - 执行中的任务在重载后无法继续，必须回退为 queued 由成员重新领取；
 * - 任务生命周期（queued/running/done/failed/cancelled）可审计。
 *
 * 本类只做数据存取，不感知运行时；所有方法同步（SQLite 原生驱动）。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';

export type MemberTaskState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface MemberTaskInput {
  readonly taskId: string;
  readonly sessionId: string;
  readonly teamId: string;
  readonly agentId: string;
  readonly memberName: string;
  readonly kind: 'assign' | 'message';
  readonly prompt: string;
  readonly createdAt: number;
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
}

function rowToTask(r: RawRow): MemberTaskRow {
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
  };
}

export class MemberTaskStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  enqueue(input: MemberTaskInput): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO member_tasks
         (task_id, session_id, team_id, agent_id, member_name, kind, prompt, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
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
      );
  }

  markRunning(taskId: string, now: number): void {
    this.db
      .prepare(`UPDATE member_tasks SET state = 'running', started_at = ? WHERE task_id = ?`)
      .run(now, taskId);
  }

  finish(
    taskId: string,
    result: { ok: boolean; summary?: string; error?: string },
    now: number,
  ): void {
    this.db
      .prepare(
        `UPDATE member_tasks
         SET state = ?, finished_at = ?, result_ok = ?, result_summary = ?, error = ?
         WHERE task_id = ?`,
      )
      .run(
        result.ok ? 'done' : 'failed',
        now,
        result.ok ? 1 : 0,
        result.summary ?? null,
        result.error ?? null,
        taskId,
      );
  }

  cancel(taskId: string, now: number): void {
    this.db
      .prepare(
        `UPDATE member_tasks SET state = 'cancelled', finished_at = ?
         WHERE task_id = ? AND state IN ('queued','running')`,
      )
      .run(now, taskId);
  }

  /** 崩溃/重载恢复：把该成员卡在 running 的任务回退为 queued。 */
  requeueRunningForAgent(agentId: string): number {
    const r = this.db
      .prepare(`UPDATE member_tasks SET state = 'queued', started_at = NULL WHERE agent_id = ? AND state = 'running'`)
      .run(agentId) as { changes?: number };
    return Number(r?.changes ?? 0);
  }

  /** 面板销毁/会话切换：本会话所有 running 回退 queued，供下次恢复。 */
  requeueAllRunning(sessionId?: string): number {
    const r = sessionId
      ? (this.db
          .prepare(`UPDATE member_tasks SET state = 'queued', started_at = NULL WHERE session_id = ? AND state = 'running'`)
          .run(sessionId) as { changes?: number })
      : (this.db
          .prepare(`UPDATE member_tasks SET state = 'queued', started_at = NULL WHERE state = 'running'`)
          .run() as { changes?: number });
    return Number(r?.changes ?? 0);
  }

  /** 团队删除：该成员所有未完成任务一并取消。 */
  cancelQueuedForAgent(agentId: string, now: number): number {
    const r = this.db
      .prepare(
        `UPDATE member_tasks SET state = 'cancelled', finished_at = ?
         WHERE agent_id = ? AND state IN ('queued','running')`,
      )
      .run(now, agentId) as { changes?: number };
    return Number(r?.changes ?? 0);
  }

  /** 取该成员的待执行任务（按创建时间升序；不改状态，执行时 markRunning）。 */
  takeQueued(agentId: string, limit = 20): MemberTaskRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM member_tasks WHERE agent_id = ? AND state = 'queued'
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(agentId, limit) as RawRow[];
    return rows.map(rowToTask);
  }

  list(agentId: string, limit = 50): MemberTaskRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM member_tasks WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(agentId, limit) as RawRow[];
    return rows.map(rowToTask);
  }

  countQueued(agentId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM member_tasks WHERE agent_id = ? AND state = 'queued'`)
      .get(agentId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }
}
