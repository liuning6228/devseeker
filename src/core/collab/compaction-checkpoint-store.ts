/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 会话压缩检查点持久化（v3.6.1）
 *
 * history 已写回压缩结果；这里保留 summary + 被替换的原始消息，
 * 供审计、排障和后续回放投影使用。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type { Message } from '../../providers/types.js';

export interface CompactionCheckpointUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens?: number;
}

export interface CompactionCheckpoint {
  readonly id: string;
  readonly scope: 'main' | 'member';
  readonly ownerId: string;
  readonly sessionId?: string;
  readonly taskId?: string;
  readonly summary: string;
  readonly summaryBytes: number;
  readonly removedMessages: readonly Message[];
  readonly reason: 'semantic-byte' | 'semantic-turn' | 'mechanical-heavy' | 'mechanical-byte';
  readonly rangeStart?: number;
  readonly rangeEnd?: number;
  readonly providerId?: string;
  readonly model?: string;
  readonly usage?: CompactionCheckpointUsage;
  readonly beforeBytes?: number;
  readonly afterBytes?: number;
  readonly marker?: string;
  readonly createdAt: number;
}

interface RawRow {
  id: string;
  scope: string;
  owner_id: string;
  session_id: string | null;
  task_id: string | null;
  summary: string;
  summary_bytes: number;
  removed_count: number;
  removed_json: string;
  reason: string;
  range_start: number | null;
  range_end: number | null;
  provider_id: string | null;
  model: string | null;
  usage_json: string | null;
  before_bytes: number | null;
  after_bytes: number | null;
  marker: string | null;
  created_at: number;
}

function parseUsage(raw: string | null): CompactionCheckpointUsage | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as CompactionCheckpointUsage;
    return Number.isFinite(parsed?.promptTokens) && Number.isFinite(parsed?.completionTokens)
      ? {
          promptTokens: parsed.promptTokens,
          completionTokens: parsed.completionTokens,
          ...(parsed.cachedTokens !== undefined ? { cachedTokens: parsed.cachedTokens } : {}),
        }
      : undefined;
  } catch {
    return undefined;
  }
}

function rowToCheckpoint(row: RawRow): CompactionCheckpoint | undefined {
  try {
    const removed = JSON.parse(row.removed_json) as Message[];
    if (!Array.isArray(removed)) return undefined;
    const usage = parseUsage(row.usage_json);
    return {
      id: row.id,
      scope: row.scope === 'member' ? 'member' : 'main',
      ownerId: row.owner_id,
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      ...(row.task_id ? { taskId: row.task_id } : {}),
      summary: row.summary,
      summaryBytes: row.summary_bytes,
      removedMessages: removed,
      reason: row.reason as CompactionCheckpoint['reason'],
      ...(row.range_start !== null ? { rangeStart: row.range_start } : {}),
      ...(row.range_end !== null ? { rangeEnd: row.range_end } : {}),
      ...(row.provider_id ? { providerId: row.provider_id } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(usage ? { usage } : {}),
      ...(row.before_bytes !== null ? { beforeBytes: row.before_bytes } : {}),
      ...(row.after_bytes !== null ? { afterBytes: row.after_bytes } : {}),
      ...(row.marker ? { marker: row.marker } : {}),
      createdAt: row.created_at,
    };
  } catch {
    return undefined;
  }
}

export class CompactionCheckpointStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  save(cp: CompactionCheckpoint): boolean {
    const r = this.db
      .prepare(
        `INSERT OR REPLACE INTO compaction_checkpoints
           (id, scope, owner_id, session_id, task_id, summary, summary_bytes, removed_count,
            removed_json, reason, range_start, range_end, provider_id, model, usage_json,
            before_bytes, after_bytes, marker, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        cp.id,
        cp.scope,
        cp.ownerId,
        cp.sessionId ?? null,
        cp.taskId ?? null,
        cp.summary,
        cp.summaryBytes,
        cp.removedMessages.length,
        JSON.stringify(cp.removedMessages),
        cp.reason,
        cp.rangeStart ?? null,
        cp.rangeEnd ?? null,
        cp.providerId ?? null,
        cp.model ?? null,
        cp.usage ? JSON.stringify(cp.usage) : null,
        cp.beforeBytes ?? null,
        cp.afterBytes ?? null,
        cp.marker ?? null,
        cp.createdAt,
      ) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  }

  list(scope: CompactionCheckpoint['scope'], ownerId: string, limit = 20): CompactionCheckpoint[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM compaction_checkpoints
          WHERE scope = ? AND owner_id = ?
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(scope, ownerId, Math.max(1, Math.min(200, limit))) as RawRow[];
    return rows.map(rowToCheckpoint).filter((c): c is CompactionCheckpoint => !!c);
  }

  latest(scope: CompactionCheckpoint['scope'], ownerId: string): CompactionCheckpoint | undefined {
    return this.list(scope, ownerId, 1)[0];
  }

  /** 按会话列出主/成员检查点（审计视图用）。 */
  listBySession(sessionId: string, limit = 50): CompactionCheckpoint[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM compaction_checkpoints
          WHERE session_id = ?
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(sessionId, Math.max(1, Math.min(200, limit))) as RawRow[];
    return rows.map(rowToCheckpoint).filter((c): c is CompactionCheckpoint => !!c);
  }

  /**
   * 全局保留清理：按 (scope, owner_id) 保留最近 maxPerOwner 条，并删除超过 retentionDays 的记录。
   *
   * 该表此前只在写入时 upsert，没有任何 GC 入口；一次长任务可积累上千条
   * 携带 removed_json 的检查点（实测单会话 1900+ 条 / 50MB+）。
   */
  pruneAll(opts: {
    maxPerOwner?: number;
    retentionDays?: number;
  } = {}): { removed: number } {
    const maxPerOwner = Math.max(1, Math.floor(opts.maxPerOwner ?? 50));
    const retentionDays = Math.max(0, Math.floor(opts.retentionDays ?? 30));
    const cutoff = retentionDays > 0 ? Date.now() - retentionDays * 86_400_000 : undefined;

    const countChanges = (r: { changes?: number | bigint } | undefined): number =>
      Number(r?.changes ?? 0);

    let removed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (cutoff !== undefined) {
        removed += countChanges(
          this.db.prepare('DELETE FROM compaction_checkpoints WHERE created_at < ?').run(cutoff) as
            { changes?: number | bigint },
        );
      }
      const owners = this.db
        .prepare('SELECT DISTINCT scope, owner_id FROM compaction_checkpoints')
        .all() as Array<{ scope: string; owner_id: string }>;
      const deleteStmt = this.db.prepare(
        `DELETE FROM compaction_checkpoints
          WHERE scope = ? AND owner_id IS ?
            AND id NOT IN (
              SELECT id FROM compaction_checkpoints
               WHERE scope = ? AND owner_id IS ?
               ORDER BY created_at DESC
               LIMIT ?
            )`,
      );
      for (const owner of owners) {
        removed += countChanges(
          deleteStmt.run(
            owner.scope,
            owner.owner_id,
            owner.scope,
            owner.owner_id,
            maxPerOwner,
          ) as { changes?: number | bigint },
        );
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return { removed };
  }
}
