/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · saveSession 异步化 + 归一化增量追加
 *
 * 覆盖：
 * - 调用后、await 前尚未写库（真正异步，不阻塞调用 tick）
 * - 大历史序列化期间让出事件循环
 * - 末尾追加：只序列化/插入新增消息行（增量）
 * - 前缀改写/缩短：退回整会话重建（正确性优先）
 */

import { describe, it, expect } from 'vitest';
import { SqliteSessionStore } from '../../src/core/storage/sqlite-session-store.js';
import type { SqliteDatabaseLike, SqliteStmtLike } from '../../src/core/storage/sqlite-db.js';

interface FakeSessionRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  title: string;
  messages: string;
  sessionCost: string;
  messages_fingerprint: string | null;
}

function makeStatefulDb(): {
  db: SqliteDatabaseLike;
  sessions: Map<string, FakeSessionRow>;
  messageRows: Map<string, Map<number, string>>;
  ops: {
    sessionUpserts: number;
    messageInserts: number;
    messageDeletes: number;
    tx: string[];
  };
} {
  const sessions = new Map<string, FakeSessionRow>();
  const messageRows = new Map<string, Map<number, string>>();
  const ops = {
    sessionUpserts: 0,
    messageInserts: 0,
    messageDeletes: 0,
    tx: [] as string[],
  };

  const sessionRows = (id: string) => {
    let map = messageRows.get(id);
    if (!map) {
      map = new Map<number, string>();
      messageRows.set(id, map);
    }
    return map;
  };

  const stmt = (sql: string): SqliteStmtLike => {
    if (sql.startsWith('INSERT INTO sessions')) {
      return {
        run: (...args: unknown[]) => {
          ops.sessionUpserts += 1;
          const id = String(args[0]);
          sessions.set(id, {
            id,
            createdAt: Number(args[1]),
            updatedAt: Number(args[2]),
            title: String(args[3]),
            messages: String(args[4]),
            sessionCost: String(args[5]),
            messages_fingerprint: args[6] === undefined || args[6] === null ? null : String(args[6]),
          });
          return { changes: 1, lastInsertRowid: 1 };
        },
        get: () => undefined,
        all: () => [],
        iterate: () => [][Symbol.iterator](),
      };
    }
    if (sql.startsWith('INSERT INTO session_messages')) {
      return {
        run: (...args: unknown[]) => {
          ops.messageInserts += 1;
          sessionRows(String(args[0])).set(Number(args[1]), String(args[2]));
          return { changes: 1, lastInsertRowid: 1 };
        },
        get: () => undefined,
        all: () => [],
        iterate: () => [][Symbol.iterator](),
      };
    }
    if (sql === 'DELETE FROM session_messages WHERE session_id = ?') {
      return {
        run: (id: unknown) => {
          const map = messageRows.get(String(id));
          const changes = map?.size ?? 0;
          ops.messageDeletes += changes;
          messageRows.delete(String(id));
          return { changes, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
        iterate: () => [][Symbol.iterator](),
      };
    }
    if (sql === 'DELETE FROM sessions WHERE id = ?') {
      return {
        run: (id: unknown) => {
          const existed = sessions.delete(String(id));
          return { changes: existed ? 1 : 0, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
        iterate: () => [][Symbol.iterator](),
      };
    }
    if (sql.startsWith('SELECT messages, messages_fingerprint FROM sessions')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (id: unknown) => {
          const row = sessions.get(String(id));
          return row
            ? { messages: row.messages, messages_fingerprint: row.messages_fingerprint }
            : undefined;
        },
        all: () => [],
        iterate: () => [][Symbol.iterator](),
      };
    }
    if (sql.includes('SELECT COUNT(*) AS c FROM session_messages')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (id: unknown) => ({ c: messageRows.get(String(id))?.size ?? 0 }),
        all: () => [],
        iterate: () => [][Symbol.iterator](),
      };
    }
    if (sql.includes('SELECT COUNT(*) AS c FROM sessions')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => ({ c: sessions.size }),
        all: () => [],
        iterate: () => [][Symbol.iterator](),
      };
    }
    return {
      run: () => ({ changes: 0, lastInsertRowid: 0 }),
      get: () => undefined,
      all: () => [],
      iterate: () => [][Symbol.iterator](),
    };
  };

  const db: SqliteDatabaseLike = {
    exec: (sql: string) => {
      ops.tx.push(sql);
    },
    prepare: stmt,
    close: () => undefined,
    pragma: () => [],
  };
  return { db, sessions, messageRows, ops };
}

const mkMessages = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
    content: `${i}:` + 'x'.repeat(8_000),
  }));

