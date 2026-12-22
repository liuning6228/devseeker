/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3, { type Database as BSqliteDb } from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  SCHEMA_V10,
  applyMigrations,
  openSqliteDatabase,
  type SqliteDatabaseLike,
  type SqliteStmtLike,
} from '../../src/core/storage/sqlite-db.js';
import { CompactionCheckpointStore } from '../../src/core/collab/compaction-checkpoint-store.js';

function wrapSqlite(raw: BSqliteDb): SqliteDatabaseLike {
  return {
    exec: (sql: string) => { raw.exec(sql); return undefined; },
    prepare: (sql: string): SqliteStmtLike => {
      const stmt = raw.prepare(sql);
      return {
        run: (...params: unknown[]) => stmt.run(...params),
        get: (...params: unknown[]) => stmt.get(...params),
        all: (...params: unknown[]) => stmt.all(...params),
        iterate: (...params: unknown[]) => stmt.iterate(...params) as IterableIterator<unknown>,
      };
    },
    pragma: (q: string) => raw.pragma(q),
    close: () => raw.close(),
  };
}

describe('CompactionCheckpointStore', () => {
  let dir: string;
  let db: SqliteDatabaseLike;
  let store: CompactionCheckpointStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'compaction-cp-'));
    db = await openSqliteDatabase({ dbPath: join(dir, 'test.sqlite') });
    applyMigrations(db);
    store = new CompactionCheckpointStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves and lists checkpoints with original messages', () => {
    store.save({
      id: 'cp-1',
      scope: 'main',
      ownerId: 's1',
      sessionId: 'session-1',
      taskId: 't1',
      summary: 'summary',
      summaryBytes: 7,
      removedMessages: [{ role: 'user', content: 'old' }],
      reason: 'semantic-byte',
      rangeStart: 1,
      rangeEnd: 5,
      providerId: 'deepseek:llm:L1',
      model: 'deepseek-v4-flash',
      usage: { promptTokens: 900, completionTokens: 80, cachedTokens: 200 },
      beforeBytes: 12000,
      afterBytes: 3000,
      marker: '<compacted-summary>',
      createdAt: 100,
    });
    store.save({
      id: 'cp-2',
      scope: 'member',
      ownerId: 'm1',
      sessionId: 'session-1',
      summary: 'member summary',
      summaryBytes: 14,
      removedMessages: [{ role: 'tool', content: 'output', toolCallId: 'c' }],
      reason: 'mechanical-heavy',
      createdAt: 200,
    });

    const list = store.list('main', 's1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'cp-1',
      sessionId: 'session-1',
      summary: 'summary',
      removedMessages: [{ role: 'user', content: 'old' }],
      rangeStart: 1,
      rangeEnd: 5,
      providerId: 'deepseek:llm:L1',
      model: 'deepseek-v4-flash',
      usage: { promptTokens: 900, completionTokens: 80, cachedTokens: 200 },
      beforeBytes: 12000,
      afterBytes: 3000,
      marker: '<compacted-summary>',
    });
    expect(store.latest('member', 'm1')?.reason).toBe('mechanical-heavy');
    expect(store.list('main', 'missing')).toEqual([]);
    expect(store.listBySession('session-1').map((cp) => cp.id)).toEqual(['cp-2', 'cp-1']);
  });

  it('将已有 v10 检查点表迁移到最新版本', () => {
    const raw = new BetterSqlite3(join(dir, 'legacy-v10.sqlite'));
    try {
      raw.exec(SCHEMA_V10);
      raw.pragma('user_version = 10');
      const db = wrapSqlite(raw);
      applyMigrations(db);

      expect(raw.pragma('user_version')).toEqual([{ user_version: CURRENT_SCHEMA_VERSION }]);
      const columns = raw.pragma('table_info(compaction_checkpoints)') as Array<{ name: string }>;
      const names = columns.map((c) => c.name);
      expect(names).toEqual(expect.arrayContaining([
        'session_id', 'range_start', 'range_end', 'provider_id', 'model',
        'usage_json', 'before_bytes', 'after_bytes', 'marker',
      ]));

      const legacyStore = new CompactionCheckpointStore(db);
      legacyStore.save({
        id: 'cp-legacy',
        scope: 'main',
        ownerId: 's1',
        summary: 'summary',
        summaryBytes: 7,
        removedMessages: [{ role: 'user', content: 'old' }],
        reason: 'mechanical-heavy',
        rangeStart: 1,
        rangeEnd: 3,
        createdAt: 300,
      });
      expect(legacyStore.latest('main', 's1')).toMatchObject({
        id: 'cp-legacy',
        rangeStart: 1,
        rangeEnd: 3,
      });
    } finally {
      raw.close();
    }
  });
});
