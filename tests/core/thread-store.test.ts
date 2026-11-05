/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * ThreadStore 测试（验收 V1 / V2 / V13）。
 *
 * 用 `better-sqlite3(':memory:')` 真跑 SQL —— `sqlite-db.ts` 的 `InMemoryDb`
 * 是空实现（exec 返回 undefined），用它写测试会得到「绿色但无效」的假通过。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  InMemoryDb,
  openSqliteDatabase,
  type SqliteDatabaseLike,
} from '../../src/core/storage/sqlite-db.js';
import { ThreadStore } from '../../src/core/collab/thread-store.js';
import { deriveThreadKey } from '../../src/core/collab/thread-key.js';
import type { AppendMessageInput, ThreadParticipant } from '../../src/core/collab/types.js';

const USER: ThreadParticipant = { id: 'user', name: '我', type: 'human' };
const LEADER: ThreadParticipant = { id: 'leader', name: 'Alpha', type: 'agent', role: 'main' };
const A1: ThreadParticipant = { id: 'agent-1', name: 'Agent-1', type: 'agent', role: 'worker' };
const A2: ThreadParticipant = { id: 'agent-2', name: 'Agent-2', type: 'agent', role: 'worker' };

/**
 * 建库：走项目的 `openSqliteDatabase`，它内含 fallback 链
 * （better-sqlite3 → sql.js → InMemoryDb）。若两者都不可用则直接失败，
 * 而不是拿空实现写出「绿色但无效」的假测试。
 */
async function makeDb(dir: string): Promise<SqliteDatabaseLike> {
  const db = await openSqliteDatabase({ dbPath: join(dir, 'collab-test.sqlite') });
  if (db instanceof InMemoryDb) {
    throw new Error('SQLite 不可用：better-sqlite3 与 sql.js 均加载失败');
  }
  return db;
}

function msg(
  threadKey: string,
  messageId: string,
  sender: ThreadParticipant,
  recipientIds: readonly string[],
  ts = Date.now(),
): AppendMessageInput {
  return {
    threadKey,
    messageId,
    ts,
    sender,
    recipientIds,
    kind: 'text',
    content: { text: `msg ${messageId}` },
    delivery: { priority: 'P2', requiresReply: false },
  };
}

