/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, openSqliteDatabase, type SqliteDatabaseLike } from '../../src/core/storage/sqlite-db.js';
import { CompactionEventStore } from '../../src/core/collab/compaction-event-store.js';

describe('CompactionEventStore', () => {
  let dir: string;
  let db: SqliteDatabaseLike;
  let store: CompactionEventStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'compaction-event-'));
    db = await openSqliteDatabase({ dbPath: join(dir, 'test.sqlite') });
    applyMigrations(db);
    store = new CompactionEventStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('追加事件并回放最近的 after history', () => {
    const id = store.append({
      sessionId: 's1',
      scope: 'main',
      ownerId: 's1',
      taskId: 't1',
      reason: 'semantic-byte',
      summary: 'summary',
      removedMessages: [{ role: 'user', content: 'old' }],
      beforeMessages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'old' },
      ],
      afterMessages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '<compacted-summary>summary</compacted-summary>' },
      ],
      providerId: 'p',
      model: 'm',
      usage: { promptTokens: 10, completionTokens: 2 },
      beforeBytes: 100,
      afterBytes: 40,
      marker: '<compacted-summary>',
      baseEventSeq: 42,
      createdAt: 100,
    });
    expect(id).toBeGreaterThan(0);

    const list = store.listBySession('s1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id,
      sessionId: 's1',
      taskId: 't1',
      reason: 'semantic-byte',
      baseEventSeq: 42,
      afterMessages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '<compacted-summary>summary</compacted-summary>' },
      ],
    });
    expect(store.replayLatest('s1')).toEqual(list[0]!.afterMessages);
  });

  it('latest 支持按 scope/owner 过滤', () => {
    store.append({
      sessionId: 's1',
      scope: 'main',
      ownerId: 's1',
      reason: 'mechanical-heavy',
      summary: 'main',
      removedMessages: [],
      afterMessages: [{ role: 'user', content: 'main-after' }],
      createdAt: 100,
    });
    store.append({
      sessionId: 's1',
      scope: 'member',
      ownerId: 'm1',
      reason: 'semantic-turn',
      summary: 'member',
      removedMessages: [],
      afterMessages: [{ role: 'user', content: 'member-after' }],
      createdAt: 200,
    });
    expect(store.latest('s1')?.afterMessages?.[0]?.content).toBe('member-after');
    expect(store.latest('s1', 'main', 's1')?.afterMessages?.[0]?.content).toBe('main-after');
  });

  it('按 maxEventsPerSession 保留最近事件，并保留 replay 基线', () => {
    const limited = new CompactionEventStore(db, {
      maxEventsPerSession: 2,
      retentionDays: 0,
    });
    for (let i = 0; i < 5; i++) {
      limited.append({
        sessionId: 's-limit',
        scope: 'main',
        ownerId: 's-limit',
        reason: 'semantic-byte',
        summary: `s${i}`,
        removedMessages: [],
        afterMessages: [{ role: 'user', content: `after-${i}` }],
        createdAt: 100 + i,
      });
    }
    const rows = limited.listBySession('s-limit', 10);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.summary).toBe('s4');
    expect(rows[0]?.afterMessages).toBeDefined();
  });

  it('旧事件只保留 removed/summary，不保留 before/after 快照', () => {
    const slimmed = new CompactionEventStore(db, {
      maxEventsPerSession: 10,
      retentionDays: 0,
    });
    for (let i = 0; i < 3; i++) {
      slimmed.append({
        sessionId: 's-slim',
        scope: 'main',
        ownerId: 's-slim',
        reason: 'semantic-byte',
        summary: `s${i}`,
        removedMessages: [{ role: 'user', content: `removed-${i}` }],
        beforeMessages: [{ role: 'user', content: `before-${i}` }],
        afterMessages: [{ role: 'user', content: `after-${i}` }],
        createdAt: 100 + i,
      });
    }
    // append 时已经执行过 prune；这里验证旧事件快照确实被清空。
    const result = slimmed.pruneSession('s-slim');
    expect(result.deleted).toBe(0);
    const rows = slimmed.listBySession('s-slim', 10);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.afterMessages).toBeDefined();
    expect(rows[1]?.afterMessages).toBeUndefined();
    expect(rows[1]?.beforeMessages).toBeUndefined();
    expect(rows[1]?.removedMessages).toHaveLength(1);
  });

  it('按 retentionDays 删除超期旧事件，但保留最新基线', () => {
    const aged = new CompactionEventStore(db, {
      maxEventsPerSession: 10,
      retentionDays: 1,
    });
    const now = Date.now();
    aged.append({
      sessionId: 's-age',
      scope: 'main',
      ownerId: 's-age',
      reason: 'semantic-byte',
      summary: 'old',
      removedMessages: [],
      afterMessages: [{ role: 'user', content: 'old-after' }],
      createdAt: now - 3 * 86_400_000,
    });
    aged.append({
      sessionId: 's-age',
      scope: 'main',
      ownerId: 's-age',
      reason: 'semantic-byte',
      summary: 'new',
      removedMessages: [],
      afterMessages: [{ role: 'user', content: 'new-after' }],
      createdAt: now,
    });
    const rows = aged.listBySession('s-age', 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.summary).toBe('new');
    expect(rows[0]?.afterMessages?.[0]?.content).toBe('new-after');
  });
});
