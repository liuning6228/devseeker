/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * list_agents / wait_agent / interrupt_agent 工具单测（v2.10.0）。
 */

import { describe, expect, it, vi } from 'vitest';
import { InterruptAgentTool } from '../../src/core/tools/interrupt_agent.js';
import { ListAgentsTool } from '../../src/core/tools/list_agents.js';
import { WaitAgentTool } from '../../src/core/tools/wait_agent.js';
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

describe('ListAgentsTool', () => {
  it('forwards includeInactive and returns list', async () => {
    const list = vi.fn().mockResolvedValue({ ok: true, message: 'Agent-1 running' });
    const tool = new ListAgentsTool({ list });
    const r = await tool.execute({ includeInactive: false }, ctx());
    expect(r.ok).toBe(true);
    expect(r.content).toContain('running');
    expect(list).toHaveBeenCalledWith({ includeInactive: false });
  });

  it('defaults includeInactive to true and maps failures', async () => {
    const list = vi.fn().mockResolvedValue({ ok: false, message: '没有团队' });
    const tool = new ListAgentsTool({ list });
    const r = await tool.execute({}, ctx());
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.TOOL_EXEC_FAILED);
    expect(list).toHaveBeenCalledWith({ includeInactive: true });
  });

  it('rejects invalid includeInactive and aborted signal', async () => {
    const tool = new ListAgentsTool({ list: vi.fn() });
    const r = await tool.execute({ includeInactive: 'x' as unknown as boolean }, ctx());
    expect(r.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);

    const ac = new AbortController();
    ac.abort();
    const r2 = await tool.execute({}, ctx(ac.signal));
    expect(r2.errorCode).toBe(ErrorCodes.TASK_LOOP_ABORTED);
  });
});

describe('WaitAgentTool', () => {
  it('uses default timeout and waits for any member', async () => {
    const wait = vi.fn().mockResolvedValue({ ok: true, message: '有新消息' });
    const tool = new WaitAgentTool({ wait });
    const r = await tool.execute({}, ctx());
    expect(r.ok).toBe(true);
    expect(wait).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 30000, drainAll: false, signal: expect.any(AbortSignal) }),
    );
    expect(wait.mock.calls[0]![0]).not.toHaveProperty('agent');
  });

  it('clamps timeout, trims agent and forwards drainAll', async () => {
    const wait = vi.fn().mockResolvedValue({ ok: true, message: 'drained' });
    const tool = new WaitAgentTool({ wait });
    const r = await tool.execute({ agent: ' 前端 ', timeoutMs: 1, drainAll: true }, ctx());
    expect(r.ok).toBe(true);
    expect(wait).toHaveBeenCalledWith(
      expect.objectContaining({ agent: '前端', timeoutMs: 500, drainAll: true }),
    );

    await tool.execute({ timeoutMs: 999999 }, ctx());
    expect(wait).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 120000 }));
  });

  it('maps wait failure and invalid args', async () => {
    const tool = new WaitAgentTool({ wait: vi.fn().mockResolvedValue({ ok: false, message: '超时' }) });
    const r = await tool.execute({}, ctx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('超时');

    const bad = new WaitAgentTool({ wait: vi.fn() });
    expect((await bad.execute({ timeoutMs: Number.NaN }, ctx())).errorCode).toBe(
      ErrorCodes.TOOL_ARGS_INVALID,
    );
    expect((await bad.execute({ drainAll: 'x' as unknown as boolean }, ctx())).errorCode).toBe(
      ErrorCodes.TOOL_ARGS_INVALID,
    );
  });
});

describe('InterruptAgentTool', () => {
  it('forwards agent/reason with default fail disposition', async () => {
    const interrupt = vi.fn().mockResolvedValue({ ok: true, message: '已中断' });
    const tool = new InterruptAgentTool({ interrupt });
    const r = await tool.execute({ agent: ' 前端 ', reason: '方向错误' }, ctx());
    expect(r.ok).toBe(true);
    expect(interrupt).toHaveBeenCalledWith({
      agent: '前端',
      reason: '方向错误',
      disposition: 'fail',
    });
  });

  it('forwards disposition=review and rejects invalid values (v3.4.0)', async () => {
    const interrupt = vi.fn().mockResolvedValue({ ok: true, message: '已中断' });
    const tool = new InterruptAgentTool({ interrupt });
    const r = await tool.execute({ agent: '前端', disposition: 'review' }, ctx());
    expect(r.ok).toBe(true);
    expect(interrupt).toHaveBeenCalledWith({ agent: '前端', disposition: 'review' });

    const bad = await tool.execute(
      { agent: '前端', disposition: 'x' as unknown as 'fail' },
      ctx(),
    );
    expect(bad.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });

  it('rejects empty agent and maps failures', async () => {
    const tool = new InterruptAgentTool({ interrupt: vi.fn() });
    expect((await tool.execute({ agent: ' ' }, ctx())).errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);

    const failing = new InterruptAgentTool({
      interrupt: vi.fn().mockResolvedValue({ ok: false, message: '没有正在执行的任务' }),
    });
    const r = await failing.execute({ agent: '前端' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('没有正在执行');
  });
});

describe('WaitAgentTool · execution timeout', () => {
  it('最长等待 120s，executionTimeoutMs 覆盖最大参数', () => {
    const tool = new WaitAgentTool({ wait: vi.fn() });
    expect(tool.executionTimeoutMs).toBeGreaterThan(120_000);
  });
});
