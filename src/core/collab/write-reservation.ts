/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 任务级写作用域 reservation（v3.6.4 / v3.7.1）。
 *
 * 与 WriteLockTable 的区别：WriteLockTable 管单次文件写；
 * 这里管“某个任务执行期间声明了哪些路径”，用于阻断其他活跃任务的并发写。
 * v3.7.1 起支持 SQLite 租约表：同一工作区的多个 VS Code 窗口共享 reservation，
 * 进程崩溃后按 lease 过期回收。它仍是协作型互斥，不是文件系统沙箱。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import {
  normalizeWriteScope,
  writeScopesOverlap,
} from './task-graph.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('collab.write-reservation');

export interface WriteReservation {
  readonly teamId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly scopes: readonly string[];
  readonly leaseUntil?: number;
}

export interface WriteReservationConflict {
  readonly taskId: string;
  readonly agentId: string;
  readonly scope: string;
}

export interface WriteReservationStore {
  reserve(input: {
    teamId: string;
    taskId: string;
    agentId: string;
    scopes: readonly string[];
    leaseMs?: number;
  }): { ok: boolean; conflicts: WriteReservationConflict[] };
  release(teamId: string, taskId: string): void;
  releaseAgent(teamId: string, agentId: string): void;
  releaseAgentAllTeams(agentId: string): void;
  check(teamId: string, taskId: string, targetPath: string): WriteReservationConflict | undefined;
  list(teamId: string): WriteReservation[];
  reset(): void;
  heartbeat(teamId: string, taskId: string, leaseMs?: number): void;
}

function findConflicts(
  reservations: readonly WriteReservation[],
  ownTaskId: string,
  candidateScopes: readonly string[],
): WriteReservationConflict[] {
  const conflicts: WriteReservationConflict[] = [];
  for (const reservation of reservations) {
    if (reservation.taskId === ownTaskId) continue;
    for (const existing of reservation.scopes) {
      for (const candidate of candidateScopes) {
        if (writeScopesOverlap(candidate, existing)) {
          conflicts.push({
            taskId: reservation.taskId,
            agentId: reservation.agentId,
            scope: existing,
          });
        }
      }
    }
  }
  return conflicts;
}

function normalizeScopes(scopes: readonly string[]): string[] {
  return scopes
    .map(normalizeWriteScope)
    .filter((scope): scope is string => !!scope);
}

export class WriteScopeReservationTable implements WriteReservationStore {
  private readonly byTeam = new Map<string, Map<string, WriteReservation>>();

  reserve(input: {
    teamId: string;
    taskId: string;
    agentId: string;
    scopes: readonly string[];
  }): { ok: boolean; conflicts: WriteReservationConflict[] } {
    const scopes = normalizeScopes(input.scopes);
    const conflicts = this.findConflicts(input.teamId, input.taskId, scopes);
    if (scopes.length > 0) {
      let tasks = this.byTeam.get(input.teamId);
      if (!tasks) {
        tasks = new Map();
        this.byTeam.set(input.teamId, tasks);
      }
      tasks.set(input.taskId, {
        teamId: input.teamId,
        taskId: input.taskId,
        agentId: input.agentId,
        scopes,
      });
    }
    return { ok: conflicts.length === 0, conflicts };
  }

  release(teamId: string, taskId: string): void {
    const tasks = this.byTeam.get(teamId);
    if (!tasks) return;
    tasks.delete(taskId);
    if (tasks.size === 0) this.byTeam.delete(teamId);
  }

  releaseAgent(teamId: string, agentId: string): void {
    const tasks = this.byTeam.get(teamId);
    if (!tasks) return;
    for (const [taskId, reservation] of tasks) {
      if (reservation.agentId === agentId) tasks.delete(taskId);
    }
    if (tasks.size === 0) this.byTeam.delete(teamId);
  }

  releaseAgentAllTeams(agentId: string): void {
    for (const [teamId, tasks] of this.byTeam) {
      for (const [taskId, reservation] of tasks) {
        if (reservation.agentId === agentId) tasks.delete(taskId);
      }
      if (tasks.size === 0) this.byTeam.delete(teamId);
    }
  }

  check(
    teamId: string,
    taskId: string,
    targetPath: string,
  ): WriteReservationConflict | undefined {
    const target = normalizeWriteScope(targetPath);
    if (!target) return undefined;
    return this.findConflicts(teamId, taskId, [target])[0];
  }

  list(teamId: string): WriteReservation[] {
    return [...(this.byTeam.get(teamId)?.values() ?? [])];
  }

