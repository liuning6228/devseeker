/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * MessageHistory.restore · 中断恢复的前置条件（v2.6）
 *
 * 崩溃时最后落库的快照可能停在 tool 执行中途：assistant 带 toolCalls 但
 * 缺对应 tool 结果。这种历史若原样发给 Provider 会被判 400（tool_call 无配对），
 * 用户看到的现象就是“会话打不开、继续就报错”。本文件锁住恢复时的自动修复行为。
 */

import { describe, expect, it } from 'vitest';
import { MessageHistory } from '../../src/core/task/history.js';
import type { Message } from '../../src/providers/types.js';

const toolCall = (id: string) => ({ id, name: 'read_file', argsRaw: '{}' });

describe('MessageHistory.restore · 未配对 tool_call（v2.6 中断恢复）', () => {
  it('尾部 assistant 缺 tool 结果 → 剥离 toolCalls，保留文本', () => {
    const messages: Message[] = [
      { role: 'user', content: '改 bug' },
      { role: 'assistant', content: '我先读文件', toolCalls: [toolCall('c1')] },
    ];
    const h = new MessageHistory('SYS');
    h.restore(messages);
    const snap = h.snapshot();
    const assistant = snap.filter((m) => m.role === 'assistant');
    expect(assistant).toHaveLength(1);
    expect(assistant[0]!.content).toBe('我先读文件');
    expect(assistant[0]!.toolCalls).toBeUndefined();
  });

  it('完整配对 → toolCalls 原样保留', () => {
    const messages: Message[] = [
      { role: 'user', content: '改 bug' },
      { role: 'assistant', content: '', toolCalls: [toolCall('c1')] },
      { role: 'tool', content: '文件内容', toolCallId: 'c1' },
      { role: 'assistant', content: '改好了' },
    ];
    const h = new MessageHistory('SYS');
    h.restore(messages);
    const snap = h.snapshot();
    expect(snap.filter((m) => m.role === 'assistant')[0]!.toolCalls).toHaveLength(1);
    expect(snap.filter((m) => m.role === 'tool')).toHaveLength(1);
  });

  it('部分配对（2 个调用只有 1 个结果）→ 剥离 toolCalls 并丢弃孤儿 tool 消息', () => {
    const messages: Message[] = [
      { role: 'user', content: '并行读两个文件' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [toolCall('c1'), toolCall('c2')],
      },
      { role: 'tool', content: 'A', toolCallId: 'c1' },
    ];
    const h = new MessageHistory('SYS');
    h.restore(messages);
    const snap = h.snapshot();
    expect(snap.filter((m) => m.role === 'assistant')[0]!.toolCalls).toBeUndefined();
    // 孤儿 tool 消息必须一并丢掉：Provider 会因“tool 无对应 tool_calls”返回 400
    expect(snap.filter((m) => m.role === 'tool')).toHaveLength(0);
  });

  it('无声明者的 tool 消息一律丢弃（历史被裁剪后的残留）', () => {
    const h = new MessageHistory('SYS');
    h.restore([
      { role: 'user', content: 'hi' },
      { role: 'tool', content: '孤立结果', toolCallId: 'ghost' },
    ]);
    expect(h.snapshot().filter((m) => m.role === 'tool')).toHaveLength(0);
  });

  it('恢复不会丢 system 锚点，也不会重复插入', () => {
    const h = new MessageHistory('SYS');
    h.restore([{ role: 'user', content: 'hi' }]);
    const snap = h.snapshot();
    expect(snap[0]?.role).toBe('system');
    expect(snap.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(snap[1]?.content).toBe('hi');
  });

  it('恢复的消息自带 system → 以新 system 为准', () => {
    const h = new MessageHistory('OLD');
    h.restore([
      { role: 'system', content: 'NEW' },
      { role: 'user', content: 'hi' },
    ]);
    const systems = h.snapshot().filter((m) => m.role === 'system');
    expect(systems).toHaveLength(1);
    expect(systems[0]!.content).toBe('NEW');
  });
});
