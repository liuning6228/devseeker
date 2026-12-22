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
import {
  describeObligation,
  makeObligationId,
  MentionObligationStore,
  MENTION_TIMEOUT_MS,
} from '../../src/core/collab/mention-obligation.js';

describe('MentionObligationStore（FR-4.2）', () => {
  let db: SqliteDatabaseLike;
  let store: MentionObligationStore;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-ob-'));
    const opened = await openSqliteDatabase({ dbPath: join(tmpDir, 'o.sqlite') });
    if (opened instanceof InMemoryDb) throw new Error('SQLite 不可用');
    db = opened;
    applyMigrations(db);
    store = new MentionObligationStore(db);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const mk = (over: Partial<Parameters<typeof store.create>[0]> = {}) => ({
    obligationId: 'ob-1',
    threadKey: 'dm--a--b',
    messageId: 'm1',
    mentionedAgentId: 'agent-1',
    issuerId: 'leader',
    createdAt: 1_000_000,
    ...over,
  });

  it('创建后为 pending，deadline = now + 60s', () => {
    store.create(mk());
    const list = store.listPending('agent-1');
    expect(list).toHaveLength(1);
    expect(list[0]?.state).toBe('pending');
    expect(list[0]?.deadlineAt).toBe(1_000_000 + MENTION_TIMEOUT_MS);
  });

  it('重复创建幂等（同 obligationId）', () => {
    store.create(mk());
    store.create(mk());
    expect(store.pendingCount('agent-1')).toBe(1);
  });

  it('markAnswered 清零 pending 并记录应答消息', () => {
    store.create(mk());
    const n = store.markAnswered('agent-1', 'dm--a--b', 'm-answer');
    expect(n).toBe(1);
    expect(store.pendingCount('agent-1')).toBe(0);

    const all = store.listByMessage('m1');
    expect(all[0]?.state).toBe('answered');
    expect(all[0]?.answerMessageId).toBe('m-answer');
  });

  it('markAnswered 只影响同线程，不影响其他线程的义务', () => {
    store.create(mk({ obligationId: 'ob-1', threadKey: 'dm--a--b' }));
    store.create(mk({ obligationId: 'ob-2', threadKey: 'dm--a--c', messageId: 'm2' }));
    store.markAnswered('agent-1', 'dm--a--b', 'ans');
    expect(store.pendingCount('agent-1')).toBe(1); // 另一线程仍 pending
  });

  it('markAnswered 对无义务的 agent 返回 0', () => {
    expect(store.markAnswered('nobody', 'dm--a--b', 'x')).toBe(0);
  });

  it('escalateExpired：未到期的不动', () => {
    store.create(mk());
    const expired = store.escalateExpired(1_000_000 + 1000);
    expect(expired).toHaveLength(0);
    expect(store.pendingCount('agent-1')).toBe(1);
  });

  it('escalateExpired：到期后转 escalated 并返回条目', () => {
    store.create(mk());
    const now = 1_000_000 + MENTION_TIMEOUT_MS + 1;
    const expired = store.escalateExpired(now);
    expect(expired).toHaveLength(1);
    expect(expired[0]?.state).toBe('escalated');
    expect(expired[0]?.escalatedAt).toBe(now);
    expect(store.pendingCount('agent-1')).toBe(0);
  });

  it('escalateExpired 幂等：第二次不再返回', () => {
    store.create(mk());
    const t = 1_000_000 + MENTION_TIMEOUT_MS + 1;
    expect(store.escalateExpired(t)).toHaveLength(1);
    expect(store.escalateExpired(t)).toHaveLength(0);
  });

  it('已回应的义务不会被 escalate', () => {
    store.create(mk());
    store.markAnswered('agent-1', 'dm--a--b', 'ans');
    expect(store.escalateExpired(1_000_000 + MENTION_TIMEOUT_MS + 1)).toHaveLength(0);
  });

  it('waive 免除义务', () => {
    store.create(mk());
    store.waive('ob-1');
    expect(store.pendingCount('agent-1')).toBe(0);
    expect(store.listByMessage('m1')[0]?.state).toBe('waived');
  });

  it('同一消息 @ 多人 → 多条独立义务', () => {
    store.create(mk({ obligationId: 'ob-a1', mentionedAgentId: 'agent-1' }));
    store.create(mk({ obligationId: 'ob-a2', mentionedAgentId: 'agent-2' }));
    expect(store.pendingCount('agent-1')).toBe(1);
    expect(store.pendingCount('agent-2')).toBe(1);
    expect(store.listByMessage('m1')).toHaveLength(2);
  });

  describe('pendingInThread（AC-4.2.3）', () => {
    it('返回线程内全部 pending 义务', () => {
      store.create(mk({ obligationId: 'ob-1', mentionedAgentId: 'a1' }));
      store.create(mk({ obligationId: 'ob-2', messageId: 'm2', mentionedAgentId: 'a2' }));
      const list = store.pendingInThread('dm--a--b');
      expect(list).toHaveLength(2);
    });

    it('排除指定 agent', () => {
      store.create(mk({ obligationId: 'ob-1', mentionedAgentId: 'leader' }));
      store.create(mk({ obligationId: 'ob-2', messageId: 'm2', mentionedAgentId: 'a2' }));
      const list = store.pendingInThread('dm--a--b', 'leader');
      expect(list).toHaveLength(1);
      expect(list[0]!.mentionedAgentId).toBe('a2');
    });

    it('已回应的不出现', () => {
      store.create(mk({ obligationId: 'ob-1', mentionedAgentId: 'a1' }));
      store.markAnswered('a1', 'dm--a--b', 'ans');
      expect(store.pendingInThread('dm--a--b')).toHaveLength(0);
    });

    it('其他线程的不计入', () => {
      store.create(mk({ obligationId: 'ob-1', threadKey: 'dm--x--y' }));
      expect(store.pendingInThread('dm--a--b')).toHaveLength(0);
    });
  });
});

describe('describeObligation（AC-4.2.4 角标文案）', () => {
  const base = {
    obligationId: 'x', threadKey: 't', messageId: 'm',
    mentionedAgentId: 'a', issuerId: 'l', createdAt: 0, deadlineAt: 1,
  };

  it('pending 说「将在下一轮回应」而不是「正在输入」', () => {
    expect(describeObligation({ ...base, state: 'pending' })).toBe('将在下一轮回应');
  });

  it('四态都有文案', () => {
    for (const s of ['pending', 'answered', 'escalated', 'waived'] as const) {
      expect(describeObligation({ ...base, state: s })).toBeTruthy();
    }
  });

  it('makeObligationId 对同一对 (消息, agent) 稳定', () => {
    expect(makeObligationId('m1', 'a1')).toBe(makeObligationId('m1', 'a1'));
    expect(makeObligationId('m1', 'a1')).not.toBe(makeObligationId('m1', 'a2'));
  });
});
