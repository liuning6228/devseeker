/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { DualMindChatPanel } from '../../src/webview/panel.js';

function makeFakePanel(opts: { leaderEdited?: string[]; extraFiles?: string[] } = {}) {
  const patched: any[] = [];
  const row: any = {
    taskId: 'mtask-scope-1',
    teamId: 'team-1',
    agentId: 'm1',
    state: 'done',
    revision: 1,
    createdAt: Date.now() - 10_000,
    prompt: '实现功能',
    meta: {
      review: true,
      reviewOf: 'mtask-target',
      changedFiles: ['other/x.ts', ...(opts.extraFiles ?? [])],
      verification: {
        files: ['other/x.ts', ...(opts.extraFiles ?? [])],
        evidenceFingerprint: 'fp',
      },
    },
    review: { verdict: 'approved', findings: [], reviewerId: 'm2', reviewerName: 'rev', reviewedAt: 1 },
  };
  const store = {
    get: (id: string) => (id === row.taskId ? row : undefined),
    patchMeta: (_id: string, patch: any) => { patched.push(patch); return true; },
  };
  const sessionId = 'sess-1';
  const leaderEditedPathsBySession = new Map<string, Map<string, number>>();
  if (opts.leaderEdited) {
    leaderEditedPathsBySession.set(
      sessionId,
      new Map(opts.leaderEdited.map((p) => [p, Date.now() + 1000])),
    );
  }
  const fake: any = {
    currentSession: { id: sessionId },
    leaderEditedPathsBySession,
    resolveTeamTaskBoardCaller: () => ({
      ok: true,
      isLeader: true,
      team: { teamId: 'team-1', members: [{ id: 'm1', scope: ['src'] }] },
    }),
    getMemberTaskStore: () => store,
    getPrimaryRootPath: () => '/tmp/ws',
    fingerprintFiles: () => 'fp',
    runVerificationCommand: async () => ({ code: 0, out: 'ok' }),
    gitCapture: async () => ({ code: 1, out: '' }),
  };
  return { fake, patched };
}

describe('回归 · verify_task scope 越界豁免（v3.9.3）', () => {
  it('越界文件未豁免 → FAIL 并提示可传 leaderOwnedPaths', async () => {
    const { fake } = makeFakePanel();
    const outcome = await (DualMindChatPanel.prototype as any).handleVerifyTask.call(fake, {
      callerAgentId: 'leader',
      taskId: 'mtask-scope-1',
      runTests: true,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('scope=fail');
    expect(outcome.message).toContain('other/x.ts');
    expect(outcome.message).toContain('leaderOwnedPaths');
  });

  it('显式传 leaderOwnedPaths → 豁免并 PASS，check 记录 scopeExempted', async () => {
    const { fake, patched } = makeFakePanel();
    const outcome = await (DualMindChatPanel.prototype as any).handleVerifyTask.call(fake, {
      callerAgentId: 'leader',
      taskId: 'mtask-scope-1',
      runTests: true,
      leaderOwnedPaths: ['./other/x.ts'],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.passed).toBe(true);
    expect(outcome.message).toContain('scope=ok');
    expect(patched[0]?.verificationCheck?.scopeExempted).toEqual(['other/x.ts']);
  });

  it('Leader 会话内自动记录的代改路径也可豁免', async () => {
    const { fake } = makeFakePanel({ leaderEdited: ['other/x.ts'] });
    const outcome = await (DualMindChatPanel.prototype as any).handleVerifyTask.call(fake, {
      callerAgentId: 'leader',
      taskId: 'mtask-scope-1',
      runTests: true,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.passed).toBe(true);
  });

  it('工作区外 leaderOwnedPaths 不再整单拒绝，按越界规则给出完整失败清单', async () => {
    const { fake } = makeFakePanel();
    const outcome = await (DualMindChatPanel.prototype as any).handleVerifyTask.call(fake, {
      callerAgentId: 'leader',
      taskId: 'mtask-scope-1',
      runTests: true,
      leaderOwnedPaths: ['./other/x.ts', '../../../../tmp/preflight.ts'],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.passed).toBe(true);
  });

  it('工作区外文件经 Leader 认领后 scope 可通过并记录 scopeExternalFiles', async () => {
    const { fake, patched } = makeFakePanel({
      extraFiles: ['../../../../tmp/preflight.ts'],
    });
    const outcome = await (DualMindChatPanel.prototype as any).handleVerifyTask.call(fake, {
      callerAgentId: 'leader',
      taskId: 'mtask-scope-1',
      runTests: true,
      leaderOwnedPaths: ['other/x.ts', '../../../../tmp/preflight.ts'],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.passed).toBe(true);
    expect(patched[0]?.verificationCheck?.scopeExternalFiles).toEqual(['../../../../tmp/preflight.ts']);
  });

  it('工作区外文件未认领时 scope 失败并明确提示', async () => {
    const { fake, patched } = makeFakePanel({
      extraFiles: ['../../../../tmp/preflight.ts'],
    });
    const outcome = await (DualMindChatPanel.prototype as any).handleVerifyTask.call(fake, {
      callerAgentId: 'leader',
      taskId: 'mtask-scope-1',
      runTests: true,
      leaderOwnedPaths: ['other/x.ts'],
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.passed).toBe(false);
    expect(outcome.message).toContain('工作区外文件未经 Leader 认领');
    expect(outcome.message).toContain('../../../../tmp/preflight.ts');
    expect(outcome.message).toContain('external=1');
    expect(patched[0]?.verificationCheck?.scopeExternalUnapproved).toEqual(['../../../../tmp/preflight.ts']);
  });
});
