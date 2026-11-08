/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 孤儿协作数据认领（v2.3.1）
 *
 * 用户真实故障：先点「新建团队」→ 团队写到 `session_id='default'` →
 * 发第一条消息时宿主新建会话 `s-xxx` → 侧栏按 `s-xxx` 查 → 团队消失，
 * 看起来就是“点了创建但没创建”。
 *
 * 评审后补的三条约束也一并锁住：
 * - 不按 teams 门控（否则线程会被永久锁在 default）；
 * - 迁移后复核 remaining（sql.js 的 run 会吞异常）；
 * - 进度快照内嵌的 sessionId 要跟着改。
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
import {
  adoptOrphanCollabData,
  resolveCollabSessionId,
} from '../../src/core/collab/session-adopt.js';
import { TeamStore } from '../../src/core/collab/team-store.js';
import { ThreadStore } from '../../src/core/collab/thread-store.js';
import { saveProgressSnapshot, readProgressSnapshot } from '../../src/core/collab/progress.js';

let db: SqliteDatabaseLike;
let tmpDir: string;

beforeEach(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'ds-adopt-'));
  db = await openSqliteDatabase({ dbPath: join(tmpDir, 'a.sqlite') });
  if (db instanceof InMemoryDb) throw new Error('SQLite 不可用');
  applyMigrations(db);
});

afterEach(() => {
  try { db?.close(); } catch { /* ignore */ }
  rmSync(tmpDir, { recursive: true, force: true });
});

function insertTeam(teamId: string, sessionId: string, createdAt: number): void {
  db.prepare(
    `INSERT INTO teams (team_id, session_id, name, phase, leader_id, member_ids, created_at, updated_at)
     VALUES (?, ?, 'T', 'requirement', ?, '[]', ?, ?)`,
  ).run(teamId, sessionId, `leader-${teamId}`, createdAt, createdAt);
}

function insertThread(threadKey: string, sessionId: string, createdAt: number): void {
  db.prepare(
    `INSERT INTO threads (thread_key, session_id, kind, mode, participants, seq, created_at, updated_at, archived)
     VALUES (?, ?, 'user-agent', 'team', '[]', 0, ?, ?, 0)`,
  ).run(threadKey, sessionId, createdAt, createdAt);
}

function insertEvent(eventId: string, sessionId: string, ts: number): void {
  db.prepare(
    `INSERT INTO work_events (event_id, session_id, agent_id, type, ts, turn, payload)
     VALUES (?, ?, 'leader', 'phase_change', ?, 0, '{}')`,
  ).run(eventId, sessionId, ts);
}

const count = (sql: string, ...args: unknown[]): number =>
  (db.prepare(sql).get(...args) as { n: number }).n;

describe('resolveCollabSessionId（纯函数）', () => {
  it('宿主有会话 → 一律用宿主（忽略 UI 的 default 兑底）', () => {
    expect(resolveCollabSessionId('s-1', 'default')).toBe('s-1');
    expect(resolveCollabSessionId('s-1', 's-9')).toBe('s-1');
  });

  it('宿主无会话 → 采信 UI 的真实 id', () => {
    expect(resolveCollabSessionId(undefined, 's-9')).toBe('s-9');
  });

  it('宿主无会话且 UI 只给 default → 保持 default（读历史残留用）', () => {
    expect(resolveCollabSessionId(undefined, 'default')).toBe('default');
    expect(resolveCollabSessionId(undefined, undefined)).toBe('default');
    expect(resolveCollabSessionId(undefined, '')).toBe('default');
  });
});

