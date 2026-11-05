/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  InMemoryDb,
  applyMigrations,
  openSqliteDatabase,
  type SqliteDatabaseLike,
} from '../../src/core/storage/sqlite-db.js';
import { Mailbox, defaultPriorityFor, isEmptyDrain } from '../../src/core/collab/mailbox.js';

async function makeDb(dir: string): Promise<SqliteDatabaseLike> {
  const db = await openSqliteDatabase({ dbPath: join(dir, 'mb-test.sqlite') });
  if (db instanceof InMemoryDb) throw new Error('SQLite 不可用');
  applyMigrations(db);
  return db;
}

const BASE = {
  agentId: 'agent-1',
  threadKey: 'group--dev',
};

describe('Mailbox（P2 投递与安全点）', () => {
  let db: SqliteDatabaseLike;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-mb-'));
    db = await makeDb(tmpDir);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('开关关闭：drain 首行返回空（契约 C1）', () => {
    const mb = new Mailbox(db, false);
    mb.enqueue({ ...BASE, messageId: 'm1', priority: 'P0', queuedAt: 1 });
    const r = mb.drainAtSafePoint('agent-1', {
      point: 'turn-boundary', turn: 1, allowPriorities: ['P0', 'P1'], maxItems: 3,
    });
    expect(r.batch).toHaveLength(0);
    expect(isEmptyDrain(r)).toBe(true);
    // 入队仍生效（关闭态不影响记录）
    expect(mb.pendingCount('agent-1')).toBe(1);
  });

  it('按优先级排序：P0 先于 P1 先于 P2', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'p2', priority: 'P2', queuedAt: 1 });
    mb.enqueue({ ...BASE, messageId: 'p0', priority: 'P0', queuedAt: 2 });
    mb.enqueue({ ...BASE, messageId: 'p1', priority: 'P1', queuedAt: 3 });
    const r = mb.drainAtSafePoint('agent-1', {
      point: 'turn-boundary', turn: 7, allowPriorities: ['P0', 'P1', 'P2'], maxItems: 10,
    });
    expect(r.batch.map((e) => e.messageId)).toEqual(['p0', 'p1', 'p2']);
  });

  it('只消费 allowPriorities 内的优先级', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'p0', priority: 'P0', queuedAt: 1 });
    mb.enqueue({ ...BASE, messageId: 'p2', priority: 'P2', queuedAt: 2 });
    const r = mb.drainAtSafePoint('agent-1', {
      point: 'turn-boundary', turn: 1, allowPriorities: ['P0', 'P1'], maxItems: 10,
    });
    expect(r.batch.map((e) => e.messageId)).toEqual(['p0']);
    expect(mb.pendingCount('agent-1')).toBe(1); // p2 仍在排队
  });

  it('maxItems 截断，但 P0 永不截断', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'p0a', priority: 'P0', queuedAt: 1 });
    mb.enqueue({ ...BASE, messageId: 'p0b', priority: 'P0', queuedAt: 2 });
    for (let i = 0; i < 5; i++) {
      mb.enqueue({ ...BASE, messageId: `p1-${i}`, priority: 'P1', queuedAt: 10 + i });
    }
    const r = mb.drainAtSafePoint('agent-1', {
      point: 'turn-boundary', turn: 1, allowPriorities: ['P0', 'P1'], maxItems: 3,
    });
    // 2 个 P0 + 1 个 P1（room = 3 - 2）
    expect(r.batch).toHaveLength(3);
    expect(r.batch.filter((e) => e.priority === 'P0')).toHaveLength(2);
    expect(r.batch.filter((e) => e.priority === 'P1')).toHaveLength(1);
  });

  it('合并窗口：同线程相邻条目合并为一条', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'a', priority: 'P2', queuedAt: 1000 });
    mb.enqueue({ ...BASE, messageId: 'b', priority: 'P2', queuedAt: 1200 });
    mb.enqueue({ ...BASE, messageId: 'c', priority: 'P2', queuedAt: 3000 });
    const r = mb.drainAtSafePoint('agent-1', {
      point: 'turn-boundary', turn: 1, allowPriorities: ['P2'], maxItems: 10,
      coalesceWindowMs: 500,
    });
    // 1000 与 1200 合并；3000 超出窗口单独
    expect(r.batch).toHaveLength(2);
    expect(r.batch[0]?.coalescedCount).toBe(2);
    expect(r.coalesced).toBe(1);
  });

  it('重复入队幂等', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'x', priority: 'P2', queuedAt: 1 });
    mb.enqueue({ ...BASE, messageId: 'x', priority: 'P2', queuedAt: 1 });
    expect(mb.pendingCount('agent-1')).toBe(1);
  });

  it('drain 后状态为 delivered 且写入 safePoint', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'm', priority: 'P1', queuedAt: 1 });
    mb.drainAtSafePoint('agent-1', {
      point: 'turn-boundary', turn: 7, allowPriorities: ['P1'], maxItems: 5,
    });
    const entry = mb.getEntry('agent-1', 'm');
    expect(entry?.state).toBe('delivered');
    expect(entry?.safePoint).toBe('turn-boundary@turn=7');
    expect(entry?.deliveredAt).toBeGreaterThan(0);
  });

  it('digest 只降级 P2/P3', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'p1', priority: 'P1', queuedAt: 1 });
    mb.enqueue({ ...BASE, messageId: 'p2', priority: 'P2', queuedAt: 2 });
    mb.enqueue({ ...BASE, messageId: 'p3', priority: 'P3', queuedAt: 3 });
    const n = mb.digest('agent-1');
    expect(n).toBe(2);
    expect(mb.getEntry('agent-1', 'p1')?.state).toBe('queued');
    expect(mb.getEntry('agent-1', 'p2')?.state).toBe('digested');
    expect(mb.getEntry('agent-1', 'p3')?.state).toBe('digested');
  });

  it('markConsumed 写入 impact', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'm', priority: 'P1', queuedAt: 1 });
    mb.drainAtSafePoint('agent-1', {
      point: 'turn-boundary', turn: 1, allowPriorities: ['P1'], maxItems: 5,
    });
    mb.markConsumed('agent-1', 'm', JSON.stringify({ kind: 'note', note: '保留旧签名' }));
    expect(mb.getEntry('agent-1', 'm')?.state).toBe('consumed');
  });
});

describe('defaultPriorityFor', () => {
  it('系统/任务/方案 → P1；进度 → P3；文本 → P2', () => {
    expect(defaultPriorityFor('system')).toBe('P1');
    expect(defaultPriorityFor('task_assign')).toBe('P1');
    expect(defaultPriorityFor('org_plan')).toBe('P1');
    expect(defaultPriorityFor('progress')).toBe('P3');
    expect(defaultPriorityFor('text')).toBe('P2');
    expect(defaultPriorityFor('code_change')).toBe('P2');
  });
});
