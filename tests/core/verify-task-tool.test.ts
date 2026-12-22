/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it, vi } from 'vitest';
import { VerifyTaskTool } from '../../src/core/tools/verify_task.js';
import type { ToolContext } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx(): ToolContext {
  return {
    workspaceRoot: undefined,
    signal: new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
    agentId: 'leader',
  } as ToolContext;
}

describe('VerifyTaskTool', () => {
  it('forwards taskId/runTests', async () => {
    const verify = vi.fn().mockResolvedValue({ ok: true, passed: true, message: 'PASS' });
    const tool = new VerifyTaskTool({ verify });
    const r = await tool.execute({ taskId: ' task-1 ', runTests: false }, ctx());
    expect(r.ok).toBe(true);
    expect(verify).toHaveBeenCalledWith({
      callerAgentId: 'leader',
      taskId: 'task-1',
      runTests: false,
    });
  });

  it('forwards leaderTakeover for interrupted tasks (v3.4.0)', async () => {
    const verify = vi.fn().mockResolvedValue({ ok: true, passed: true, message: 'PASS' });
    const tool = new VerifyTaskTool({ verify });
    await tool.execute({ taskId: 'task-1', leaderTakeover: true }, ctx());
    expect(verify).toHaveBeenCalledWith({
      callerAgentId: 'leader',
      taskId: 'task-1',
      runTests: true,
      leaderTakeover: true,
    });
  });

  it('maps failed verification to tool error', async () => {
    const tool = new VerifyTaskTool({
      verify: vi.fn().mockResolvedValue({ ok: true, passed: false, message: 'scope fail' }),
    });
    const r = await tool.execute({ taskId: 'task-1' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('scope fail');
  });

  it('forwards leaderOwnedPaths and trims/dedupes values (v3.9.3)', async () => {
    const verify = vi.fn().mockResolvedValue({ ok: true, passed: true, message: 'PASS' });
    const tool = new VerifyTaskTool({ verify });
    await tool.execute(
      { taskId: 'task-1', leaderOwnedPaths: [' modules/devseeker/package.json ', 'modules/devseeker/package.json'] },
      ctx(),
    );
    expect(verify).toHaveBeenCalledWith({
      callerAgentId: 'leader',
      taskId: 'task-1',
      runTests: true,
      leaderOwnedPaths: ['modules/devseeker/package.json'],
    });
  });

  it('rejects invalid leaderOwnedPaths', async () => {
    const tool = new VerifyTaskTool({ verify: vi.fn() });
    const r = await tool.execute({ taskId: 'task-1', leaderOwnedPaths: [''] }, ctx());
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });

  it('rejects empty taskId', async () => {
    const tool = new VerifyTaskTool({ verify: vi.fn() });
    const r = await tool.execute({ taskId: ' ' }, ctx());
    expect(r.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });
});

describe('VerifyTaskTool · execution timeout', () => {
  it('内部测试命令超时 180s，executionTimeoutMs 覆盖之', () => {
    const tool = new VerifyTaskTool({ verify: vi.fn() });
    expect(tool.executionTimeoutMs).toBeGreaterThanOrEqual(180_000);
  });
});
