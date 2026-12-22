/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · 会话消息归一化存储（schema v17）
 *
 * 覆盖：
 * - 新写入：消息落 session_messages（一行一条），sessions.messages 存 '[]' 兼容哨兵
 * - 读路径：优先归一化表；旧行（只有 sessions.messages JSON）回退解析并可惰性迁移
 * - listSessions 同时返回归一化会话与旧版遗留会话
 * - appendMessage / markReverted 在归一化表上持续生效
 * - deleteSession / gc / maxSessions 裁剪同时清理 session_messages
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import {
  openSqliteDatabase,
  applyMigrations,
  type SqliteDatabaseLike,
} from '../../src/core/storage/sqlite-db.js';
import { SqliteSessionStore } from '../../src/core/storage/sqlite-session-store.js';
import type { StoredSession } from '../../src/core/session/store.js';
import type { Message } from '../../src/providers/types.js';
import { makeTempDir } from '../helpers/tmp.js';

let db: SqliteDatabaseLike;
let store: SqliteSessionStore;
let tempDirs: string[] = [];

function mkSession(overrides: Partial<StoredSession> = {}): StoredSession {
  const now = overrides.updatedAt ?? overrides.createdAt ?? Date.now();
  return {
    id: overrides.id ?? `sess-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    title: overrides.title ?? 't',
    messages: overrides.messages ?? [],
    sessionCost: overrides.sessionCost ?? [],
  };
}

function countMessageRows(sessionId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM session_messages WHERE session_id = ?')
    .get(sessionId) as { c: number };
  return Number(row.c);
}

beforeEach(async () => {
  const dir = await makeTempDir('session-normalized-');
  tempDirs.push(dir);
  db = await openSqliteDatabase({ dbPath: path.join(dir, 's.sqlite') });
  applyMigrations(db);
  store = new SqliteSessionStore({ db });
});

afterEach(async () => {
  await db.close();
  const dirs = tempDirs;
  tempDirs = [];
  const { promises: fs } = await import('node:fs');
  for (const dir of dirs) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('会话消息归一化存储', () => {
  it('saveSession 写入 session_messages，sessions.messages 为哨兵；getSession 读回归一化消息', async () => {
    const messages: Message[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ];
    await store.saveSession(mkSession({ id: 'a', title: 'hello', messages }));

    const meta = db.prepare('SELECT messages FROM sessions WHERE id = ?').get('a') as { messages: string };
    expect(meta.messages).toBe('[]');
    expect(countMessageRows('a')).toBe(2);

    const back = store.getSession('a');
    expect(back?.title).toBe('hello');
    expect(back?.messages).toEqual(messages);
  });

  it('旧版行（仅 sessions.messages JSON）可读；首次 saveSession 惰性迁移到归一化表', async () => {
    const legacyMessages: Message[] = [
      { role: 'user', content: 'legacy-user' },
      { role: 'assistant', content: 'legacy-assistant' },
    ];
    db.prepare(
      `INSERT INTO sessions(id, createdAt, updatedAt, title, messages, sessionCost)
       VALUES(?, ?, ?, ?, ?, ?)`,
    ).run('legacy', 1, 2, 'old', JSON.stringify(legacyMessages), '[]');
    expect(countMessageRows('legacy')).toBe(0);

    const loaded = store.getSession('legacy');
    expect(loaded?.messages).toEqual(legacyMessages);

    const nextMessages = [...legacyMessages, { role: 'user', content: 'more' } as Message];
    await store.saveSession(mkSession({ id: 'legacy', createdAt: 1, updatedAt: 3, title: 'old', messages: nextMessages }));

    const meta = db.prepare('SELECT messages FROM sessions WHERE id = ?').get('legacy') as { messages: string };
    expect(meta.messages).toBe('[]');
    expect(countMessageRows('legacy')).toBe(3);
    expect(store.getSession('legacy')?.messages).toEqual(nextMessages);
  });

  it('listSessions 同时返回归一化会话与旧版遗留会话', async () => {
    await store.saveSession(mkSession({
      id: 'new',
      updatedAt: 10,
      messages: [{ role: 'user', content: 'n' } as Message],
    }));
    db.prepare(
      `INSERT INTO sessions(id, createdAt, updatedAt, title, messages, sessionCost)
       VALUES(?, ?, ?, ?, ?, ?)`,
    ).run('old', 1, 5, 'old-title', JSON.stringify([{ role: 'user', content: 'o' }]), '[]');

    const list = store.listSessions();
    expect(list.map((s) => s.id)).toEqual(['new', 'old']);
    expect(list[0]?.messages).toEqual([{ role: 'user', content: 'n' }]);
    expect(list[1]?.messages).toEqual([{ role: 'user', content: 'o' }]);
  });

  it('appendMessage / markReverted 持久化到归一化表', async () => {
    await store.saveSession(mkSession({
      id: 'a',
      updatedAt: 1,
      messages: [
        { role: 'user', content: 'm0' } as Message,
        { role: 'assistant', content: 'm1' } as Message,
      ],
    }));

    await store.appendMessage('a', { role: 'user', content: 'm2' } as Message);
    await store.markReverted('a', 1);

    const back = store.getSession('a');
    expect(back?.messages.map((m) => m.content)).toEqual(['m0', 'm1', 'm2']);
    expect((back?.messages[1] as Message & { _reverted?: boolean })._reverted).toBe(true);
    expect(countMessageRows('a')).toBe(3);
  });

  it('跨实例并发：另一实例改写前缀后，原实例增量缓存因指纹不匹配失效并整会话重建', async () => {
    const storeA = new SqliteSessionStore({ db });
    const storeB = new SqliteSessionStore({ db });
    const base: Message[] = [{ role: 'user', content: 'a' }];

    await storeA.saveSession(mkSession({ id: 'x', updatedAt: 1, messages: base }));
    // 另一实例把同会话前缀改成 b（长度不变）
    await storeB.saveSession(mkSession({
      id: 'x',
      updatedAt: 2,
      messages: [{ role: 'user', content: 'b' }],
    }));
    // A 基于自己的旧缓存继续追加：若不校验指纹会误把 c 追加到 B 的行上得到 [b, c]
    await storeA.saveSession(mkSession({
      id: 'x',
      updatedAt: 3,
      messages: [...base, { role: 'assistant', content: 'c' }],
    }));

    expect(store.getSession('x')?.messages.map((m) => m.content)).toEqual(['a', 'c']);
    expect(countMessageRows('x')).toBe(2);
  });

  it('migrateLegacySessions 分批迁移旧行并保留内容；countLegacySessions 递减至 0', async () => {
    const insertLegacy = db.prepare(
      `INSERT INTO sessions(id, createdAt, updatedAt, title, messages, sessionCost)
       VALUES(?, ?, ?, ?, ?, ?)`,
    );
    insertLegacy.run('l1', 1, 10, 't1', JSON.stringify([{ role: 'user', content: 'm1' }]), '[]');
    insertLegacy.run('l2', 1, 20, 't2', JSON.stringify([{ role: 'user', content: 'm2' }]), '[]');
    insertLegacy.run('l3', 1, 30, 't3', JSON.stringify([{ role: 'user', content: 'm3' }]), '[]');
    expect(store.countLegacySessions()).toBe(3);

    const first = await store.migrateLegacySessions(2);
    expect(first).toEqual({ migrated: 2, remaining: 1 });
    expect(store.countLegacySessions()).toBe(1);
    // 迁移后的行：sessions.messages 为哨兵且归一化表有行
    const migratedMeta = db.prepare('SELECT messages FROM sessions WHERE id = ?').get('l3') as { messages: string };
    expect(migratedMeta.messages).toBe('[]');
    expect(countMessageRows('l3')).toBe(1);
    // 未迁移的旧行仍可通过回退读取
    expect(store.getSession('l1')?.messages.map((m) => m.content)).toEqual(['m1']);

    const second = await store.migrateLegacySessions(5);
    expect(second).toEqual({ migrated: 1, remaining: 0 });
    expect(store.countLegacySessions()).toBe(0);
    expect(store.getSession('l1')?.messages.map((m) => m.content)).toEqual(['m1']);
    expect(store.getSession('l2')?.messages.map((m) => m.content)).toEqual(['m2']);
    expect(store.getSession('l3')?.messages.map((m) => m.content)).toEqual(['m3']);
  });

  it('并发写操作经队列串行：后发起的快照/清空按调用顺序生效', async () => {
    const first = mkSession({
      id: 'race',
      updatedAt: 1,
      messages: [{ role: 'user', content: 'first' } as Message],
    });
    const second = mkSession({
      id: 'race',
      updatedAt: 2,
      messages: [
        { role: 'user', content: 'first' } as Message,
        { role: 'assistant', content: 'second' } as Message,
      ],
    });
    await Promise.all([store.saveSession(first), store.saveSession(second)]);
    expect(store.getSession('race')?.messages.map((m) => m.content)).toEqual(['first', 'second']);

    // 先发起 save 再发起 clearAll：队列顺序保证 save 完成后才清空
    const saveAgain = store.saveSession(mkSession({
      id: 'race',
      updatedAt: 3,
      messages: [{ role: 'user', content: 'third' } as Message],
    }));
    const clear = store.clearAll();
    await Promise.all([saveAgain, clear]);
    expect(store.listSessions()).toEqual([]);
    expect(countMessageRows('race')).toBe(0);
  });

  it('deleteSession / clearAll / gc / maxSessions 裁剪会清理 session_messages', async () => {
    await store.saveSession(mkSession({ id: 'a', updatedAt: 1, messages: [{ role: 'user', content: 'a' } as Message] }));
    await store.saveSession(mkSession({ id: 'b', updatedAt: 2, messages: [{ role: 'user', content: 'b' } as Message] }));
    await store.saveSession(mkSession({ id: 'c', updatedAt: 3, messages: [{ role: 'user', content: 'c' } as Message] }));

    await store.deleteSession('a');
    expect(countMessageRows('a')).toBe(0);

    expect(await store.gc(1)).toBe(1);
    expect(countMessageRows('b')).toBe(0);
    expect(countMessageRows('c')).toBe(1);

    const small = new SqliteSessionStore({ db, maxSessions: 1 });
    await small.saveSession(mkSession({ id: 'c', updatedAt: 4, messages: [{ role: 'user', content: 'c2' } as Message] }));
    await small.saveSession(mkSession({ id: 'd', updatedAt: 5, messages: [{ role: 'user', content: 'd' } as Message] }));
    expect(countMessageRows('c')).toBe(0);
    expect(countMessageRows('d')).toBe(1);

    await small.clearAll();
    expect(countMessageRows('d')).toBe(0);
    expect(store.listSessions()).toEqual([]);
  });
});
