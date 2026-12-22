/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 协作线程沉淀测试（v2.1 · 长程记忆）
 *
 * 用真 SQLite 跑 ThreadStore（与 thread-store.test.ts 同一套兜底链），
 * 记忆侧用假 store 捕获写入参数。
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
import type { AppendMessageInput, ThreadParticipant } from '../../src/core/collab/types.js';
import {
  buildSourceFromThread,
  buildThreadMemoryContent,
  buildThreadMemoryKeywords,
  buildThreadMemoryTitle,
  clearAllSedimentedSeqs,
  flushThreadMemory,
  isThreadQuiet,
  needsSediment,
  readSedimentedSeq,
  sedimentThread,
  THREAD_MEMORY_CATEGORY,
  THREAD_MEMORY_IDLE_MS,
  writeSedimentedSeq,
} from '../../src/core/collab/thread-memory.js';

const LEADER: ThreadParticipant = { id: 'leader', name: 'Alpha', type: 'agent', role: 'main' };
const A1: ThreadParticipant = { id: 'agent-1', name: 'Agent-1', type: 'agent', role: 'worker' };

function msg(
  threadKey: string,
  messageId: string,
  text: string,
  sender: ThreadParticipant = LEADER,
  ts = 1000,
): AppendMessageInput {
  return {
    threadKey,
    messageId,
    ts,
    sender,
    recipientIds: [sender.id === 'leader' ? 'agent-1' : 'leader'],
    kind: 'text',
    content: { text },
    delivery: { priority: 'P2', requiresReply: false },
  };
}

describe('纯函数', () => {
  const source = {
    threadKey: 'group--g1',
    seq: 8,
    participants: ['Alpha', 'Agent-1', 'Agent-2', 'Agent-3', 'Agent-4'],
    firstText: '把支付模块拆成三个服务',
    lastText: '已拆分完成，下一步补测试',
  };

  it('title 最多显示 3 人并标注总人数', () => {
    const t = buildThreadMemoryTitle(source);
    expect(t).toContain('Alpha、Agent-1、Agent-2');
    expect(t).toContain('等 5 人');
    expect(t).toContain('协作摘要');
  });

  it('title 无人时走占位', () => {
    expect(buildThreadMemoryTitle({ ...source, participants: [] })).toContain('协作线程摘要');
  });

  it('content 含开场 / 收尾 / 参与人 / 消息数', () => {
    const c = buildThreadMemoryContent(source);
    expect(c).toContain('开场：');
    expect(c).toContain('收尾：');
    expect(c).toContain('参与人：');
    expect(c).toContain('消息数：8');
  });

  it('keywords 含参与人且去重', () => {
    const kw = buildThreadMemoryKeywords(source);
    expect(kw).toContain('Alpha');
    const lower = kw.map((k) => k.toLowerCase());
    expect(new Set(lower).size).toBe(lower.length);
  });

  it('needsSediment：seq 高于水位才需要', () => {
    expect(needsSediment(source, 0)).toBe(true);
    expect(needsSediment(source, 8)).toBe(false);
    expect(needsSediment(source, 9)).toBe(false);
  });

  it('isThreadQuiet：idleMs<=0 即刻可沉淀', () => {
    expect(isThreadQuiet(1000, 1000, 0)).toBe(true);
  });

  it('isThreadQuiet：未到阈值 → false，到阈值 → true', () => {
    const now = 10_000;
    expect(isThreadQuiet(now - 1000, now, THREAD_MEMORY_IDLE_MS)).toBe(false);
    expect(isThreadQuiet(now - THREAD_MEMORY_IDLE_MS, now, THREAD_MEMORY_IDLE_MS)).toBe(true);
  });

  it('sedimentThread：store 缺 createSystem 时返回 false', async () => {
    await expect(sedimentThread({}, source)).resolves.toBe(false);
    await expect(sedimentThread(undefined, source)).resolves.toBe(false);
  });

  it('sedimentThread：写入成功返回 true，category 为系统类别', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const ok = await sedimentThread(
      { createSystem: async (i) => { calls.push(i as never); return {} as never; } },
      source,
    );
    expect(ok).toBe(true);
    expect(calls[0]!.category).toBe(THREAD_MEMORY_CATEGORY);
  });

  it('sedimentThread：写入抛错时静默返回 false', async () => {
    const ok = await sedimentThread(
      { createSystem: async () => { throw new Error('boom'); } },
      source,
    );
    expect(ok).toBe(false);
  });
});

