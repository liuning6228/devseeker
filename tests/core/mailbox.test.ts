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

  it('v1.6 · pendingCountByPriority 只数指定优先级的 queued 条目', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ ...BASE, messageId: 'p1-a', priority: 'P1', queuedAt: 1 });
    mb.enqueue({ ...BASE, messageId: 'p1-b', priority: 'P1', queuedAt: 2 });
    mb.enqueue({ ...BASE, messageId: 'p3', priority: 'P3', queuedAt: 3 });
    expect(mb.pendingCount('agent-1')).toBe(3);
    expect(mb.pendingCountByPriority('agent-1', ['P0', 'P1'])).toBe(2);
    expect(mb.pendingCountByPriority('agent-1', ['P0'])).toBe(0);
    // 已被安全点取走（delivered）的不再计入：收尾兜底只关心还没被消费的
    mb.drainAtSafePoint('agent-1', {
      point: 'turn-boundary', turn: 1, allowPriorities: ['P0', 'P1'], maxItems: 3,
    });
    expect(mb.pendingCountByPriority('agent-1', ['P0', 'P1'])).toBe(0);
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

describe('Mailbox.gc（v2.1.4 事件驱动清理）', () => {
  let db: SqliteDatabaseLike;
  let tmpDir: string;
  const DAY = 24 * 60 * 60 * 1000;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-mb-gc-'));
    db = await makeDb(tmpDir);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const count = (): number => {
    const row = db.prepare('SELECT COUNT(*) AS n FROM mailboxes').get() as { n: number };
    return row.n;
  };

  /** 直接插行，便于精确控制 queued_at / delivered_at / state */
  const insert = (row: {
    agentId?: string;
    messageId: string;
    priority: string;
    state: string;
    queuedAt: number;
    deliveredAt?: number;
  }): void => {
    const agentId = row.agentId ?? 'agent-1';
    db.prepare(
      `INSERT INTO mailboxes
         (entry_id, agent_id, message_id, thread_key, priority, state, queued_at, delivered_at, coalesced)
       VALUES (?, ?, ?, 'group--dev', ?, ?, ?, ?, 1)`,
    ).run(
      `${agentId}:${row.messageId}`,
      agentId,
      row.messageId,
      row.priority,
      row.state,
      row.queuedAt,
      row.deliveredAt ?? null,
    );
  };

  it('已结算且超期 → 删除；未超期的不动', () => {
    const now = 100 * DAY;
    insert({ messageId: 'old', priority: 'P1', state: 'consumed', queuedAt: now - 20 * DAY, deliveredAt: now - 10 * DAY });
    insert({ messageId: 'new', priority: 'P1', state: 'consumed', queuedAt: now - 2000, deliveredAt: now - 1000 });

    const res = new Mailbox(db, true).gc({ now });
    expect(res.deletedSettled).toBe(1);
    expect(new Mailbox(db, true).getEntry('agent-1', 'old')).toBeUndefined();
    expect(new Mailbox(db, true).getEntry('agent-1', 'new')).toBeDefined();
  });

  it('长期未消费的 P3 → 删除；P1 queued 永不因超期被删', () => {
    const now = 100 * DAY;
    insert({ messageId: 'p3', priority: 'P3', state: 'queued', queuedAt: now - 5 * DAY });
    insert({ messageId: 'p1', priority: 'P1', state: 'queued', queuedAt: now - 5 * DAY });

    const res = new Mailbox(db, true).gc({ now });
    expect(res.deletedStaleP3).toBe(1);
    expect(new Mailbox(db, true).getEntry('agent-1', 'p3')).toBeUndefined();
    expect(new Mailbox(db, true).getEntry('agent-1', 'p1')?.state).toBe('queued');
  });

  it('单 agent 已结算超上限 → 删最旧的，保留最新的 N 条', () => {
    const now = 100 * DAY;
    for (let i = 0; i < 5; i++) {
      insert({
        messageId: `m${i}`,
        priority: 'P1',
        state: 'consumed',
        queuedAt: now - 5000 + i,
        deliveredAt: now - 5000 + i,
      });
    }

    const res = new Mailbox(db, true).gc({ now, maxSettledPerAgent: 2 });
    expect(res.deletedOverCap).toBe(3);
    const mb = new Mailbox(db, true);
    expect(mb.getEntry('agent-1', 'm0')).toBeUndefined();
    expect(mb.getEntry('agent-1', 'm1')).toBeUndefined();
    expect(mb.getEntry('agent-1', 'm2')).toBeUndefined();
    expect(mb.getEntry('agent-1', 'm3')).toBeDefined();
    expect(mb.getEntry('agent-1', 'm4')).toBeDefined();
  });

  it('无事可清 → 全零，不抛错', () => {
    const res = new Mailbox(db, true).gc({ now: 1 });
    expect(res).toEqual({ deletedSettled: 0, deletedStaleP3: 0, deletedOverCap: 0 });
    expect(count()).toBe(0);
  });
});

describe('Mailbox.pendingByThread（v2.1.9 收件箱徽标）', () => {
  let db: SqliteDatabaseLike;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-mb-inbox-'));
    db = await makeDb(tmpDir);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const enqueue = (mb: Mailbox, threadKey: string, messageId: string, priority: 'P0' | 'P1' | 'P2' = 'P1'): void => {
    mb.enqueue({ agentId: 'leader', messageId, threadKey, priority, queuedAt: Date.now() });
  };

  it('空邮箱 → total 0，byThread 为空', () => {
    expect(new Mailbox(db, true).pendingByThread('leader')).toEqual({ total: 0, byThread: [] });
  });

  it('按线程分组并按条数降序', () => {
    const mb = new Mailbox(db, true);
    enqueue(mb, 'dm--a', 'm1');
    enqueue(mb, 'dm--a', 'm2');
    enqueue(mb, 'dm--b', 'm3');
    expect(mb.pendingByThread('leader')).toEqual({
      total: 3,
      byThread: [
        { threadKey: 'dm--a', count: 2 },
        { threadKey: 'dm--b', count: 1 },
      ],
    });
  });

  it('已 delivered 的不计入（否则徽标永远消不掉）', () => {
    const mb = new Mailbox(db, true);
    enqueue(mb, 'dm--a', 'm1');
    enqueue(mb, 'dm--a', 'm2');
    mb.drainAtSafePoint('leader', {
      point: 'turn-boundary', turn: 1, allowPriorities: ['P1'], maxItems: 5,
    });
    expect(mb.pendingByThread('leader').total).toBe(0);
  });

  it('其它 agent 的邮箱不影响 leader 计数', () => {
    const mb = new Mailbox(db, true);
    mb.enqueue({ agentId: 'agent-1', messageId: 'x', threadKey: 'dm--a', priority: 'P1', queuedAt: 1 });
    expect(mb.pendingByThread('leader').total).toBe(0);
    expect(mb.pendingByThread('agent-1').total).toBe(1);
  });
});
