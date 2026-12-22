/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 会话 turn 事件（v3.6.4 / v3.7.1）。
 *
 * 只记录“每轮新增消息”的批次，不拆分到 message 级；
 * 压缩事件记录 base_event_seq，回放 = 压缩 after 快照 + 其后的 turn 事件。
 * v3.7.1 起按 (scope, owner_id) 分流：主 agent 与每个成员各自独立回放/清理。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type { Message } from '../../providers/types.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('session.events');

export type SessionEventScope = 'main' | 'member';

export interface SessionEventStoreOptions {
  /** 单流保留的最大事件数（默认 200） */
  readonly maxEventsPerStream?: number;
  /** 事件最长保留天数（默认 14；0 = 不按时间清理） */
  readonly retentionDays?: number;
}

export interface SessionEventPruneResult {
  readonly deleted: number;
}

export interface SessionTurnEvent {
  readonly seq: number;
  readonly sessionId: string;
  readonly scope: SessionEventScope;
  readonly ownerId: string;
  readonly turnId?: string;
  readonly messages: readonly Message[];
  readonly createdAt: number;
}

interface RawRow {
  seq: number;
  session_id: string;
  scope: string;
  owner_id: string | null;
  turn_id: string | null;
  kind: string;
  payload_json: string;
  created_at: number;
}

interface PruneRow {
  seq: number;
  scope: string;
  owner_id: string | null;
  created_at: number;
}

interface BaseRow {
  scope: string;
  owner_id: string | null;
  base_seq: number;
}

function normalizeScope(value: string | undefined): SessionEventScope {
  return value === 'member' ? 'member' : 'main';
}

function rowToEvent(row: RawRow): SessionTurnEvent | undefined {
  try {
    const messages = JSON.parse(row.payload_json) as unknown;
    if (!Array.isArray(messages)) return undefined;
    return {
      seq: row.seq,
      sessionId: row.session_id,
      scope: normalizeScope(row.scope),
      ownerId: row.owner_id ?? row.session_id,
      ...(row.turn_id ? { turnId: row.turn_id } : {}),
      messages: messages as Message[],
      createdAt: row.created_at,
    };
  } catch {
    return undefined;
  }
}

export class SessionEventStore {
  private readonly maxEventsPerStream: number;
  private readonly retentionDays: number;

  constructor(
    private readonly db: SqliteDatabaseLike,
    options: SessionEventStoreOptions = {},
  ) {
    this.maxEventsPerStream = Math.max(
      1,
      Math.floor(options.maxEventsPerStream ?? 200),
    );
    this.retentionDays = Math.max(0, Math.floor(options.retentionDays ?? 14));
  }

  appendTurn(input: {
    sessionId: string;
    scope?: SessionEventScope;
    ownerId?: string;
    turnId?: string;
    messages: readonly Message[];
    createdAt: number;
  }): number {
    if (input.messages.length === 0) return 0;
    const scope = normalizeScope(input.scope);
    const ownerId = input.ownerId ?? input.sessionId;
    const payloadJson = JSON.stringify(input.messages);
    // v3.9.4 · 写入侧幂等：同流同 turnId + 同 payload 在 5s 内重复写入直接复用已有 seq
    try {
      const latest = this.db
        .prepare(
          `SELECT seq, turn_id, payload_json, created_at FROM session_events
            WHERE session_id = ? AND scope = ? AND COALESCE(owner_id, session_id) = ?
            ORDER BY seq DESC LIMIT 1`,
        )
        .get(input.sessionId, scope, ownerId) as {
          seq?: number;
          turn_id?: string | null;
          payload_json?: string;
          created_at?: number;
        } | undefined;
      if (
        latest?.seq !== undefined
        && (latest.turn_id ?? null) === (input.turnId ?? null)
        && latest.payload_json === payloadJson
        && latest.created_at !== undefined
        && Math.abs(input.createdAt - latest.created_at) <= 5_000
      ) {
        return Number(latest.seq);
      }
    } catch (e) {
      log.warn({ err: String(e), sessionId: input.sessionId }, 'session turn duplicate probe failed');
    }
    const r = this.db
      .prepare(
        `INSERT INTO session_events
           (session_id, scope, owner_id, turn_id, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, 'turn', ?, ?)`,
      )
      .run(
        input.sessionId,
        scope,
        ownerId,
        input.turnId ?? null,
        payloadJson,
        input.createdAt,
      ) as { lastInsertRowid?: number | bigint };
    const seq = Number(r?.lastInsertRowid ?? 0);
    try {
      this.pruneSession(input.sessionId);
    } catch (e) {
      log.warn({ err: String(e), sessionId: input.sessionId }, 'session event prune failed');
    }
    return seq;
  }

