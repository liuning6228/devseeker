/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * SendMessageTool 发送守卫测试（v2.1.2 · 设计 §7.3）
 *
 * 只测新增的 `guardSend` 接线：被拦的消息不得调用 findRunningAgent / resume /
 * onMessageSent（否则会出现“守了但照发”的假拦截）。
 */

import { describe, expect, it } from 'vitest';
import { SendMessageTool } from '../../src/core/tools/send_message.js';
import type { ToolContext } from '../../src/core/tools/types.js';

const ctx: ToolContext = {
  workspaceRoot: undefined,
  signal: new AbortController().signal,
  taskId: 't',
  toolCallId: 'c',
};

function makeTool(overrides: {
  guardSend?: (i: { to: string; message: string }) => { allowed: boolean; reason?: string };
  onMessageSent?: () => void;
  resumeCalls?: { n: number };
}) {
  const resumeCalls = overrides.resumeCalls ?? { n: 0 };
  return new SendMessageTool({
    findRunningAgent: (agentId) =>
      agentId
        ? {
            description: agentId,
            resume: async () => {
              resumeCalls.n += 1;
              return { summary: 'ok', toolCalls: 0 };
            },
          }
        : undefined,
    ...(overrides.guardSend ? { guardSend: overrides.guardSend } : {}),
    ...(overrides.onMessageSent ? { onMessageSent: overrides.onMessageSent } : {}),
  });
}

describe('SendMessageTool · 超时预算（v3.9.3）', () => {
  it('同步 resume 等待与 assign_task 同量级，不再被默认 30s 误杀', () => {
    const tool = makeTool({});
    expect(tool.executionTimeoutMs).toBeGreaterThanOrEqual(600_000);
  });
});

describe('SendMessageTool · guardSend（设计 §7.3）', () => {
  it('守卫拒绝 → ok:false，且不投递、不落库', async () => {
    const calls = { n: 0 };
    let persisted = 0;
    const tool = makeTool({
      guardSend: () => ({ allowed: false, reason: '发送过于频繁（>20 条/分钟）' }),
      onMessageSent: () => { persisted += 1; },
      resumeCalls: calls,
    });

    const res = await tool.execute({ to: 'leader', message: 'hi' }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('发送过于频繁');
    expect(calls.n).toBe(0);
    expect(persisted).toBe(0);
  });

  it('守卫放行 → 正常投递并落库', async () => {
    const calls = { n: 0 };
    let persisted = 0;
    const tool = makeTool({
      guardSend: () => ({ allowed: true }),
      onMessageSent: () => { persisted += 1; },
      resumeCalls: calls,
    });

    // v1.6：发给 leader 走邮箱通道（不再 resume），这里测的是“发给子代理”的路径
    const res = await tool.execute({ to: 'agent-1', message: 'hi' }, ctx);
    expect(res.ok).toBe(true);
    expect(calls.n).toBe(1);
    expect(persisted).toBe(1);
  });

  it('未提供守卫 → 完全放行（关闭态零变化）', async () => {
    const calls = { n: 0 };
    const tool = makeTool({ resumeCalls: calls });
    const res = await tool.execute({ to: 'agent-1', message: 'hi' }, ctx);
    expect(res.ok).toBe(true);
    expect(calls.n).toBe(1);
  });

  it('守卫在参数校验之后执行（非法参数不再调守卫）', async () => {
    let guardCalls = 0;
    const tool = makeTool({
      guardSend: () => { guardCalls += 1; return { allowed: true }; },
    });
    const res = await tool.execute({ to: '', message: 'hi' }, ctx);
    expect(res.ok).toBe(false);
    expect(guardCalls).toBe(0);
  });
});
