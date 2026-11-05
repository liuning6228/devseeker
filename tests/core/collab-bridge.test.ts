/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryDb,
  applyMigrations,
  openSqliteDatabase,
  type SqliteDatabaseLike,
} from '../../src/core/storage/sqlite-db.js';
import { ThreadStore } from '../../src/core/collab/thread-store.js';
import { Mailbox } from '../../src/core/collab/mailbox.js';
import { CollabBridge } from '../../src/core/collab/collab-bridge.js';
import type { AppendMessageInput, ThreadParticipant } from '../../src/core/collab/types.js';

const LEADER: ThreadParticipant = { id: 'leader', name: 'Alpha', type: 'agent', role: 'main' };
const A1: ThreadParticipant = { id: 'agent-1', name: 'Agent-1', type: 'agent', role: 'worker' };
const KEY = 'dm--agent-1--leader';

function makeMsg(id: string, text: string, priority: AppendMessageInput['delivery']['priority']): AppendMessageInput {
  return {
    threadKey: KEY,
    messageId: id,
    ts: 1000,
    sender: LEADER,
    recipientIds: ['agent-1'],
    kind: 'text',
    content: { text },
    delivery: { priority, requiresReply: false },
  };
}

describe('CollabBridge（P2 接入现成 steering）', () => {
  let db: SqliteDatabaseLike;
  let store: ThreadStore;
  let mailbox: Mailbox;
  let bridge: CollabBridge;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-bridge-'));
    const opened = await openSqliteDatabase({ dbPath: join(tmpDir, 'b.sqlite') });
    if (opened instanceof InMemoryDb) throw new Error('SQLite 不可用');
    db = opened;
    applyMigrations(db);
    store = new ThreadStore(db);
    store.ensureThread({
      threadKey: KEY, sessionId: 's1', kind: 'agent-agent', mode: 'team',
      participants: [LEADER, A1], now: 1000,
    });
    mailbox = new Mailbox(db, true);
    bridge = new CollabBridge({ mailbox, threadStore: store });
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('无消息时返回 null（调用方可零开销跳过）', () => {
    expect(bridge.buildSteering('agent-1', 1)).toBeNull();
  });

  it('拼接文本包含优先级、发件人、正文', () => {
    // appendMessage 内部会投递到 mailboxes
    store.appendMessage(makeMsg('m1', '建议保留旧签名，新增兼容层', 'P1'));
    const built = bridge.buildSteering('agent-1', 7);
    expect(built).not.toBeNull();
    expect(built!.count).toBe(1);
    expect(built!.text).toContain('[团队协作消息]');
    expect(built!.text).toContain('[P1]');
    expect(built!.text).toContain('Alpha');
    expect(built!.text).toContain('保留旧签名');
  });

  it('轮边界只消费 P0/P1，P2 留在队列', () => {
    store.appendMessage(makeMsg('m1', 'P1 指令', 'P1'));
    store.appendMessage(makeMsg('m2', 'P2 闲聊', 'P2'));
    const built = bridge.buildSteering('agent-1', 1);
    expect(built!.count).toBe(1);
    expect(built!.text).toContain('P1 指令');
    expect(built!.text).not.toContain('P2 闲聊');
    // P2 仍待处理
    expect(mailbox.pendingCount('agent-1')).toBe(1);
  });

  it('长正文被截断（避免撑爆上下文）', () => {
    store.appendMessage(makeMsg('long', 'x'.repeat(300), 'P1'));
    const built = bridge.buildSteering('agent-1', 1);
    expect(built!.text).toContain('…');
    // 120 + 省略号，远小于原文 300
    expect(built!.text.length).toBeLessThan(300);
  });

  it('apply 调用 steer 回调并标记 consumed', () => {
    store.appendMessage(makeMsg('m1', '指令 A', 'P1'));
    const steer = vi.fn().mockReturnValue(true);
    const n = bridge.apply('agent-1', 3, steer);
    expect(n).toBe(1);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0]?.[0]).toContain('指令 A');
    expect(mailbox.getEntry('agent-1', 'm1')?.state).toBe('consumed');
  });

  it('steer 返回 false 时不标记 consumed', () => {
    store.appendMessage(makeMsg('m1', '指令 B', 'P1'));
    const n = bridge.apply('agent-1', 1, () => false);
    expect(n).toBe(0);
    expect(mailbox.getEntry('agent-1', 'm1')?.state).toBe('delivered');
  });

  it('合并窗口生效时文本带「合并 N 条」', () => {
    store.appendMessage({ ...makeMsg('a', '第一条', 'P1'), ts: 1000 });
    store.appendMessage({ ...makeMsg('b', '第二条', 'P1'), ts: 1100 });
    const built = bridge.buildSteering('agent-1', 1);
    expect(built!.text).toContain('合并 2 条');
  });

  it('正文缺失时给出明确占位而不是崩溃', () => {
    // 只入队、不写 thread_messages（模拟消息被清理）
    mailbox.enqueue({
      agentId: 'agent-1', messageId: 'ghost', threadKey: KEY, priority: 'P1', queuedAt: 1,
    });
    const built = bridge.buildSteering('agent-1', 1);
    expect(built!.text).toContain('消息正文缺失');
  });
});
