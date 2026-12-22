/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * ReviewRound 持久化（v3.5.0）
 *
 * 只存一张表：查询字段用于按团队/线程过滤，完整轮次 JSON 存在 data_json。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type { ReviewRound } from './review-round.js';

interface RawRow {
  round_id: string;
  session_id: string;
  team_id: string;
  thread_key: string;
  initiator_id: string;
  initiator_name: string;
  initiator_role: string;
  topic: string;
  expected_outcome: string;
  status: string;
  deadline_at: number;
  created_at: number;
  updated_at: number;
  data_json: string;
}

function rowToRound(row: RawRow): ReviewRound | undefined {
  try {
    const parsed = JSON.parse(row.data_json) as ReviewRound;
    if (!parsed || parsed.roundId !== row.round_id) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export class ReviewRoundStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  create(round: ReviewRound): boolean {
    const r = this.db
      .prepare(
        `INSERT INTO review_rounds
           (round_id, session_id, team_id, thread_key, initiator_id, initiator_name,
            initiator_role, topic, expected_outcome, status, deadline_at, created_at,
            updated_at, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        round.roundId,
        round.sessionId,
        round.teamId,
        round.threadKey,
        round.initiator.id,
        round.initiator.name,
        round.initiator.role,
        round.topic,
        round.expectedOutcome,
        round.status,
        round.deadlineAt,
        round.createdAt,
        round.updatedAt,
        JSON.stringify(round),
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  get(roundId: string): ReviewRound | undefined {
    const row = this.db
      .prepare('SELECT * FROM review_rounds WHERE round_id = ?')
      .get(roundId) as RawRow | undefined;
    return row ? rowToRound(row) : undefined;
  }

  update(round: ReviewRound): boolean {
    const r = this.db
      .prepare(
        `UPDATE review_rounds
            SET status = ?, deadline_at = ?, updated_at = ?, data_json = ?
          WHERE round_id = ?`,
      )
      .run(
        round.status,
        round.deadlineAt,
        round.updatedAt,
        JSON.stringify(round),
        round.roundId,
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  listActiveByTeam(teamId: string): ReviewRound[] {
    return this.listBy('team_id', teamId);
  }

  listActiveByThread(threadKey: string): ReviewRound[] {
    return this.listBy('thread_key', threadKey);
  }

  /** 重载恢复：列出该会话所有仍处于 active 的轮次。 */
  listActiveBySession(sessionId: string): ReviewRound[] {
    return this.listBy('session_id', sessionId);
  }

  private listBy(column: 'team_id' | 'thread_key' | 'session_id', value: string): ReviewRound[] {
    if (!value) return [];
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM review_rounds
            WHERE ${column} = ? AND status IN ('collecting','summarizing','summary_posted')
            ORDER BY created_at ASC`,
        )
        .all(value) as RawRow[];
      return rows.map(rowToRound).filter((r): r is ReviewRound => !!r);
    } catch {
      return [];
    }
  }
}
