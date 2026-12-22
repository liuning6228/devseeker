/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 追加式压缩事件（v3.6.2）。
 *
 * 与 compaction_checkpoints 的区别：checkpoint 是可 upsert 的摘要索引；
 * 本表只追加，保存 before/after 快照，可从任意事件重放压缩后的 history。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type { Message } from '../../providers/types.js';
import type { CompactionCheckpointUsage } from './compaction-checkpoint-store.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('compaction.events');

export interface CompactionEventStoreOptions {
  /** 单 session 保留的最大事件数（默认 50） */
  readonly maxEventsPerSession?: number;
  /** 事件最长保留天数（默认 30；0 = 不按时间清理） */
  readonly retentionDays?: number;
}

export interface CompactionPruneResult {
  readonly deleted: number;
  readonly slimmedSnapshots: number;
}

export interface CompactionEvent {
  readonly id?: number;
  readonly sessionId: string;
  readonly scope: 'main' | 'member';
  readonly ownerId: string;
  readonly taskId?: string;
  readonly reason: 'semantic-byte' | 'semantic-turn' | 'mechanical-heavy' | 'mechanical-byte';
  readonly summary: string;
  readonly removedMessages: readonly Message[];
  readonly beforeMessages?: readonly Message[];
  readonly afterMessages?: readonly Message[];
  readonly providerId?: string;
  readonly model?: string;
  readonly usage?: CompactionCheckpointUsage;
  readonly beforeBytes?: number;
  readonly afterBytes?: number;
  readonly marker?: string;
  /** 压缩完成时的 session_events 最新 seq。 */
  readonly baseEventSeq?: number;
  readonly createdAt: number;
}

interface RawEventRow {
  id: number;
  session_id: string;
  scope: string;
  owner_id: string;
  task_id: string | null;
  reason: string;
  summary: string;
  removed_json: string;
  before_json: string | null;
  after_json: string | null;
  provider_id: string | null;
  model: string | null;
  usage_json: string | null;
  before_bytes: number | null;
  after_bytes: number | null;
  marker: string | null;
  base_event_seq: number | null;
  created_at: number;
}

interface PruneRow {
  id: number;
  scope: string;
  owner_id: string;
  before_json: string | null;
  after_json: string | null;
  created_at: number;
}

function parseMessages(raw: string | null): Message[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed as Message[] : undefined;
  } catch {
    return undefined;
  }
}

