/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 会话库保留清理 + VACUUM 测试
 *
 * 覆盖：
 *   - compaction_checkpoints：每 owner 保留最近 50 条 + 30 天
 *   - session_events：每流保留最近 200 条 + 14 天
 *   - 删除后按阈值触发 VACUUM
 */

import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { openSqliteDatabase, type SqliteDatabaseLike } from '../../src/core/storage/sqlite-db.js';
import { runSessionMaintenance } from '../../src/core/storage/session-maintenance.js';
import { CompactionCheckpointStore } from '../../src/core/collab/compaction-checkpoint-store.js';
import type { Message } from '../../src/providers/types.js';
import { makeTempDir } from '../helpers/tmp.js';

const DAY = 86_400_000;

function pragmaNumber(db: SqliteDatabaseLike, name: string): number {
  const rows = db.pragma(name);
  if (Array.isArray(rows) && rows[0]) {
    return Number((rows[0] as Record<string, unknown>)[name] ?? 0);
  }
  return typeof rows === 'number' ? rows : 0;
}

function dbSizeBytes(db: SqliteDatabaseLike): number {
  return pragmaNumber(db, 'page_count') * pragmaNumber(db, 'page_size');
}

describe('session storage maintenance', () => {
  it('清理超量检查点/事件并按阈值 VACUUM', async () => {
    const dir = await makeTempDir('sess-maint-');
    const db = await openSqliteDatabase({ dbPath: path.join(dir, 'sessions.sqlite') });

    const now = Date.now();
    const store = new CompactionCheckpointStore(db);
    const bigMessage = (): Message => ({
      role: 'user',
      content: 'x'.repeat(2_000),
    });

    // 60 条最近 + 1 条超 30 天
    for (let i = 0; i < 60; i++) {
      store.save({
        id: `cp-${i}`,
        scope: 'main',
        ownerId: 'o1',
        sessionId: 's1',
        summary: 's',
        summaryBytes: 1,
        removedMessages: [bigMessage()],
        reason: 'semantic-turn',
        createdAt: now - i * 1_000,
      });
    }
    store.save({
      id: 'cp-old',
      scope: 'main',
      ownerId: 'o1',
      sessionId: 's1',
      summary: 's',
      summaryBytes: 1,
      removedMessages: [bigMessage()],
      reason: 'semantic-turn',
      createdAt: now - 40 * DAY,
    });

    // 5 条超 14 天 + 250 条最近（超过每流 200 上限）
    const ins = db.prepare(
      `INSERT INTO session_events
         (session_id, turn_id, kind, payload_json, created_at, scope, owner_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < 5; i++) {
      ins.run('s1', `old-${i}`, 'turn', '[]', now - 20 * DAY, 'main', 's1');
    }
    for (let i = 0; i < 250; i++) {
      ins.run('s1', `t-${i}`, 'turn', '[]', now - i * 1_000, 'main', 's1');
    }

    const beforeBytes = dbSizeBytes(db);

    const result = runSessionMaintenance(db, { minVacuumBytes: 0, minFreeRatio: 0 });

    expect(result.removedCheckpoints).toBe(11); // 1 过期 + 10 超量
    expect(result.removedSessionEvents).toBe(55); // 5 过期 + 50 超量
    expect(result.vacuumed).toBe(true);
    expect(result.afterBytes).toBeLessThanOrEqual(beforeBytes);

    const cpCount = (db.prepare('SELECT COUNT(*) AS c FROM compaction_checkpoints').get() as { c: number }).c;
    const evCount = (db.prepare('SELECT COUNT(*) AS c FROM session_events').get() as { c: number }).c;
    expect(cpCount).toBe(50);
    expect(evCount).toBe(200);

    await db.close();
  });

  it('node:sqlite 后端同样支持清理 + VACUUM', async () => {
    const FORCE_NODE = 'DEVSEEKER_SQLITE_FORCE_NODE_SQLITE';
    const FORCE_SQLJS = 'DEVSEEKER_SQLITE_FORCE_SQLJS';
    const previousNode = process.env[FORCE_NODE];
    const previousSqlJs = process.env[FORCE_SQLJS];
    process.env[FORCE_NODE] = '1';
    delete process.env[FORCE_SQLJS];
    try {
      const dir = await makeTempDir('sess-maint-node-');
      const db = await openSqliteDatabase({ dbPath: path.join(dir, 'sessions.sqlite') });
      if (db.backend !== 'node:sqlite') {
        await db.close();
        return; // 宿主 Node < 22.5：跳过
      }
      const now = Date.now();
      const store = new CompactionCheckpointStore(db);
      for (let i = 0; i < 55; i++) {
        store.save({
          id: `cp-${i}`,
          scope: 'main',
          ownerId: 'o1',
          sessionId: 's1',
          summary: 's',
          summaryBytes: 1,
          removedMessages: [{ role: 'user', content: 'x' }],
          reason: 'semantic-turn',
          createdAt: now - i * 1_000,
        });
      }
      const result = runSessionMaintenance(db, { minVacuumBytes: 0, minFreeRatio: 0 });
      expect(result.vacuumed).toBe(true);
      const cpCount = (db.prepare('SELECT COUNT(*) AS c FROM compaction_checkpoints').get() as { c: number }).c;
      expect(cpCount).toBe(50);
      await db.close();
    } finally {
      if (previousNode === undefined) delete process.env[FORCE_NODE];
      else process.env[FORCE_NODE] = previousNode;
      if (previousSqlJs === undefined) delete process.env[FORCE_SQLJS];
      else process.env[FORCE_SQLJS] = previousSqlJs;
    }
  });
});
