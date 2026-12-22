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

  it('forwards dependsOn and exposes task_id', async () => {
    const assign = vi.fn().mockResolvedValue({ ok: true, message: 'queued', taskId: 'mtask-2' });
    const tool = new AssignTaskTool({ assign });
    const r = await tool.execute({ agent: 'a', task: 'b', dependsOn: [' mtask-1 ', 'mtask-1'] }, ctx());
    expect(r.ok).toBe(true);
    expect(assign).toHaveBeenCalledWith({
      agent: 'a',
      task: 'b',
      wait: false,
      dependsOn: ['mtask-1'],
    });
    expect(r.content).toContain('task_id: mtask-2');
  });

  it('rejects wait=true combined with dependsOn', async () => {
    const assign = vi.fn();
    const tool = new AssignTaskTool({ assign });
    const r = await tool.execute({ agent: 'a', task: 'b', wait: true, dependsOn: ['x'] }, ctx());
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect(assign).not.toHaveBeenCalled();
  });

  it('forwards workstream/acceptance/interface contract fields', async () => {
    const assign = vi.fn().mockResolvedValue({ ok: true, message: 'queued', taskId: 'mtask-3' });
    const tool = new AssignTaskTool({ assign });
    const r = await tool.execute(
      {
        agent: 'a',
        task: 'b',
        workstreamId: ' ws-1 ',
        acceptance: ['测试通过'],
        relevantPaths: ['src/a.ts'],
        interfaces: ['fn a() 不变'],
        testCommand: 'npm test -- a',
      },
      ctx(),
    );
    expect(r.ok).toBe(true);
    expect(assign).toHaveBeenCalledWith({
      agent: 'a',
      task: 'b',
      wait: false,
      workstreamId: 'ws-1',
      acceptance: ['测试通过'],
      relevantPaths: ['src/a.ts'],
      interfaces: ['fn a() 不变'],
      testCommand: 'npm test -- a',
    });
  });

  it('forwards reviewOf for review tasks', async () => {
    const assign = vi.fn().mockResolvedValue({ ok: true, message: 'queued', taskId: 'review-1' });
    const tool = new AssignTaskTool({ assign });
    const r = await tool.execute({ agent: 'reviewer', task: '评审 a', reviewOf: 'task-a' }, ctx());
    expect(r.ok).toBe(true);
    expect(assign).toHaveBeenCalledWith({
      agent: 'reviewer',
      task: '评审 a',
      wait: false,
      reviewOf: 'task-a',
    });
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

describe('AssignTaskTool · execution timeout', () => {
  it('wait=true 阻塞等待成员完成，不被默认 30s 误杀', () => {
    const tool = new AssignTaskTool({ assign: vi.fn() });
    expect(tool.executionTimeoutMs).toBeGreaterThanOrEqual(600_000);
  });
});
