/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 群聊投递（v2.3.8）
 *
 * `send_message` 的 `to` 现在可以是 `group--<gid>`。
 * 关键约束：群不是可 resume 的 agent，不能再走 findRunningAgent（否则必然报“未找到 agentId”），
 * 且必须仍然写进群线程（onMessageSent）。
 */

import { describe, expect, it, vi } from 'vitest';
import { SendMessageTool } from '../../src/core/tools/send_message.js';
import type { ToolContext } from '../../src/core/tools/types.js';

const ctx: ToolContext = {
  workspaceRoot: undefined,
  signal: new AbortController().signal,
  taskId: 't',
  toolCallId: 'c',
  agentId: 'leader',
};

describe('SendMessageTool · 群聊目标', () => {
  it('to=group--<id> → 不查 runner，写入群线程，返回 group_message_sent', async () => {
    const onMessageSent = vi.fn();
    const findRunningAgent = vi.fn().mockReturnValue(undefined);

    const tool = new SendMessageTool({
      findRunningAgent,
      guardSend: () => ({ allowed: true }),
      onMessageSent,
    });

    const res = await tool.execute({ to: 'group--g-1', message: '大家同步一下进度' }, ctx);

    expect(res.ok).toBe(true);
    expect(res.content).toContain('group_message_sent');
    expect(findRunningAgent).not.toHaveBeenCalled();
    expect(onMessageSent).toHaveBeenCalledWith({
      from: 'leader',
      to: 'group--g-1',
      message: '大家同步一下进度',
    });
  });

  it('群聊也被发送守卫约束（非 Leader 不得群发）', async () => {
    const tool = new SendMessageTool({
      findRunningAgent: () => undefined,
      guardSend: () => ({ allowed: false, reason: '只有主智能体能向群聊发言（FR-3.4）' }),
      onMessageSent: vi.fn(),
    });
    const res = await tool.execute(
      { to: 'group--g-1', message: 'hi' },
      { ...ctx, agentId: 'agent-1' },
    );
    expect(res.ok).toBe(false);
    expect(res.content).toContain('只有主智能体');
  });

  it('普通 agentId 仍走 resume 通道（群聊分支不影响原逻辑）', async () => {
    const resume = vi.fn().mockResolvedValue({ summary: 'done', toolCalls: 1 });
    const onMessageSent = vi.fn();
    const tool = new SendMessageTool({
      findRunningAgent: () => ({ resume, description: 'Agent-1' }),
      guardSend: () => ({ allowed: true }),
      onMessageSent,
    });
    const res = await tool.execute({ to: 'agent-1', message: '继续' }, ctx);
    expect(res.ok).toBe(true);
    expect(resume).toHaveBeenCalledWith('继续');
    expect(res.content).toContain('send_message');
  });
});

describe('SendMessageTool · 群不存在（v2.3.9）', () => {
  it('宿主返回 false → 工具报错，不谎报已写入', async () => {
    const tool = new SendMessageTool({
      findRunningAgent: () => undefined,
      guardSend: () => ({ allowed: true }),
      onMessageSent: () => false,
    });
    const res = await tool.execute({ to: 'group--missing', message: 'x' }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('不存在或已归档');
  });
});
