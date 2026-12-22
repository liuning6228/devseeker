/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it, vi } from 'vitest';
import { StartGroupReviewTool } from '../../src/core/tools/start_group_review.js';
import { PublishReviewTasksTool } from '../../src/core/tools/publish_review_tasks.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx() {
  return {
    signal: { aborted: false } as AbortSignal,
    workspaceRoot: '/tmp/ws',
    agentId: 'member-2',
  };
}

describe('StartGroupReviewTool', () => {
  it('forwards normalized args and defaults', async () => {
    const start = vi.fn().mockResolvedValue({ ok: true, roundId: 'r1', message: 'ok' });
    const tool = new StartGroupReviewTool({ start });
    const r = await tool.execute({
      topic: ' 评审方案 ',
      participants: [' Agent-1 ', 'Agent-3'],
      initiatorStatement: ' 我的意见 ',
    }, ctx());
    expect(r.ok).toBe(true);
    expect(start).toHaveBeenCalledWith({
      callerAgentId: 'member-2',
      topic: '评审方案',
      participants: ['Agent-1', 'Agent-3'],
      initiatorStatement: '我的意见',
      deadlineMs: 600_000,
      expectedOutcome: 'tasks',
      parallel: true,
    });
  });

  it('clamps deadline and accepts summary-only/parallel=false', async () => {
    const start = vi.fn().mockResolvedValue({ ok: true, roundId: 'r1', message: 'ok' });
    const tool = new StartGroupReviewTool({ start });
    await tool.execute({
      topic: '评审',
      deadlineMs: 1,
      expectedOutcome: 'summary',
      parallel: false,
    }, ctx());
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      deadlineMs: 10_000,
      expectedOutcome: 'summary',
      parallel: false,
    }));
  });

  it('rejects invalid args and maps failure', async () => {
    const tool = new StartGroupReviewTool({ start: vi.fn() });
    expect((await tool.execute({ topic: ' ' }, ctx())).errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect((await tool.execute({
      topic: '评审',
      expectedOutcome: 'x' as unknown as 'tasks',
    }, ctx())).errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);

    const failing = new StartGroupReviewTool({
      start: vi.fn().mockResolvedValue({ ok: false, message: '没有参与者' }),
    });
    const r = await failing.execute({ topic: '评审' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('没有参与者');
  });
});

describe('PublishReviewTasksTool', () => {
  it('forwards round/summary/tasks', async () => {
    const publish = vi.fn().mockResolvedValue({ ok: true, message: 'ok', taskIds: ['t1'] });
    const tool = new PublishReviewTasksTool({ publish });
    const r = await tool.execute({
      roundId: ' r1 ',
      summary: ' 结论 ',
      tasks: [{ agent: 'Agent-1', task: '实现 A', acceptance: ['ok'] }],
    }, ctx());
    expect(r.ok).toBe(true);
    expect(publish).toHaveBeenCalledWith({
      callerAgentId: 'member-2',
      roundId: 'r1',
      summary: '结论',
      tasks: [{ agent: 'Agent-1', task: '实现 A', acceptance: ['ok'] }],
    });
  });

  it('allows summary-only and rejects empty required fields', async () => {
    const publish = vi.fn().mockResolvedValue({ ok: true, message: 'ok' });
    const tool = new PublishReviewTasksTool({ publish });
    await tool.execute({ roundId: 'r1', summary: '总结' }, ctx());
    expect(publish).toHaveBeenCalledWith({
      callerAgentId: 'member-2',
      roundId: 'r1',
      summary: '总结',
    });

    const bad = new PublishReviewTasksTool({ publish: vi.fn() });
    expect((await bad.execute({ roundId: ' ', summary: 'x' }, ctx())).errorCode)
      .toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect((await bad.execute({ roundId: 'r1', summary: ' ' }, ctx())).errorCode)
      .toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });

  it('maps failure', async () => {
    const tool = new PublishReviewTasksTool({
      publish: vi.fn().mockResolvedValue({ ok: false, message: '不是 Leader' }),
    });
    const r = await tool.execute({ roundId: 'r1', summary: 's' }, ctx());
    expect(r.ok).toBe(false);
    expect(r.content).toContain('不是 Leader');
  });
});
