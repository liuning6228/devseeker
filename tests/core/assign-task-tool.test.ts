/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * assign_task 工具单测（v2.8.5）：参数校验、wait 语义、错误映射。
 */

import { describe, it, expect, vi } from 'vitest';
import { AssignTaskTool } from '../../src/core/tools/assign_task.js';
import type { ToolContext } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx(): ToolContext {
  return {
    workspaceRoot: undefined,
    signal: new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
  } as ToolContext;
}

describe('AssignTaskTool', () => {
  it('rejects empty agent/task', async () => {
    const tool = new AssignTaskTool({ assign: vi.fn() });
    const r1 = await tool.execute({ agent: ' ', task: 'x' }, ctx());
    expect(r1.ok).toBe(false);
    expect(r1.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
    const r2 = await tool.execute({ agent: 'a', task: ' ' }, ctx());
    expect(r2.ok).toBe(false);
  });

  it('defaults wait=false and forwards context', async () => {
    const assign = vi.fn().mockResolvedValue({ ok: true, message: 'queued' });
    const tool = new AssignTaskTool({ assign });
    const r = await tool.execute({ agent: '前端', task: '改样式', context: '需求变了' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.content).toContain('queued');
    expect(assign).toHaveBeenCalledWith({
      agent: '前端',
      task: '改样式',
      context: '需求变了',
      wait: false,
    });
  });

  it('wraps wait=true summary in member_report', async () => {
    const tool = new AssignTaskTool({
      assign: async () => ({ ok: true, message: 'done', summary: '改完了' }),
    });
    const r = await tool.execute({ agent: 'a', task: 'b', wait: true }, ctx());
    expect(r.ok).toBe(true);
    expect(r.content).toContain('<member_report>');
    expect(r.content).toContain('改完了');
  });

  it('maps failure outcome to tool error with provided code', async () => {
    const tool = new AssignTaskTool({
      assign: async () => ({
        ok: false,
        message: '没有执行中的团队',
        errorCode: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      }),
    });
    const r = await tool.execute({ agent: 'a', task: 'b' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.SUBAGENT_INVOCATION_INVALID);
    expect(r.content).toContain('没有执行中的团队');
  });
});
