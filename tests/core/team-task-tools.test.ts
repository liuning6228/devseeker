/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * team_task_list/get/update 工具单测（v3.2.0）。
 */

import { describe, expect, it, vi } from 'vitest';
import {
  TeamTaskGetTool,
  TeamTaskListTool,
  TeamTaskUpdateTool,
} from '../../src/core/tools/team_task.js';
import type { ToolContext } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx(agentId = 'leader'): ToolContext {
  return {
    workspaceRoot: undefined,
    signal: new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
    agentId,
  } as ToolContext;
}

describe('team_task tools', () => {
  it('forwards list filters and clamps limit', async () => {
    const list = vi.fn().mockResolvedValue({ ok: true, message: 'task-1 [done]' });
    const tool = new TeamTaskListTool({ list });
    const r = await tool.execute({ status: 'done', agent: 'Agent-1', limit: 999 }, ctx('member-1'));
    expect(r.ok).toBe(true);
    expect(list).toHaveBeenCalledWith({
      callerAgentId: 'member-1',
      status: 'done',
      agent: 'Agent-1',
      limit: 200,
    });
  });

  it('forwards task get and update actions', async () => {
    const get = vi.fn().mockResolvedValue({ ok: true, message: 'details' });
    const g = new TeamTaskGetTool({ get });
    const r = await g.execute({ taskId: ' task-1 ' }, ctx());
    expect(r.ok).toBe(true);
    expect(get).toHaveBeenCalledWith({ callerAgentId: 'leader', taskId: 'task-1' });

    const update = vi.fn().mockResolvedValue({ ok: true, message: 'accepted' });
    const u = new TeamTaskUpdateTool({ update });
    const r2 = await u.execute(
      { taskId: 'task-1', action: 'accept', expectedRevision: 3 },
      ctx(),
    );
    expect(r2.ok).toBe(true);
    expect(update).toHaveBeenCalledWith({
      callerAgentId: 'leader',
      taskId: 'task-1',
      action: 'accept',
      expectedRevision: 3,
    });
  });

  it('rejects invalid action and missing task id', async () => {
    const tool = new TeamTaskUpdateTool({ update: vi.fn() });
    expect((await tool.execute({ taskId: '', action: 'accept' }, ctx())).errorCode).toBe(
      ErrorCodes.TOOL_ARGS_INVALID,
    );
    expect(
      (await tool.execute({ taskId: 'x', action: 'bad' as unknown as 'accept' }, ctx())).errorCode,
    ).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });
});
