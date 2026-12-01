/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * MemberTaskStore（schema v5）单测：入队/执行/完成/恢复/取消。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, openSqliteDatabase, type SqliteDatabaseLike } from '../../src/core/storage/sqlite-db.js';
import { MemberTaskStore } from '../../src/core/collab/member-task-store.js';

describe('MemberTaskStore', () => {
  let dir: string;
  let db: SqliteDatabaseLike;
  let store: MemberTaskStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'member-tasks-'));
    db = await openSqliteDatabase({ dbPath: join(dir, 'test.sqlite') });
    applyMigrations(db);
    store = new MemberTaskStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const input = (id: string, agentId = 'member-t-1') => ({
    taskId: id,
    sessionId: 's1',
    teamId: 't1',
    agentId,
    memberName: '前端',
    kind: 'assign' as const,
    prompt: `do ${id}`,
    createdAt: Date.now(),
  });

  it('enqueues and lists queued tasks in creation order', () => {
    store.enqueue({ ...input('a'), createdAt: 1 });
    store.enqueue({ ...input('b'), createdAt: 2 });
    const q = store.takeQueued('member-t-1');
    expect(q.map((t) => t.taskId)).toEqual(['a', 'b']);
    expect(store.countQueued('member-t-1')).toBe(2);
  });

  it('running tasks are requeued after a restart', () => {
    store.enqueue(input('a'));
    store.markRunning('a', Date.now());
    expect(store.takeQueued('member-t-1')).toHaveLength(0);
    expect(store.requeueRunningForAgent('member-t-1')).toBe(1);
    expect(store.takeQueued('member-t-1').map((t) => t.taskId)).toEqual(['a']);
  });

  it('finish records done/failed with summary or error', () => {
    store.enqueue(input('a'));
    store.markRunning('a', 1);
    store.finish('a', { ok: true, summary: 'ok' }, 2);
    let row = store.list('member-t-1')[0]!;
    expect(row.state).toBe('done');
    expect(row.resultOk).toBe(true);
    expect(row.resultSummary).toBe('ok');

    store.enqueue(input('b'));
    store.markRunning('b', 3);
    store.finish('b', { ok: false, error: 'boom' }, 4);
    row = store.list('member-t-1').find((r) => r.taskId === 'b')!;
    expect(row.state).toBe('failed');
    expect(row.error).toBe('boom');
  });

  it('cancelQueuedForAgent clears queued/running tasks', () => {
    store.enqueue(input('a'));
    store.enqueue(input('b'));
    store.markRunning('b', Date.now());
    expect(store.cancelQueuedForAgent('member-t-1', Date.now())).toBe(2);
    expect(store.countQueued('member-t-1')).toBe(0);
    expect(store.list('member-t-1').every((r) => r.state === 'cancelled')).toBe(true);
  });

  it('requeueAllRunning can be scoped to a session', () => {
    store.enqueue({ ...input('a'), sessionId: 's1' });
    store.enqueue({ ...input('b'), sessionId: 's2' });
    store.markRunning('a', 1);
    store.markRunning('b', 1);
    expect(store.requeueAllRunning('s1')).toBe(1);
  });
});
