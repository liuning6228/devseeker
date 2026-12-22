/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it, vi } from 'vitest';
import { RefreshMemberAgentsTool } from '../../src/core/tools/refresh_member_agents.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx() {
  return {
    signal: { aborted: false } as AbortSignal,
    workspaceRoot: '/tmp/ws',
    agentId: 'leader',
  };
}

describe('RefreshMemberAgentsTool', () => {
  it('forwards target and default overwriteModified=false', async () => {
    const refresh = vi.fn().mockResolvedValue({ ok: true, message: '已刷新' });
    const tool = new RefreshMemberAgentsTool({ refresh });
    const r = await tool.execute({ agent: ' Agent-1 ' }, ctx());
    expect(r.ok).toBe(true);
    expect(refresh).toHaveBeenCalledWith({
      callerAgentId: 'leader',
      agent: 'Agent-1',
      overwriteModified: false,
    });
  });

  it('forwards overwriteModified=true', async () => {
    const refresh = vi.fn().mockResolvedValue({ ok: true, message: '已刷新' });
    const tool = new RefreshMemberAgentsTool({ refresh });
    await tool.execute({ overwriteModified: true }, ctx());
    expect(refresh).toHaveBeenCalledWith({ callerAgentId: 'leader', overwriteModified: true });
  });

  it('rejects invalid args and maps failures', async () => {
    const tool = new RefreshMemberAgentsTool({ refresh: vi.fn() });
    expect((await tool.execute({ agent: 1 as unknown as string }, ctx())).errorCode)
      .toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect((await tool.execute({ overwriteModified: 'x' as unknown as boolean }, ctx())).errorCode)
      .toBe(ErrorCodes.TOOL_ARGS_INVALID);

    const failing = new RefreshMemberAgentsTool({
      refresh: vi.fn().mockResolvedValue({ ok: false, message: '没有执行中的团队' }),
    });
    const r = await failing.execute({}, ctx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('没有执行中的团队');
  });
});