function parseUsage(raw: string | null): CompactionCheckpointUsage | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as CompactionCheckpointUsage;
    return Number.isFinite(parsed?.promptTokens) && Number.isFinite(parsed?.completionTokens)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function rowToEvent(row: RawEventRow): CompactionEvent | undefined {
  const removed = parseMessages(row.removed_json);
  if (!removed) return undefined;
  const beforeMessages = parseMessages(row.before_json);
  const afterMessages = parseMessages(row.after_json);
  const usage = parseUsage(row.usage_json);
  return {
    id: row.id,
    sessionId: row.session_id,
    scope: row.scope === 'member' ? 'member' : 'main',
    ownerId: row.owner_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    reason: row.reason as CompactionEvent['reason'],
    summary: row.summary,
    removedMessages: removed,
    ...(beforeMessages ? { beforeMessages } : {}),
    ...(afterMessages ? { afterMessages } : {}),
    ...(row.provider_id ? { providerId: row.provider_id } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(usage ? { usage } : {}),
    ...(row.before_bytes !== null ? { beforeBytes: row.before_bytes } : {}),
    ...(row.after_bytes !== null ? { afterBytes: row.after_bytes } : {}),
    ...(row.marker ? { marker: row.marker } : {}),
    ...(row.base_event_seq !== null ? { baseEventSeq: row.base_event_seq } : {}),
    createdAt: row.created_at,
  };
}

export class CompactionEventStore {
  private readonly maxEventsPerSession: number;
  private readonly retentionDays: number;

  constructor(
    private readonly db: SqliteDatabaseLike,
    options: CompactionEventStoreOptions = {},
  ) {
    this.maxEventsPerSession = Math.max(
      1,
      Math.floor(options.maxEventsPerSession ?? 50),
    );
    this.retentionDays = Math.max(0, Math.floor(options.retentionDays ?? 30));
  }

  append(event: CompactionEvent): number {
    const r = this.db
      .prepare(
        `INSERT INTO compaction_events
           (session_id, scope, owner_id, task_id, reason, summary, removed_json,
            before_json, after_json, provider_id, model, usage_json,
            before_bytes, after_bytes, marker, base_event_seq, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.sessionId,
        event.scope,
        event.ownerId,
        event.taskId ?? null,
        event.reason,
        event.summary,
        JSON.stringify(event.removedMessages),
        event.beforeMessages ? JSON.stringify(event.beforeMessages) : null,
        event.afterMessages ? JSON.stringify(event.afterMessages) : null,
        event.providerId ?? null,
        event.model ?? null,
        event.usage ? JSON.stringify(event.usage) : null,
        event.beforeBytes ?? null,
        event.afterBytes ?? null,
        event.marker ?? null,
        event.baseEventSeq ?? null,
        event.createdAt,
      ) as { lastInsertRowid?: number | bigint };
    const id = Number(r?.lastInsertRowid ?? 0);
    try {
      this.pruneSession(event.sessionId);
    } catch (e) {
      // 清理是旁路维护动作，不能影响压缩事件主链路。
      log.warn({ err: String(e), sessionId: event.sessionId }, 'compaction event prune failed');
    }
    return id;
  }

  /**
   * v3.6.4 · 保留最近 N 条事件；每个 owner 的最新 after 快照作为 replay 基线。
   * 更老事件只保留 removed/summary，清空 before/after JSON。
   */
  pruneSession(
    sessionId: string,
    opts: Pick<CompactionEventStoreOptions, 'maxEventsPerSession' | 'retentionDays'> = {},
  ): CompactionPruneResult {
    const maxEvents = Math.max(
      1,
      Math.floor(opts.maxEventsPerSession ?? this.maxEventsPerSession),
    );
    const retentionDays = Math.max(0, Math.floor(opts.retentionDays ?? this.retentionDays));
    const rows = this.db
      .prepare(
        `SELECT id, scope, owner_id, before_json, after_json, created_at
           FROM compaction_events
          WHERE session_id = ?
          ORDER BY created_at DESC, id DESC`,
      )
      .all(sessionId) as PruneRow[];
    if (rows.length === 0) return { deleted: 0, slimmedSnapshots: 0 };

    const baselineByOwner = new Map<string, number>();
    for (const row of rows) {
      const key = `${row.scope}\u0000${row.owner_id}`;
      if (row.after_json !== null && !baselineByOwner.has(key)) {
        baselineByOwner.set(key, row.id);
      }
    }
    // 条数和年龄同时生效：超过 N 条或超过保留天数都删除，只白名单保 replay 基线。
    const baselineIds = new Set(baselineByOwner.values());
    const cutoff = retentionDays > 0 ? Date.now() - retentionDays * 86_400_000 : undefined;
    const deleteIds: number[] = [];
    rows.forEach((row, index) => {
      if (baselineIds.has(row.id)) return;
      if (index >= maxEvents || (cutoff !== undefined && row.created_at < cutoff)) {
        deleteIds.push(row.id);
      }
    });

    const deleteSet = new Set(deleteIds);
    const slimIds = rows
      .filter((row) => !deleteSet.has(row.id) && !baselineIds.has(row.id))
      .filter((row) => row.before_json !== null || row.after_json !== null)
      .map((row) => row.id);
    if (deleteIds.length === 0 && slimIds.length === 0) {
      return { deleted: 0, slimmedSnapshots: 0 };
    }

    const deleteStmt = this.db.prepare('DELETE FROM compaction_events WHERE id = ?');
    const slimStmt = this.db.prepare(
      'UPDATE compaction_events SET before_json = NULL, after_json = NULL WHERE id = ?',
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of deleteIds) deleteStmt.run(id);
      for (const id of slimIds) slimStmt.run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* rollback 失败不掩盖原始错误 */
      }
      throw e;
    }
    return { deleted: deleteIds.length, slimmedSnapshots: slimIds.length };
  }

  /** 全局保留清理：对每个 session 执行 pruneSession（删除超限事件并瘦身保留快照）。 */
  pruneAll(
    opts: Pick<CompactionEventStoreOptions, 'maxEventsPerSession' | 'retentionDays'> = {},
  ): { deleted: number; slimmedSnapshots: number } {
    const sessions = this.db
      .prepare('SELECT DISTINCT session_id FROM compaction_events')
      .all() as Array<{ session_id: string }>;
    let deleted = 0;
    let slimmedSnapshots = 0;
    for (const row of sessions) {
      const res = this.pruneSession(row.session_id, opts);
      deleted += res.deleted;
      slimmedSnapshots += res.slimmedSnapshots;
    }
    return { deleted, slimmedSnapshots };
  }

  listBySession(sessionId: string, limit = 50): CompactionEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM compaction_events
          WHERE session_id = ?
          ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(sessionId, Math.max(1, Math.min(200, limit))) as RawEventRow[];
    return rows.map(rowToEvent).filter((event): event is CompactionEvent => !!event);
  }

  latest(
    sessionId: string,
    scope?: CompactionEvent['scope'],
    ownerId?: string,
  ): CompactionEvent | undefined {
    const conditions = ['session_id = ?'];
    const params: unknown[] = [sessionId];
    if (scope) {
      conditions.push('scope = ?');
      params.push(scope);
    }
    if (ownerId) {
      conditions.push('owner_id = ?');
      params.push(ownerId);
    }
    const row = this.db
      .prepare(
        `SELECT * FROM compaction_events
          WHERE ${conditions.join(' AND ')}
          ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(...params) as RawEventRow | undefined;
    return row ? rowToEvent(row) : undefined;
  }

  /** 返回最近一次压缩后的完整 history 快照。 */
  replayLatest(sessionId: string, scope?: CompactionEvent['scope'], ownerId?: string): readonly Message[] | undefined {
    return this.latest(sessionId, scope, ownerId)?.afterMessages;
  }
}
