/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 会话库保留清理 + VACUUM
 *
 * 背景：会话库长期只增不减。实测 `devseeker.sqlite` 中：
 * - compaction_checkpoints 1900+ 条 / 55MB（无任何 GC 入口）
 * - session_events 3500+ 条 / 32MB
 * - compaction_events 100+ 条 / 25MB（快照 JSON 很大）
 *
 * 策略（与既有 store 默认值对齐）：
 * - compaction_checkpoints：每 (scope, owner) 最近 50 条 + 30 天
 * - session_events：每流最近 200 条 + 14 天（沿用 pruneSession 的压缩基线逻辑）
 * - compaction_events：每 session 最近 50 条 + 30 天，并瘦身保留事件的 before/after 快照
 *
 * 删除后按 freelist 比例决定是否 VACUUM（大库 + 碎片超过阈值才做，避免无意义重建）。
 */

import type { SqliteDatabaseLike } from './sqlite-db.js';
import { CompactionCheckpointStore } from '../collab/compaction-checkpoint-store.js';
import { SessionEventStore } from '../collab/session-event-store.js';
import { CompactionEventStore } from '../collab/compaction-event-store.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('storage.maintenance');

export interface SessionMaintenanceOptions {
  maxCheckpointsPerOwner?: number;
  checkpointRetentionDays?: number;
  maxSessionEventsPerStream?: number;
  sessionEventsRetentionDays?: number;
  maxCompactionEventsPerSession?: number;
  compactionEventsRetentionDays?: number;
  /** 低于该体积不做 VACUUM（默认 20MB） */
  minVacuumBytes?: number;
  /** freelist 占比达到该值才 VACUUM（默认 5%） */
  minFreeRatio?: number;
  /** 删除+瘦身行数达到该值也 VACUUM（默认 200；WAL 下 freelist 可能暂不反映） */
  minRemovedRows?: number;
}

export interface SessionMaintenanceResult {
  removedCheckpoints: number;
  removedSessionEvents: number;
  removedCompactionEvents: number;
  slimmedCompactionEvents: number;
  vacuumAttempted: boolean;
  vacuumed: boolean;
  beforeBytes: number;
  afterBytes: number;
}

function pragmaNumber(db: SqliteDatabaseLike, name: string): number {
  try {
    const rows = db.pragma(name);
    if (Array.isArray(rows) && rows[0]) {
      const v = (rows[0] as Record<string, unknown>)[name];
      return Number(v ?? 0);
    }
    if (typeof rows === 'number') return rows;
  } catch {
    /* ignore */
  }
  return 0;
}

function dbSizeBytes(db: SqliteDatabaseLike): number {
  return pragmaNumber(db, 'page_count') * pragmaNumber(db, 'page_size');
}

export function runSessionMaintenance(
  db: SqliteDatabaseLike,
  opts: SessionMaintenanceOptions = {},
): SessionMaintenanceResult {
  const beforeBytes = dbSizeBytes(db);

  const removedCheckpoints = new CompactionCheckpointStore(db).pruneAll({
    maxPerOwner: opts.maxCheckpointsPerOwner ?? 50,
    retentionDays: opts.checkpointRetentionDays ?? 30,
  }).removed;

  const removedSessionEvents = new SessionEventStore(db).pruneAll({
    maxEventsPerStream: opts.maxSessionEventsPerStream ?? 200,
    retentionDays: opts.sessionEventsRetentionDays ?? 14,
  }).deleted;

  const compactionPrune = new CompactionEventStore(db).pruneAll({
    maxEventsPerSession: opts.maxCompactionEventsPerSession ?? 50,
    retentionDays: opts.compactionEventsRetentionDays ?? 30,
  });

  const removedRows =
    removedCheckpoints + removedSessionEvents + compactionPrune.deleted + compactionPrune.slimmedSnapshots;

  // 删除/瘦身后重新评估碎片；大库 + 碎片比例高才 VACUUM
  const sizeBytes = dbSizeBytes(db);
  const freeBytes = pragmaNumber(db, 'freelist_count') * pragmaNumber(db, 'page_size');
  const freeRatio = sizeBytes > 0 ? freeBytes / sizeBytes : 0;
  const minVacuumBytes = opts.minVacuumBytes ?? 20 * 1024 * 1024;
  const minFreeRatio = opts.minFreeRatio ?? 0.05;
  const minRemovedRows = opts.minRemovedRows ?? 200;
  const enoughRows = removedRows >= minRemovedRows;
  const enoughFragmentation = removedRows > 0 && freeRatio >= minFreeRatio;

  let vacuumAttempted = false;
  let vacuumed = false;
  if (sizeBytes >= minVacuumBytes && (enoughRows || enoughFragmentation)) {
    vacuumAttempted = true;
    try {
      db.exec('VACUUM');
      vacuumed = true;
      log.info(
        { beforeBytes, sizeBytes, freeBytes, freeRatio, removedRows },
        'session storage VACUUM completed',
      );
    } catch (e) {
      // 其它窗口持锁 / WAL 忙等：本轮跳过，下次面板打开再试
      log.warn({ err: String(e), beforeBytes, freeRatio }, 'session storage VACUUM skipped (database busy)');
    }
  }

  return {
    removedCheckpoints,
    removedSessionEvents,
    removedCompactionEvents: compactionPrune.deleted,
    slimmedCompactionEvents: compactionPrune.slimmedSnapshots,
    vacuumAttempted,
    vacuumed,
    beforeBytes,
    afterBytes: dbSizeBytes(db),
  };
}