describe('adoptOrphanCollabData', () => {
  it('把 default 下的团队/线程/事件改挂到会话，并报出迁移量', () => {
    insertTeam('team-old', 'default', 1000);
    insertThread('dm--leader-team-old--user', 'default', 1000);
    insertEvent('ev-1', 'default', 1000);

    const res = adoptOrphanCollabData(db, { sessionId: 's-new', sessionCreatedAt: 2000 });

    expect(res.teams).toBe(1);
    expect(res.threads).toBe(1);
    expect(res.events).toBe(1);
    expect(res.remaining).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM teams WHERE session_id = 's-new'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM threads WHERE session_id = 's-new'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM work_events WHERE session_id = 's-new'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM teams WHERE session_id = 'default'`)).toBe(0);
  });

  it('不按 teams 门控：只有线程没有团队时也迁移（评审 S2 的永久锁死）', () => {
    insertThread('dm--x--user', 'default', 1000);

    const res = adoptOrphanCollabData(db, { sessionId: 's-new', sessionCreatedAt: 2000 });

    expect(res.threads).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM threads WHERE session_id = 's-new'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM threads WHERE session_id = 'default'`)).toBe(0);
  });

  it('时间守卫：晚于会话起点的行不认领（避免抢更早的会话）', () => {
    insertTeam('team-later', 'default', 5000);

    const res = adoptOrphanCollabData(db, { sessionId: 's-old', sessionCreatedAt: 2000 });

    expect(res.teams).toBe(0);
    expect(res.remaining).toBe(0); // 不在本次窗口内，不算失败
    expect(count(`SELECT COUNT(*) AS n FROM teams WHERE session_id = 'default'`)).toBe(1);
  });

  it('幂等：重复调用是空操作', () => {
    insertTeam('team-old', 'default', 1000);
    expect(adoptOrphanCollabData(db, { sessionId: 's-new', sessionCreatedAt: 2000 }).teams).toBe(1);
    const second = adoptOrphanCollabData(db, { sessionId: 's-new', sessionCreatedAt: 2000 });
    expect(second.teams + second.threads + second.events).toBe(0);
  });

  it('sessionId 为 default 或空 → 直接返回，不动数据', () => {
    insertTeam('team-old', 'default', 1000);
    expect(adoptOrphanCollabData(db, { sessionId: 'default', sessionCreatedAt: 2000 }).teams).toBe(0);
    expect(adoptOrphanCollabData(db, { sessionId: '', sessionCreatedAt: 2000 }).teams).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM teams WHERE session_id = 'default'`)).toBe(1);
  });

  it('混批按行粒度判断', () => {
    insertTeam('team-old', 'default', 1000);
    insertTeam('team-new', 'default', 9000);

    adoptOrphanCollabData(db, { sessionId: 's-new', sessionCreatedAt: 2000 });

    expect(count(`SELECT COUNT(*) AS n FROM teams WHERE session_id = 's-new'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM teams WHERE session_id = 'default'`)).toBe(1);
  });

  it('连带改写进度快照内嵌的 sessionId（否则认领后进度区是空的）', () => {
    insertTeam('team-old', 'default', 1000);
    saveProgressSnapshot(db, {
      sessionId: 'default', teamId: 'team-old', percent: 42, summary: '联调中', updatedAt: 1000,
    });

    const res = adoptOrphanCollabData(db, { sessionId: 's-new', sessionCreatedAt: 2000 });

    expect(res.progress).toBe(1);
    expect(readProgressSnapshot(db, 'team-old', 's-new')?.percent).toBe(42);
    expect(readProgressSnapshot(db, 'team-old', 'default')).toBeUndefined();
  });
});

describe('缝测试：建团队 → 建会话 → 侧栏可见（评审 C4）', () => {
  it('认领后 TeamStore.list / ThreadStore.listThreads 能按新会话查到', () => {
    const teams = new TeamStore(db);
    const threads = new ThreadStore(db);

    teams.create({ teamId: 'team-1', sessionId: 'default', name: 'DraftPort', leaderId: 'leader-team-1', now: 1000 });
    threads.ensureThread({
      threadKey: 'dm--leader-team-1--user',
      sessionId: 'default',
      kind: 'user-agent',
      mode: 'team',
      participants: [{ id: 'user', name: '我', type: 'human' }],
      now: 1000,
    });

    // 用户点「新建团队」时还没有会话 —— 侧栏此刻也看不到（还没有会话 id）
    expect(teams.list('s-1')).toHaveLength(0);

    // 第一条消息建出会话 → 认领
    adoptOrphanCollabData(db, { sessionId: 's-1', sessionCreatedAt: 2000 });

    // pushTeams / pushThreads 走的就是这两个读法
    expect(teams.list('s-1').map((t) => t.teamId)).toEqual(['team-1']);
    expect(threads.listThreads('s-1')).toHaveLength(1);
    expect(teams.list('default')).toHaveLength(0);
  });
});

describe('adoptOrphanCollabData · v2.3.5 进度快照守卫', () => {
  it('团队被时间守卫拦下时，它的进度快照不得被搬走', () => {
    insertTeam('team-later', 'default', 5000);
    saveProgressSnapshot(db, {
      sessionId: 'default', teamId: 'team-later', percent: 30, summary: '进行中', updatedAt: 5000,
    });

    // 用更早的会话（守卫会拒绝 team-later）
    const res = adoptOrphanCollabData(db, { sessionId: 's-old', sessionCreatedAt: 2000 });

    expect(res.teams).toBe(0);
    expect(res.progress).toBe(0);
    // 快照仍在原会话，两个方向都还能读（没被搬到 s-old）
    expect(readProgressSnapshot(db, 'team-later', 'default')?.percent).toBe(30);
    expect(readProgressSnapshot(db, 'team-later', 's-old')).toBeUndefined();
  });

  it('没有任何可认领行时不改任何进度快照', () => {
    saveProgressSnapshot(db, {
      sessionId: 'default', teamId: 'team-none', percent: 10, summary: 'x', updatedAt: 1,
    });
    const res = adoptOrphanCollabData(db, { sessionId: 's-new', sessionCreatedAt: 9999 });
    expect(res).toEqual({ teams: 0, threads: 0, events: 0, progress: 0, remaining: 0 });
    expect(readProgressSnapshot(db, 'team-none', 'default')?.percent).toBe(10);
  });
});