  reset(): void {
    this.byTeam.clear();
  }

  heartbeat(): void {
    // 内存表没有租约。
  }

  private findConflicts(
    teamId: string,
    ownTaskId: string,
    candidateScopes: readonly string[],
  ): WriteReservationConflict[] {
    return findConflicts(
      [...(this.byTeam.get(teamId)?.values() ?? [])],
      ownTaskId,
      candidateScopes,
    );
  }
}

interface ReservationRow {
  team_id: string;
  task_id: string;
  agent_id: string;
  scopes_json: string;
  lease_until: number;
}

function parseScopes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export class SqliteWriteReservationTable implements WriteReservationStore {
  constructor(
    private readonly db: SqliteDatabaseLike,
    private readonly defaultLeaseMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  reserve(input: {
    teamId: string;
    taskId: string;
    agentId: string;
    scopes: readonly string[];
    leaseMs?: number;
  }): { ok: boolean; conflicts: WriteReservationConflict[] } {
    const scopes = normalizeScopes(input.scopes);
    const now = this.now();
    const leaseUntil = now + Math.max(5_000, input.leaseMs ?? this.defaultLeaseMs);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.deleteExpired(input.teamId, now);
      const reservations = this.list(input.teamId);
      const conflicts = findConflicts(reservations, input.taskId, scopes);
      if (scopes.length > 0) {
        this.db.prepare(
          `INSERT INTO write_reservations
             (team_id, task_id, agent_id, scopes_json, lease_until, heartbeat_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(team_id, task_id) DO UPDATE SET
             agent_id = excluded.agent_id,
             scopes_json = excluded.scopes_json,
             lease_until = excluded.lease_until,
             heartbeat_at = excluded.heartbeat_at,
             updated_at = excluded.updated_at`,
        ).run(
          input.teamId,
          input.taskId,
          input.agentId,
          JSON.stringify(scopes),
          leaseUntil,
          now,
          now,
          now,
        );
      }
      this.db.exec('COMMIT');
      return { ok: conflicts.length === 0, conflicts };
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* rollback 失败不掩盖原始错误 */
      }
      throw e;
    }
  }

  release(teamId: string, taskId: string): void {
    this.db.prepare('DELETE FROM write_reservations WHERE team_id = ? AND task_id = ?')
      .run(teamId, taskId);
  }

  releaseAgent(teamId: string, agentId: string): void {
    this.db.prepare('DELETE FROM write_reservations WHERE team_id = ? AND agent_id = ?')
      .run(teamId, agentId);
  }

  releaseAgentAllTeams(agentId: string): void {
    this.db.prepare('DELETE FROM write_reservations WHERE agent_id = ?').run(agentId);
  }

  check(
    teamId: string,
    taskId: string,
    targetPath: string,
  ): WriteReservationConflict | undefined {
    const target = normalizeWriteScope(targetPath);
    if (!target) return undefined;
    this.deleteExpired(teamId, this.now());
    return findConflicts(this.list(teamId), taskId, [target])[0];
  }

  list(teamId: string): WriteReservation[] {
    const rows = this.db.prepare(
      `SELECT team_id, task_id, agent_id, scopes_json, lease_until
         FROM write_reservations
        WHERE team_id = ? AND lease_until >= ?
        ORDER BY created_at ASC`,
    ).all(teamId, this.now()) as ReservationRow[];
    return rows.map((row) => ({
      teamId: row.team_id,
      taskId: row.task_id,
      agentId: row.agent_id,
      scopes: parseScopes(row.scopes_json),
      leaseUntil: row.lease_until,
    }));
  }

  reset(): void {
    // 跨进程表不能清掉其他窗口正在执行的任务；只回收过期租约。
    this.db.prepare('DELETE FROM write_reservations WHERE lease_until < ?').run(this.now());
  }

  heartbeat(teamId: string, taskId: string, leaseMs?: number): void {
    const now = this.now();
    const leaseUntil = now + Math.max(5_000, leaseMs ?? this.defaultLeaseMs);
    this.db.prepare(
      'UPDATE write_reservations SET lease_until = ?, heartbeat_at = ?, updated_at = ? WHERE team_id = ? AND task_id = ?',
    ).run(leaseUntil, now, now, teamId, taskId);
  }

  private deleteExpired(teamId: string, now: number): void {
    try {
      this.db.prepare('DELETE FROM write_reservations WHERE team_id = ? AND lease_until < ?')
        .run(teamId, now);
    } catch (e) {
      log.warn({ err: String(e), teamId }, 'write reservation expired cleanup failed');
    }
  }
}