describe('ThreadStore（P1 存储层）', () => {
  let db: SqliteDatabaseLike;
  let store: ThreadStore;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-collab-'));
    db = await makeDb(tmpDir);
    applyMigrations(db);
    store = new ThreadStore(db);
  });

  afterEach(() => {
    try {
      db?.close();
    } catch {
      /* 忽略关闭错误 */
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('迁移 v3 建出 5 张表', () => {
    const rows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
      .all() as Array<{ name: string }>;
    const names = rows.map((r) => r.name);
    for (const t of ['threads', 'thread_messages', 'mailboxes', 'mention_obligations', 'work_events']) {
      expect(names).toContain(t);
    }
  });

  it('ensureThread 幂等：同 key 只一行（V1 基础）', () => {
    const key = deriveThreadKey({ kind: 'user-agent', participantIds: [USER.id, LEADER.id] });
    const t1 = store.ensureThread({
      threadKey: key, sessionId: 's1', kind: 'user-agent', mode: 'team',
      participants: [USER, LEADER], now: 1000,
    });
    const t2 = store.ensureThread({
      threadKey: key, sessionId: 's1', kind: 'user-agent', mode: 'team',
      participants: [USER, LEADER], now: 2000,
    });
    expect(t1.threadKey).toBe(t2.threadKey);
    expect(t1.createdAt).toBe(1000);
    expect(store.listThreads('s1')).toHaveLength(1);
  });

  it('appendMessage 顺序分配 seq（V2）', () => {
    const key = 'dm--leader--user';
    store.ensureThread({
      threadKey: key, sessionId: 's1', kind: 'user-agent', mode: 'team',
      participants: [USER, LEADER], now: 1000,
    });
    const m1 = store.appendMessage(msg(key, 'm1', USER, ['leader'], 1001));
    const m2 = store.appendMessage(msg(key, 'm2', LEADER, ['user'], 1002));
    expect(m1.seq).toBe(1);
    expect(m2.seq).toBe(2);
    expect(store.messageCount(key)).toBe(2);
  });

  it('appendMessage 幂等：同 messageId 不推进 seq（V13）', () => {
    const key = 'dm--leader--user';
    store.ensureThread({
      threadKey: key, sessionId: 's1', kind: 'user-agent', mode: 'team',
      participants: [USER, LEADER], now: 1000,
    });
    const first = store.appendMessage(msg(key, 'dup', USER, ['leader'], 1001));
    const again = store.appendMessage(msg(key, 'dup', USER, ['leader'], 1001));
    expect(again.seq).toBe(first.seq);
    expect(store.messageCount(key)).toBe(1);
    expect(store.getThread(key)?.seq).toBe(1);
  });

  it('投 N 份：每个收件人一条 mailbox（I4）', () => {
    const key = 'group--dev';
    store.ensureThread({
      threadKey: key, sessionId: 's1', kind: 'group', mode: 'team',
      participants: [LEADER, A1, A2], now: 1000,
      group: { groupId: 'dev', name: '#dev', ownerId: 'leader' },
    });
    store.appendMessage(msg(key, 'g1', LEADER, ['agent-1', 'agent-2'], 1001));
    expect(store.pendingCount('agent-1')).toBe(1);
    expect(store.pendingCount('agent-2')).toBe(1);
    expect(store.pendingCount('leader')).toBe(0);
  });

  it('重复投递不产生第二条 mailbox', () => {
    const key = 'dm--leader--user';
    store.ensureThread({
      threadKey: key, sessionId: 's1', kind: 'user-agent', mode: 'team',
      participants: [USER, LEADER], now: 1000,
    });
    store.appendMessage(msg(key, 'x1', USER, ['leader'], 1001));
    store.appendMessage(msg(key, 'x1', USER, ['leader'], 1001)); // 幂等重放
    expect(store.pendingCount('leader')).toBe(1);
  });

  it('getMessages 支持 afterSeq（补洞）', () => {
    const key = 'dm--leader--user';
    store.ensureThread({
      threadKey: key, sessionId: 's1', kind: 'user-agent', mode: 'team',
      participants: [USER, LEADER], now: 1000,
    });
    for (let i = 1; i <= 5; i++) {
      store.appendMessage(msg(key, `m${i}`, USER, ['leader'], 1000 + i));
    }
    expect(store.getMessages(key).map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(store.getMessages(key, { afterSeq: 3 }).map((m) => m.seq)).toEqual([4, 5]);
    expect(store.getMessages(key, { limit: 2 }).map((m) => m.seq)).toEqual([1, 2]);
  });

  it('listThreads 按 updated_at 倒序', () => {
    const k1 = 'dm--leader--user';
    const k2 = 'dm--agent-1--agent-2';
    store.ensureThread({
      threadKey: k1, sessionId: 's1', kind: 'user-agent', mode: 'team',
      participants: [USER, LEADER], now: 1000,
    });
    store.ensureThread({
      threadKey: k2, sessionId: 's1', kind: 'agent-agent', mode: 'team',
      participants: [A1, A2], now: 1000,
    });
    store.appendMessage(msg(k1, 'a', USER, ['leader'], 1001));
    store.appendMessage(msg(k2, 'b', A1, ['agent-2'], 2000));
    const list = store.listThreads('s1');
    expect(list[0]?.threadKey).toBe(k2); // 更新更晚的在前
    expect(list[1]?.threadKey).toBe(k1);
  });

  it('appendMessage 到不存在的 thread 抛错并回滚', () => {
    expect(() => store.appendMessage(msg('dm--nobody--x', 'z', USER, ['nobody']))).toThrow();
    expect(store.messageCount('dm--nobody--x')).toBe(0);
  });

  describe('renameGroup（AC-3.4.2）', () => {
    it('改名后 threadKey 不变、group_info.name 更新', () => {
      const key = 'group--g1';
      store.ensureThread({
        threadKey: key, sessionId: 's1', kind: 'group', mode: 'team',
        participants: [LEADER, A1], now: 1000,
        group: { groupId: 'g1', name: '#旧名', ownerId: 'leader' },
      });
      const old = store.renameGroup(key, '#新名', 2000);
      expect(old).toBe('#旧名');
      const t = store.getThread(key);
      expect(t?.group?.name).toBe('#新名');
      expect(t?.threadKey).toBe(key); // key 不变
    });

    it('非群线程返回 null', () => {
      const key = 'dm--leader--user';
      store.ensureThread({
        threadKey: key, sessionId: 's1', kind: 'user-agent', mode: 'team',
        participants: [USER, LEADER], now: 1000,
      });
      expect(store.renameGroup(key, '新名', 2000)).toBeNull();
    });

    it('不存在的线程返回 null', () => {
      expect(store.renameGroup('dm--nobody', 'x', 0)).toBeNull();
    });

    it('改名后历史消息不受影响', () => {
      const key = 'group--g2';
      store.ensureThread({
        threadKey: key, sessionId: 's1', kind: 'group', mode: 'team',
        participants: [LEADER, A1], now: 1000,
        group: { groupId: 'g2', name: '#原名', ownerId: 'leader' },
      });
      store.appendMessage(msg(key, 'm1', LEADER, ['agent-1'], 1001));
      store.renameGroup(key, '#改名', 2000);
      const msgs = store.getMessages(key);
      expect(msgs).toHaveLength(1);
      expect(msgs[0]!.content.text).toBe('msg m1');
    });
  });
});