describe('flushThreadMemory（真 SQLite）', () => {
  let db: SqliteDatabaseLike;
  let store: ThreadStore;
  let tmpDir: string;
  let writes: number;

  const fakeMemory = () => ({
    createSystem: async () => {
      writes += 1;
      return {} as never;
    },
  });

  beforeEach(async () => {
    writes = 0;
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-thread-mem-'));
    db = await openSqliteDatabase({ dbPath: join(tmpDir, 'tm.sqlite') });
    if (db instanceof InMemoryDb) throw new Error('SQLite 不可用');
    applyMigrations(db);
    store = new ThreadStore(db);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedThread(sessionId = 's1', threadKey = 'group--g1'): void {
    store.ensureThread({
      threadKey, sessionId, kind: 'group', mode: 'team',
      participants: [LEADER, A1], now: 1000,
    });
    store.appendMessage(msg(threadKey, 'm1', '把支付拆成三个服务', LEADER, 1001));
    store.appendMessage(msg(threadKey, 'm2', '收到，开始拆分', A1, 1002));
  }

  it('无 db / store / memory → 全零，不抛错', async () => {
    await expect(
      flushThreadMemory(undefined, store, fakeMemory(), { sessionId: 's1', now: 2000 }),
    ).resolves.toEqual({ scanned: 0, sedimented: 0 });
    await expect(
      flushThreadMemory(db, undefined, fakeMemory(), { sessionId: 's1', now: 2000 }),
    ).resolves.toEqual({ scanned: 0, sedimented: 0 });
    await expect(
      flushThreadMemory(db, store, undefined, { sessionId: 's1', now: 2000 }),
    ).resolves.toEqual({ scanned: 0, sedimented: 0 });
  });

  it('有新消息且已静默 → 沉淀一次并写水位', async () => {
    seedThread();
    const r = await flushThreadMemory(db, store, fakeMemory(), {
      sessionId: 's1', now: 2000, idleMs: 0,
    });
    expect(r).toEqual({ scanned: 1, sedimented: 1 });
    expect(writes).toBe(1);
    expect(readSedimentedSeq(db, 'group--g1')).toBe(2);
  });

  it('无新消息再 flush → 不重复写', async () => {
    seedThread();
    await flushThreadMemory(db, store, fakeMemory(), { sessionId: 's1', now: 2000, idleMs: 0 });
    const r = await flushThreadMemory(db, store, fakeMemory(), {
      sessionId: 's1', now: 3000, idleMs: 0,
    });
    expect(r).toEqual({ scanned: 1, sedimented: 0 });
    expect(writes).toBe(1);
  });

  it('追加消息后再次 flush → 再沉淀一次并抬高水位', async () => {
    seedThread();
    await flushThreadMemory(db, store, fakeMemory(), { sessionId: 's1', now: 2000, idleMs: 0 });
    store.appendMessage(msg('group--g1', 'm3', '第三个服务也拆完', A1, 3000));
    const r = await flushThreadMemory(db, store, fakeMemory(), {
      sessionId: 's1', now: 4000, idleMs: 0,
    });
    expect(r.sedimented).toBe(1);
    expect(writes).toBe(2);
    expect(readSedimentedSeq(db, 'group--g1')).toBe(3);
  });

  it('静默阈值未到 → 跳过（idleMs 生效）', async () => {
    seedThread();
    const r = await flushThreadMemory(db, store, fakeMemory(), {
      sessionId: 's1', now: 1002 + 1000, idleMs: THREAD_MEMORY_IDLE_MS,
    });
    expect(r).toEqual({ scanned: 1, sedimented: 0 });
    expect(writes).toBe(0);
  });

  it('其它会话的线程不参与本会话 flush', async () => {
    seedThread('s2', 'group--g2');
    const r = await flushThreadMemory(db, store, fakeMemory(), {
      sessionId: 's1', now: 2000, idleMs: 0,
    });
    expect(r).toEqual({ scanned: 0, sedimented: 0 });
  });

  it('写入失败时不写水位（下次仍会尝试）', async () => {
    seedThread();
    const r = await flushThreadMemory(
      db, store,
      { createSystem: async () => { throw new Error('disk full'); } },
      { sessionId: 's1', now: 2000, idleMs: 0 },
    );
    expect(r.sedimented).toBe(0);
    expect(readSedimentedSeq(db, 'group--g1')).toBe(0);
  });

  it('buildSourceFromThread 取首条与末条正文', () => {
    seedThread();
    const thread = store.getThread('group--g1')!;
    const source = buildSourceFromThread(thread, store);
    expect(source.firstText).toBe('把支付拆成三个服务');
    expect(source.lastText).toBe('收到，开始拆分');
    expect(source.seq).toBe(2);
    expect(source.participants).toEqual(['Alpha', 'Agent-1']);
  });

  it('writeSedimentedSeq 忽略非法值', () => {
    writeSedimentedSeq(db, 'group--g9', 0);
    expect(readSedimentedSeq(db, 'group--g9')).toBe(0);
    writeSedimentedSeq(db, 'group--g9', Number.NaN);
    expect(readSedimentedSeq(db, 'group--g9')).toBe(0);
  });

  it('clearAllSedimentedSeqs 清空全部水位', async () => {
    seedThread();
    await flushThreadMemory(db, store, fakeMemory(), { sessionId: 's1', now: 2000, idleMs: 0 });
    expect(readSedimentedSeq(db, 'group--g1')).toBe(2);
    const cleared = clearAllSedimentedSeqs(db);
    expect(cleared).toBe(1);
    expect(readSedimentedSeq(db, 'group--g1')).toBe(0);
  });
});
