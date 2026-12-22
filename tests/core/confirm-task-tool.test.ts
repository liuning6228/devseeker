/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * confirm_task 工具单测（v3.2.0）。
 */

import { describe, expect, it, vi } from 'vitest';
import { ConfirmTaskTool } from '../../src/core/tools/confirm_task.js';
import type { ToolContext } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx(): ToolContext {
  return {
    workspaceRoot: undefined,
    signal: new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
    agentId: 'member-1',
  } as ToolContext;
}

describe('ConfirmTaskTool', () => {
  it('forwards understanding/plan and confirms', async () => {
    const confirm = vi.fn().mockResolvedValue({ ok: true, message: '确认已记录' });
    const tool = new ConfirmTaskTool({ confirm });
    const r = await tool.execute(
      {
        understanding: '改 A 接口，保持兼容',
        plan: ['读 A.ts', '改实现', '跑测试'],
        files: ['src/a.ts'],
        risks: ['兼容旧调用'],
      },
      ctx(),
    );
    expect(r.ok).toBe(true);
    expect(confirm).toHaveBeenCalledWith({
      agentId: 'member-1',
      understanding: '改 A 接口，保持兼容',
      plan: ['读 A.ts', '改实现', '跑测试'],
      files: ['src/a.ts'],
      risks: ['兼容旧调用'],
    });
  });

  it('rejects empty plan and maps questions failure', async () => {
    const tool = new ConfirmTaskTool({ confirm: vi.fn() });
    expect((await tool.execute({ understanding: 'x', plan: [] }, ctx())).errorCode).toBe(
      ErrorCodes.TOOL_ARGS_INVALID,
    );

    const blocked = new ConfirmTaskTool({
      confirm: vi.fn().mockResolvedValue({ ok: false, message: '仍有疑问' }),
    });
    const r = await blocked.execute({ understanding: 'x', plan: ['p'] }, ctx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('仍有疑问');
  });
});
