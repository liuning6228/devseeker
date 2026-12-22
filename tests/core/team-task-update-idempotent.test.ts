/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · team_task_update accept/cancel 对终态幂等
 * 避免 Leader 重复收口/被取代任务清理时陷入 revision 冲突重试。
 */

import { describe, it, expect, vi } from 'vitest';
import { DualMindChatPanel } from '../../src/webview/panel.js';

function fakePanel(row: any) {
  const accept = vi.fn();
  const cancel = vi.fn();
  const fake: any = {
    resolveTeamTaskBoardCaller: () => ({
      ok: true,
      isLeader: true,
      team: { teamId: row.teamId, members: [] },
    }),
    getMemberTaskStore: () => ({
      get: (id: string) => (id === row.taskId ? row : undefined),
      accept,
      cancel,
      patchMeta: () => true,
    }),
    releaseReadyMemberTasks: () => undefined,
  };
  return { fake, accept, cancel };
}

describe('回归 · team_task_update 终态幂等', () => {
  it('已 accepted 任务再次 accept 幂等成功且不重复写库', async () => {
    const row = { taskId: 't1', teamId: 'team', state: 'accepted', revision: 9, meta: {} };
    const { fake, accept } = fakePanel(row);
    const out = await (DualMindChatPanel.prototype as any).handleTeamTaskUpdate.call(fake, {
      callerAgentId: 'leader',
      taskId: 't1',
      action: 'accept',
    });
    expect(out.ok).toBe(true);
    expect(out.message).toContain('幂等');
    expect(accept).not.toHaveBeenCalled();
  });

  it('已 cancelled 任务再次 cancel 幂等成功', async () => {
    const row = { taskId: 't2', teamId: 'team', state: 'cancelled', revision: 4, meta: {} };
    const { fake, cancel } = fakePanel(row);
    const out = await (DualMindChatPanel.prototype as any).handleTeamTaskUpdate.call(fake, {
      callerAgentId: 'leader',
      taskId: 't2',
      action: 'cancel',
      reason: '已被后续任务取代',
    });
    expect(out.ok).toBe(true);
    expect(out.message).toContain('幂等');
    expect(cancel).not.toHaveBeenCalled();
  });
});
