/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · 只读评审任务 verify_task 不按写任务要求 tests/变更
 * 修复前：meta.testCommand 继承自被评审任务，runTests=false 时 testsPassed=false 永久 FAIL。
 * 修复后：评审任务只看 review verdict=approved 即通过。
 */

import { describe, it, expect } from 'vitest';
import { DualMindChatPanel } from '../../src/webview/panel.js';

function makeFakePanel(row: any) {
  const patched: any[] = [];
  const store = {
    get: (id: string) => (id === row.taskId ? row : undefined),
    patchMeta: (_id: string, patch: any) => { patched.push(patch); return true; },
  };
  const fake: any = {
    resolveTeamTaskBoardCaller: () => ({
      ok: true,
      isLeader: true,
      team: { teamId: row.teamId, members: [] },
    }),
    getMemberTaskStore: () => store,
    getPrimaryRootPath: () => undefined,
    fingerprintFiles: () => undefined,
    runVerificationCommand: () => { throw new Error('review task must not run tests'); },
    gitCapture: async () => ({ code: 1, out: '' }),
  };
  return { fake, patched };
}

describe('回归 · 评审任务 verify_task', () => {
  it('reviewOf 评审任务 + approved 结论：忽略 tests/runTests=false，整体 PASS', async () => {
    const row = {
      taskId: 'mtask-review-1',
      teamId: 'team-1',
      state: 'done',
      revision: 3,
      prompt: '评审任务',
      meta: {
        review: true,
        reviewOf: 'mtask-target',
        testCommand: 'npm test', // 继承自被评审任务，旧实现据此判 tests fail
      },
      review: { verdict: 'approved', findings: ['ok'], reviewerId: 'm2', reviewerName: 'rev', reviewedAt: 1 },
    };
    const { fake, patched } = makeFakePanel(row);
    const outcome = await (DualMindChatPanel.prototype as any).handleVerifyTask.call(fake, {
      callerAgentId: 'leader',
      taskId: row.taskId,
      runTests: false,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.passed).toBe(true);
    expect(outcome.message).toContain('tests=pass');
    expect(patched[0]?.verificationCheck?.passed).toBe(true);
  });

  it('评审任务缺少 approved 结论 → FAIL', async () => {
    const row = {
      taskId: 'mtask-review-2',
      teamId: 'team-1',
      state: 'done',
      revision: 3,
      prompt: '评审任务',
      meta: { review: true, reviewOf: 'mtask-target' },
      review: { verdict: 'changes_requested', findings: ['issue'], reviewerId: 'm2', reviewerName: 'rev', reviewedAt: 1 },
    };
    const { fake } = makeFakePanel(row);
    const outcome = await (DualMindChatPanel.prototype as any).handleVerifyTask.call(fake, {
      callerAgentId: 'leader',
      taskId: row.taskId,
      runTests: false,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('评审任务缺少 approved 评审结论');
  });
});