  listAfter(
    sessionId: string,
    afterSeq: number,
    scope: SessionEventScope = 'main',
    ownerId?: string,
  ): SessionTurnEvent[] {
    const owner = ownerId ?? sessionId;
    const rows = this.db
      .prepare(
        `SELECT seq, session_id, scope, owner_id, turn_id, kind, payload_json, created_at
           FROM session_events
          WHERE session_id = ? AND scope = ? AND COALESCE(owner_id, session_id) = ?
            AND seq > ?
          ORDER BY seq ASC`,
      )
      .all(sessionId, scope, owner, Math.max(0, afterSeq)) as RawRow[];
    return rows.map(rowToEvent).filter((event): event is SessionTurnEvent => !!event);
  }

  latestSeq(
    sessionId: string,
    scope: SessionEventScope = 'main',
    ownerId?: string,
  ): number {
    const owner = ownerId ?? sessionId;
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS seq
           FROM session_events
          WHERE session_id = ? AND scope = ? AND COALESCE(owner_id, session_id) = ?`,
      )
      .get(sessionId, scope, owner) as { seq?: number } | undefined;
    return Number(row?.seq ?? 0);
  }

  /**
   * 每个 (scope, owner) 流保留最近 N 条、保留天数内的事件。
   *
   * 压缩事件记录的 base_event_seq 之前的事件不会再被 listAfter 使用，
   * 因此可以直接删除；这正是独立于 compaction_events 的清理策略。
   */
  pruneSession(
    sessionId: string,
    opts: Pick<SessionEventStoreOptions, 'maxEventsPerStream' | 'retentionDays'> = {},
  ): SessionEventPruneResult {
    const maxEvents = Math.max(
      1,
      Math.floor(opts.maxEventsPerStream ?? this.maxEventsPerStream),
    );
    const retentionDays = Math.max(0, Math.floor(opts.retentionDays ?? this.retentionDays));
    const rows = this.db
      .prepare(
        `SELECT seq, scope, owner_id, created_at
           FROM session_events
          WHERE session_id = ?
          ORDER BY seq DESC`,
      )
      .all(sessionId) as PruneRow[];
    if (rows.length === 0) return { deleted: 0 };

    // 压缩基线：同一 (scope, owner) 可能压缩多次，取最大 base_seq 即可。
    const baseRows = this.db
      .prepare(
        `SELECT scope, owner_id, MAX(base_event_seq) AS base_seq
           FROM compaction_events
          WHERE session_id = ? AND base_event_seq IS NOT NULL AND after_json IS NOT NULL
          GROUP BY scope, owner_id`,
      )
      .all(sessionId) as BaseRow[];
    const baseByStream = new Map<string, number>();
    for (const row of baseRows) {
      const scope = normalizeScope(row.scope);
      const owner = scope === 'main' ? sessionId : (row.owner_id ?? sessionId);
      const key = `${scope}\u0000${owner}`;
      baseByStream.set(key, Math.max(baseByStream.get(key) ?? 0, Number(row.base_seq ?? 0)));
    }

    const cutoff = retentionDays > 0 ? Date.now() - retentionDays * 86_400_000 : undefined;
    const keptByStream = new Map<string, number>();
    const deleteSeqs: number[] = [];
    for (const row of rows) {
      const scope = normalizeScope(row.scope);
      const owner = scope === 'main' ? sessionId : (row.owner_id ?? sessionId);
      const stream = `${scope}\u0000${owner}`;
      const baseSeq = baseByStream.get(stream) ?? 0;
      if (row.seq <= baseSeq) {
        deleteSeqs.push(row.seq);
        continue;
      }
      const kept = keptByStream.get(stream) ?? 0;
      if (kept >= maxEvents || (cutoff !== undefined && row.created_at < cutoff)) {
        deleteSeqs.push(row.seq);
        continue;
      }
      keptByStream.set(stream, kept + 1);
    }
    if (deleteSeqs.length === 0) return { deleted: 0 };

    const stmt = this.db.prepare('DELETE FROM session_events WHERE seq = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const seq of deleteSeqs) stmt.run(seq);
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* rollback 失败不掩盖原始错误 */
      }
      throw e;
    }
    return { deleted: deleteSeqs.length };
  }

  /** 全局保留清理：对每个 session 执行一次 pruneSession（复用压缩基线与条数/年龄策略）。 */
  pruneAll(
    opts: Pick<SessionEventStoreOptions, 'maxEventsPerStream' | 'retentionDays'> = {},
  ): { deleted: number } {
    const sessions = this.db
      .prepare('SELECT DISTINCT session_id FROM session_events')
      .all() as Array<{ session_id: string }>;
    let deleted = 0;
    for (const row of sessions) {
      deleted += this.pruneSession(row.session_id, opts).deleted;
    }
    return { deleted };
  }
}
