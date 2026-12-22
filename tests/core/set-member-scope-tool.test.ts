/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * set_member_scope 工具单测（v2.8.8）：参数校验、空作用域收回、错误映射。
 */

import { describe, it, expect, vi } from 'vitest';
import { SetMemberScopeTool } from '../../src/core/tools/set_member_scope.js';
import type { ToolContext } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx(signal?: AbortSignal): ToolContext {
  return {
    workspaceRoot: undefined,
    signal: signal ?? new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
  } as ToolContext;
}

describe('SetMemberScopeTool', () => {
  it('rejects empty member and non-array scope', async () => {
    const tool = new SetMemberScopeTool({ setScope: vi.fn() });
    const r1 = await tool.execute({ member: ' ', scope: [] }, ctx());
    expect(r1.ok).toBe(false);
    expect(r1.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);

    const r2 = await tool.execute(
      { member: 'Agent-1', scope: 'src' as unknown as string[] },
      ctx(),
    );
    expect(r2.ok).toBe(false);
    expect(r2.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });

  it('trims scope, drops blanks and forwards reason', async () => {
    const setScope = vi.fn().mockResolvedValue({ ok: true, message: 'ok', scope: ['src/core'] });
    const tool = new SetMemberScopeTool({ setScope });
    const r = await tool.execute(
      { member: ' Agent-1 ', scope: [' src/core ', '  '], reason: '需要改索引' },
      ctx(),
    );
    expect(r.ok).toBe(true);
    expect(setScope).toHaveBeenCalledWith({ member: 'Agent-1', scope: ['src/core'], reason: '需要改索引' });
  });

  it('allows empty scope to revoke write permission', async () => {
    const setScope = vi.fn().mockResolvedValue({ ok: true, message: '只读', scope: [] });
    const tool = new SetMemberScopeTool({ setScope });
    const r = await tool.execute({ member: 'Agent-2', scope: [] }, ctx());
    expect(r.ok).toBe(true);
    expect(setScope).toHaveBeenCalledWith({ member: 'Agent-2', scope: [] });
  });

  it('maps failure outcome to tool error', async () => {
    const tool = new SetMemberScopeTool({
      setScope: async () => ({ ok: false, message: '当前没有执行中的团队或成员' }),
    });
    const r = await tool.execute({ member: 'Agent-1', scope: ['src'] }, ctx());
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.TOOL_EXEC_FAILED);
    expect(r.content).toContain('没有执行中的团队');
  });

  it('returns aborted error when signal is aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const tool = new SetMemberScopeTool({ setScope: vi.fn() });
    const r = await tool.execute({ member: 'Agent-1', scope: ['src'] }, ctx(ac.signal));
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.TASK_LOOP_ABORTED);
  });
});
