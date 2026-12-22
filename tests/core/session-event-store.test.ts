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
import { SessionEventStore } from '../../src/core/collab/session-event-store.js';
import { CompactionEventStore } from '../../src/core/collab/compaction-event-store.js';

describe('SessionEventStore', () => {
  let dir: string;
  let db: SqliteDatabaseLike;
  let store: SessionEventStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'session-events-'));
    db = await openSqliteDatabase({ dbPath: join(dir, 'test.sqlite') });
    applyMigrations(db);
    store = new SessionEventStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('追加 turn 事件并按 seq 读取', () => {
    const now = Date.now();
    const s1 = store.appendTurn({
      sessionId: 's1',
      turnId: 's1:1',
      messages: [{ role: 'user', content: 'a' }],
      createdAt: now,
    });
    const s2 = store.appendTurn({
      sessionId: 's1',
      turnId: 's1:2',
      messages: [{ role: 'assistant', content: 'b' }],
      createdAt: now + 1,
    });
    expect(s1).toBeGreaterThan(0);
    expect(s2).toBeGreaterThan(s1);
    expect(store.latestSeq('s1')).toBe(s2);
    expect(store.listAfter('s1', s1).map((e) => e.turnId)).toEqual(['s1:2']);
    expect(store.listAfter('other', 0)).toEqual([]);
  });

  it('空 messages 不写事件', () => {
    expect(store.appendTurn({ sessionId: 's1', messages: [], createdAt: 1 })).toBe(0);
    expect(store.latestSeq('s1')).toBe(0);
  });

  it('按 scope/owner 隔离主 agent 与成员事件流', () => {
    const now = Date.now();
    store.appendTurn({ sessionId: 's1', messages: [{ role: 'user', content: 'main' }], createdAt: now });
    const memberA = store.appendTurn({
      sessionId: 's1', scope: 'member', ownerId: 'agent-a',
      messages: [{ role: 'user', content: 'a' }], createdAt: now + 1,
    });
    store.appendTurn({
      sessionId: 's1', scope: 'member', ownerId: 'agent-b',
      messages: [{ role: 'user', content: 'b' }], createdAt: now + 2,
    });
    expect(store.latestSeq('s1')).toBe(1);
    expect(store.latestSeq('s1', 'member', 'agent-a')).toBe(memberA);
    expect(store.listAfter('s1', 0, 'member', 'agent-a').map((e) => e.messages[0]?.content))
      .toEqual(['a']);
    expect(store.listAfter('s1', 0, 'main', 's1')).toHaveLength(1);
  });

  it('清理压缩基线之前的事件，并按每流上限保留', () => {
    const now = Date.now();
    const mainSeq1 = store.appendTurn({
      sessionId: 's1', messages: [{ role: 'user', content: 'old' }], createdAt: now,
    });
    const mainSeq2 = store.appendTurn({
      sessionId: 's1', messages: [{ role: 'assistant', content: 'old-2' }], createdAt: now + 1,
    });
    const compaction = new CompactionEventStore(db, { maxEventsPerSession: 50, retentionDays: 30 });
    compaction.append({
      sessionId: 's1',
      scope: 'main',
      ownerId: 's1',
      reason: 'mechanical-byte',
      summary: 'base',
      removedMessages: [],
      afterMessages: [{ role: 'user', content: 'base' }],
      baseEventSeq: mainSeq2,
      createdAt: now + 2,
    });
    const afterBase = store.appendTurn({
      sessionId: 's1', messages: [{ role: 'user', content: 'after' }], createdAt: now + 3,
    });
    expect(store.listAfter('s1', 0, 'main', 's1').map((e) => e.seq))
      .toEqual([afterBase]);
    expect(mainSeq2).toBeGreaterThan(mainSeq1);
  });

  it('v3.9.4 · 写入侧幂等：同 turnId+payload 在窗口内重复写入复用已有 seq', () => {
    const now = Date.now();
    const first = store.appendTurn({
      sessionId: 's1',
      turnId: 't1',
      messages: [{ role: 'user', content: 'dup' }],
      createdAt: now,
    });
    const second = store.appendTurn({
      sessionId: 's1',
      turnId: 't1',
      messages: [{ role: 'user', content: 'dup' }],
      createdAt: now + 100,
    });
    expect(second).toBe(first);
    expect(store.listAfter('s1', 0, 'main', 's1')).toHaveLength(1);
    const other = store.appendTurn({
      sessionId: 's1',
      turnId: 't2',
      messages: [{ role: 'assistant', content: 'other' }],
      createdAt: now + 200,
    });
    // 中间插入过其它事件后，即使同 key 在窗口内也不应误判为重复
    const third = store.appendTurn({
      sessionId: 's1',
      turnId: 't1',
      messages: [{ role: 'user', content: 'dup' }],
      createdAt: now + 300,
    });
    expect(third).toBeGreaterThan(other);
    const later = store.appendTurn({
      sessionId: 's1',
      turnId: 't1',
      messages: [{ role: 'user', content: 'dup' }],
      createdAt: now + 10_000,
    });
    expect(later).toBeGreaterThan(third);
    expect(store.listAfter('s1', 0, 'main', 's1')).toHaveLength(4);
  });

  it('每流超过上限时只保留最近事件', () => {
    const now = Date.now();
    const limited = new SessionEventStore(db, { maxEventsPerStream: 2, retentionDays: 0 });
    const seqs: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      seqs.push(limited.appendTurn({
        sessionId: 's2',
        messages: [{ role: 'user', content: `t${i}` }],
        createdAt: now + i,
      }));
    }
    expect(limited.listAfter('s2', 0, 'main', 's2').map((e) => e.seq))
      .toEqual(seqs.slice(-2));
  });
});
