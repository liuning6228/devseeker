/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * request_clarification 工具单测（v3.1.0）：参数校验、超时/取消映射。
 */

import { describe, expect, it, vi } from 'vitest';
import { RequestClarificationTool } from '../../src/core/tools/request_clarification.js';
import type { ToolContext } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx(signal?: AbortSignal): ToolContext {
  return {
    workspaceRoot: undefined,
    signal: signal ?? new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
    agentId: 'member-1',
  } as ToolContext;
}

describe('RequestClarificationTool', () => {
  it('forwards question/context and defaults timeout', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, message: 'answered', answer: '用 V2 接口' });
    const tool = new RequestClarificationTool({ request });
    const r = await tool.execute({ question: ' 用 V1 还是 V2？', context: '当前调用方在 src/api' }, ctx());
    expect(r.ok).toBe(true);
    expect(r.content).toContain('用 V2 接口');
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'member-1',
        question: '用 V1 还是 V2？',
        context: '当前调用方在 src/api',
        timeoutMs: 300_000,
      }),
    );
  });

  it('clamps timeout and rejects invalid args', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, message: 'ok', answer: 'a' });
    const tool = new RequestClarificationTool({ request });
    await tool.execute({ question: 'q', timeoutMs: 1 }, ctx());
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 10_000 }));
    await tool.execute({ question: 'q', timeoutMs: 99999999 }, ctx());
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 600_000 }));

    const bad = new RequestClarificationTool({ request: vi.fn() });
    expect((await bad.execute({ question: ' ' }, ctx())).errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect((await bad.execute({ question: 'q', timeoutMs: Number.NaN }, ctx())).errorCode).toBe(
      ErrorCodes.TOOL_ARGS_INVALID,
    );
  });

  it('maps timeout/cancel without pretending it was answered', async () => {
    const timed = new RequestClarificationTool({
      request: vi.fn().mockResolvedValue({ ok: false, message: 'timeout', timedOut: true }),
    });
    const r = await timed.execute({ question: 'q' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('停止当前任务');

    const ac = new AbortController();
    ac.abort();
    const cancelled = new RequestClarificationTool({ request: vi.fn() });
    const r2 = await cancelled.execute({ question: 'q' }, ctx(ac.signal));
    expect(r2.errorCode).toBe(ErrorCodes.TASK_LOOP_ABORTED);
  });
});

describe('RequestClarificationTool · execution timeout', () => {
  it('默认等待 300s / 最大 600s，executionTimeoutMs 覆盖最大参数', () => {
    const tool = new RequestClarificationTool({ request: vi.fn() });
    expect(tool.executionTimeoutMs).toBeGreaterThan(600_000);
  });
});
