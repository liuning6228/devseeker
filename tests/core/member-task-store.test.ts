/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * MemberTaskStore（schema v8）单测：入队/执行/完成/恢复/取消/依赖/契约/评审/澄清。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, openSqliteDatabase, type SqliteDatabaseLike } from '../../src/core/storage/sqlite-db.js';
import {
  MemberTaskStore,
  MEMBER_CONTEXT_MAX_MESSAGES,
  trimMemberContext,
} from '../../src/core/collab/member-task-store.js';
import type { Message } from '../../src/providers/types.js';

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
    expect(store.countPending('member-t-1')).toBe(1);
    expect(store.requeueRunningForAgent('member-t-1')).toBe(1);
    expect(store.takeQueued('member-t-1').map((t) => t.taskId)).toEqual(['a']);
    expect(store.countPending('member-t-1')).toBe(1);
  });

  it('countPending counts queued+running and drops after finish', () => {
    store.enqueue(input('a'));
    store.enqueue(input('b'));
    expect(store.countPending('member-t-1')).toBe(2);
    store.markRunning('a', Date.now());
    expect(store.countPending('member-t-1')).toBe(2);
    store.finish('a', { ok: true, summary: 'done' }, Date.now());
    expect(store.countPending('member-t-1')).toBe(1);
    store.cancelQueuedForAgent('member-t-1', Date.now());
    expect(store.countPending('member-t-1')).toBe(0);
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

  it('persists waiting_clarification and restores to running after answer', () => {
    store.enqueue(input('a'));
    store.markRunning('a', 1);
    expect(store.countPending('member-t-1')).toBe(1);
    expect(
      store.markWaitingClarification('a', { question: '用 V1 还是 V2？' }, 2),
    ).toBe(true);
    expect(store.get('a')!.state).toBe('waiting_clarification');
    expect(store.countPending('member-t-1')).toBe(1);
    expect(
      (store.get('a')!.meta.clarification as { question: string }).question,
    ).toBe('用 V1 还是 V2？');

    expect(store.markClarificationAnswered('a', '用 V2', 3)).toBe(true);
    const answered = store.get('a')!;
    expect(answered.state).toBe('running');
    expect((answered.meta.clarification as { answer: string }).answer).toBe('用 V2');
  });

  it('requeues waiting_clarification tasks after a restart', () => {
    store.enqueue(input('a'));
    store.markRunning('a', 1);
    store.markWaitingClarification('a', { question: 'q' }, 2);
    expect(store.requeueRunningForAgent('member-t-1')).toBe(1);
    expect(store.takeQueued('member-t-1').map((t) => t.taskId)).toEqual(['a']);
  });

  it('saves reviewer verdict on the task board', () => {
    store.enqueue(input('a'));
    expect(
      store.saveReview('a', {
        verdict: 'changes_requested',
        findings: ['src/a.ts:10 缺少鉴权'],
        reviewerId: 'member-t-2',
        reviewerName: '审查',
        reviewedAt: 5,
      }),
    ).toBe(true);
    const row = store.get('a')!;
    expect(row.review).toMatchObject({
      verdict: 'changes_requested',
      findings: ['src/a.ts:10 缺少鉴权'],
    });
  });

  it('tracks accepted/changes_requested and open-team count', () => {
    store.enqueue(input('a'));
    store.markRunning('a', 1);
    store.finish('a', { ok: true, summary: 'done' }, 2);
    expect(store.get('a')!.state).toBe('done');
    expect(store.countOpenTeam('t1')).toBe(1); // done 尚未验收

    expect(store.accept('a', 3)).toBe(true);
    expect(store.get('a')!.state).toBe('accepted');
    expect(store.countOpenTeam('t1')).toBe(0);

    store.enqueue(input('b'));
    store.markRunning('b', 4);
    store.finish('b', { ok: true, summary: 'done' }, 5);
    store.patchMeta('b', {
      confirmation: { status: 'confirmed' },
      verification: { acceptanceResults: ['ok'] },
    });
    store.saveReview('b', {
      verdict: 'changes_requested',
      findings: ['补测试'],
      reviewerId: 'reviewer',
      reviewerName: '审查',
      reviewedAt: 5,
    });
    expect(store.requestChanges('b', '需要补测试', 6)).toBe(true);
    expect(store.get('b')!.state).toBe('changes_requested');
    expect(store.get('b')!.error).toBe('需要补测试');
    expect(store.countOpenTeam('t1')).toBe(1);

    expect(store.reopen('b')).toBe(true);
    expect(store.get('b')!.state).toBe('queued');
    expect(store.get('b')!.meta.confirmation).toBeUndefined();
    expect(store.get('b')!.meta.verification).toBeUndefined();
    expect(store.get('b')!.review).toBeUndefined();
  });

  it('countOpenTeam ignores non-assignment chat tasks', () => {
    store.enqueue({ ...input('chat'), kind: 'message' });
    store.markRunning('chat', 1);
    store.finish('chat', { ok: true, summary: 'answer' }, 2);
    expect(store.countOpenTeam('t1')).toBe(0);
  });

  it('persists task contract metadata and loads it back', () => {
    store.enqueue({
      ...input('a'),
      blockedBy: [],
      meta: {
        workstreamId: 'ws-1',
        acceptance: ['测试通过'],
        interfaces: ['fn a() 不变'],
        testCommand: 'npm test -- a',
      },
    });
    const row = store.get('a')!;
    expect(row.meta).toMatchObject({
      workstreamId: 'ws-1',
      acceptance: ['测试通过'],
      interfaces: ['fn a() 不变'],
      testCommand: 'npm test -- a',
    });
  });

  it('blockedBy tasks stay queued until every dependency is done', () => {
    store.enqueue(input('dep'));
    store.enqueue({ ...input('child'), blockedBy: ['dep'] });
    expect(store.takeQueued('member-t-1').map((t) => t.taskId)).toEqual(['dep']);

    const dep = store.get('dep')!;
    expect(dep.revision).toBe(0);
    expect(store.markRunning('dep', 1, dep.revision)).toBe(true);
    expect(store.finish('dep', { ok: true, summary: 'ok' }, 2)).toBe(true);

    expect(store.areDependenciesDone(store.get('child')!)).toBe(true);
    expect(store.takeQueued('member-t-1').map((t) => t.taskId)).toEqual(['child']);
    expect(store.countPendingTeam('t1')).toBe(1);
  });

  it('failed/cancelled dependencies keep dependents blocked', () => {
    store.enqueue(input('dep'));
    store.enqueue({ ...input('child'), blockedBy: ['dep'] });
    store.markRunning('dep', 1);
    store.finish('dep', { ok: false, error: 'boom' }, 2);
    expect(store.areDependenciesDone(store.get('child')!)).toBe(false);
    expect(store.takeQueued('member-t-1')).toHaveLength(0);
    expect(store.listReadyQueued('t1')).toHaveLength(0);
  });

  it('accepted dependencies count as done (v3.4.0)', () => {
    store.enqueue(input('dep'));
    store.enqueue({ ...input('child'), blockedBy: ['dep'] });
    store.markRunning('dep', 1);
    store.finish('dep', { ok: true, summary: 'ok' }, 2);
    expect(store.areDependenciesDone(store.get('child')!)).toBe(true);
    expect(store.accept('dep', 3)).toBe(true);
    expect(store.areDependenciesDone(store.get('child')!)).toBe(true);
  });

  it('settleInterrupted supports failed and in_review (v3.4.0)', () => {
    store.enqueue(input('a'));
    store.markRunning('a', 1);
    expect(store.settleInterrupted('a', {
      state: 'in_review',
      summary: '接管验收',
      error: '任务已被 Leader 中断',
      meta: { interruptedByLeader: true, interruptDisposition: 'review' },
    }, 2)).toBe(true);
    let row = store.get('a')!;
    expect(row.state).toBe('in_review');
    expect(row.resultOk).toBe(false);
    expect(row.meta.interruptedByLeader).toBe(true);
    expect(store.countOpenTeam('t1')).toBe(1);
    expect(store.accept('a', 3)).toBe(true);

    store.enqueue(input('b'));
    store.markRunning('b', 4);
    expect(store.settleInterrupted('b', {
      state: 'failed',
      error: '卡死',
      meta: { interruptedByLeader: true },
    }, 5)).toBe(true);
    row = store.get('b')!;
    expect(row.state).toBe('failed');
    expect(row.resultOk).toBe(false);
  });

  it('countOpenTeam includes failed so Leader must reopen/cancel (v3.4.0)', () => {
    store.enqueue(input('a'));
    store.markRunning('a', 1);
    store.finish('a', { ok: false, error: 'boom' }, 2);
    expect(store.countOpenTeam('t1')).toBe(1);
    expect(store.cancel('a', 3)).toBe(true);
    expect(store.get('a')!.state).toBe('cancelled');
    expect(store.countOpenTeam('t1')).toBe(0);
  });

  it('revision CAS rejects stale mutations; reassign/release bump revision', () => {
    store.enqueue(input('a'));
    expect(store.markRunning('a', 1, 99)).toBe(false);
    expect(store.markRunning('a', 1, 0)).toBe(true);
    expect(store.get('a')!.revision).toBe(1);

    expect(store.reassign('a', 'member-t-2', '后端', 0)).toBe(false);
    expect(store.reassign('a', 'member-t-2', '后端', 1)).toBe(true);
    expect(store.get('a')!.agentId).toBe('member-t-2');
    expect(store.get('a')!.revision).toBe(2);

    expect(store.release('a', 2)).toBe(true);
    expect(store.get('a')!.state).toBe('queued');
    expect(store.get('a')!.revision).toBe(3);
  });

  it('persists member descriptor snapshot and clears it with member state', () => {
    store.saveDescriptor('member-t-1', {
      agentId: 'member-t-1',
      agentName: 'teamabc-expert1',
      memberName: '前端',
      role: '实现',
      scope: ['src/ui'],
      providerId: 'deepseek-v4',
      promptLength: 1234,
      createdAt: 1,
      updatedAt: 1,
    });
    const store2 = new MemberTaskStore(db);
    expect(store2.loadDescriptor('member-t-1')?.agentName).toBe('teamabc-expert1');
    expect(store2.loadDescriptor('member-t-1')?.scope).toEqual(['src/ui']);
    store2.clearMemberState('member-t-1');
    expect(store2.loadDescriptor('member-t-1')).toBeUndefined();
  });

  it('persists member context and loads it back; clear removes it', () => {
    const messages: Message[] = [
      { role: 'user', content: '任务一：改 A.ts' },
      { role: 'assistant', content: '已读取 A.ts', toolCalls: [{ id: 't1', name: 'read_file', argsRaw: '{"file":"A.ts"}' }] },
      { role: 'tool', content: 'A.ts 内容', toolCallId: 't1' },
    ];
    store.saveContext('member-t-1', messages);
    // 新实例读回（验证确实落到 meta 表，而不是内存）
    const store2 = new MemberTaskStore(db);
    expect(store2.loadContext('member-t-1')).toEqual(messages);
    store2.clearContext('member-t-1');
    expect(store2.loadContext('member-t-1')).toBeUndefined();
  });

  it('validateCreate 统一拒绝缺失/自依赖/重复/环', () => {
    store.enqueue({ ...input('a'), blockedBy: ['b'] });
    store.enqueue({ ...input('b'), blockedBy: ['a'] });

    expect(store.validateCreate({ taskId: 'c', teamId: 't1', blockedBy: ['missing'] }))
      .toMatchObject({ ok: false });
    expect(store.validateCreate({ taskId: 'c', teamId: 't1', blockedBy: ['c'] }))
      .toMatchObject({ ok: false });
    expect(store.validateCreate({ taskId: 'c', teamId: 't1', blockedBy: ['a', 'a'] }))
      .toMatchObject({ ok: false });
    expect(store.validateCreate({ taskId: 'c', teamId: 't1', blockedBy: ['a'] }))
      .toMatchObject({ ok: false });
  });

  it('trimMemberContext keeps recent user turns and bounds large content', () => {
    const many: Message[] = [];
    for (let i = 0; i < 200; i += 1) {
      many.push({ role: 'user', content: `任务 ${i}` }, { role: 'assistant', content: `完成 ${i}` });
    }
    const trimmed = trimMemberContext(many);
    expect(trimmed.length).toBeLessThanOrEqual(MEMBER_CONTEXT_MAX_MESSAGES);
    expect(trimmed[0]?.role).toBe('user');

    // 单条超大正文会被截断，避免把整个上下文撑爆
    const huge: Message[] = [
      { role: 'user', content: 'x'.repeat(2_000_000) },
      { role: 'assistant', content: 'done' },
    ];
    const t = trimMemberContext(huge);
    expect(JSON.stringify(t).length).toBeLessThan(512 * 1024);
    expect(t[0]?.role).toBe('user');
  });
});