describe('回归 · saveSession 异步化与增量追加', () => {
  it('调用后、await 前尚未写库；首次全量写入后 sessions.messages 存兼容哨兵', async () => {
    const { db, sessions, messageRows, ops } = makeStatefulDb();
    const store = new SqliteSessionStore({ db });
    const messages = mkMessages(40);

    const pending = store.saveSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 2,
      title: 't',
      messages,
      sessionCost: [],
    });
    expect(ops.sessionUpserts).toBe(0);
    expect(ops.messageInserts).toBe(0);
    await pending;

    expect(ops.sessionUpserts).toBe(1);
    expect(ops.messageInserts).toBe(40);
    expect(sessions.get('s1')?.messages).toBe('[]');
    expect(messageRows.get('s1')?.size).toBe(40);
    expect(JSON.parse(messageRows.get('s1')!.get(0)!)).toEqual(messages[0]);
  });

  it('末尾追加：只序列化/插入新增消息行', async () => {
    const { db, ops, messageRows } = makeStatefulDb();
    const store = new SqliteSessionStore({ db });
    const base = mkMessages(40);
    await store.saveSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 2,
      title: 't',
      messages: base,
      sessionCost: [],
    });
    const insertsAfterFirst = ops.messageInserts;
    const deletesAfterFirst = ops.messageDeletes;

    const appended = [
      ...base,
      { role: 'user' as const, content: 'new-message' },
    ];
    await store.saveSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 3,
      title: 't',
      messages: appended,
      sessionCost: [],
    });

    expect(ops.messageInserts).toBe(insertsAfterFirst + 1);
    expect(ops.messageDeletes).toBe(deletesAfterFirst);
    expect(messageRows.get('s1')?.size).toBe(41);
    expect(JSON.parse(messageRows.get('s1')!.get(40)!)).toEqual({
      role: 'user',
      content: 'new-message',
    });
  });

  it('前缀改写（同长度但内容变化）：退回整会话重建', async () => {
    const { db, ops, messageRows } = makeStatefulDb();
    const store = new SqliteSessionStore({ db });
    const base = mkMessages(20);
    await store.saveSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 2,
      title: 't',
      messages: base,
      sessionCost: [],
    });
    const insertsBefore = ops.messageInserts;
    const deletesBefore = ops.messageDeletes;

    const rewritten = base.map((m, i) =>
      i === 0 ? { ...m, content: 'rewritten' } : m,
    );
    await store.saveSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 3,
      title: 't',
      messages: rewritten,
      sessionCost: [],
    });

    expect(ops.messageDeletes).toBe(deletesBefore + 20);
    expect(ops.messageInserts).toBe(insertsBefore + 20);
    expect(JSON.parse(messageRows.get('s1')!.get(0)!)).toEqual(rewritten[0]);
  });

  it('缩短历史（压缩/回退）：同样整会话重建', async () => {
    const { db, ops, messageRows } = makeStatefulDb();
    const store = new SqliteSessionStore({ db });
    const base = mkMessages(20);
    await store.saveSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 2,
      title: 't',
      messages: base,
      sessionCost: [],
    });
    const insertsBefore = ops.messageInserts;

    const shortened = base.slice(0, 5);
    await store.saveSession({
      id: 's1',
      createdAt: 1,
      updatedAt: 3,
      title: 't',
      messages: shortened,
      sessionCost: [],
    });

    expect(ops.messageInserts).toBe(insertsBefore + 5);
    expect(messageRows.get('s1')?.size).toBe(5);
  });

  it('大历史序列化期间会让出事件循环（定时器能在写入前运行）', async () => {
    const { db, ops } = makeStatefulDb();
    const store = new SqliteSessionStore({ db });
    let timerFired = false;
    const pending = store.saveSession({
      id: 's2',
      createdAt: 1,
      updatedAt: 2,
      title: 't',
      messages: mkMessages(120),
      sessionCost: [],
    });
    setTimeout(() => { timerFired = true; }, 0);
    await pending;
    expect(timerFired).toBe(true);
    expect(ops.messageInserts).toBe(120);
  });
});
