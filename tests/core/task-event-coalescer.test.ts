/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M3-J · TaskEvent 合并 / 节流器单测
 *
 * 覆盖：文本合并、工具输出合并、顺序保持（非缓冲事件先 flush）、
 * usage 累加、context_stats 取最新、dispose 立即 flush。
 */

import { describe, it, expect } from 'vitest';
import { coalesceTaskEvents } from '../../src/webview/task-event-coalescer.js';
import type { TaskEvent } from '../../src/shared/protocol.js';

/**
 * 用可控调度器替换真实定时器：`schedule` 只登记回调，`fireAll()` 手动触发。
 */
function makeHarness(): {
  emitted: TaskEvent[];
  handler: ReturnType<typeof coalesceTaskEvents>;
  fireAll: () => void;
} {
  const emitted: TaskEvent[] = [];
  const timers = new Map<number, () => void>();
  let seq = 0;

  const handler = coalesceTaskEvents(
    (ev) => { emitted.push(ev); },
    {
      textWindowMs: 16,
      statsWindowMs: 200,
      schedule: (fn) => {
        const id = ++seq;
        timers.set(id, fn);
        return id;
      },
      cancel: (handle) => { timers.delete(handle as number); },
    },
  );

  return {
    emitted,
    handler,
    fireAll: () => {
      const fns = [...timers.values()];
      timers.clear();
      for (const fn of fns) fn();
    },
  };
}

describe('coalesceTaskEvents · 文本合并', () => {
  it('多个 text_delta 合并成一条（不丢字）', () => {
    const { emitted, handler, fireAll } = makeHarness();
    handler({ type: 'text_delta', taskId: 't1', text: 'he' });
    handler({ type: 'text_delta', taskId: 't1', text: 'llo' });
    handler({ type: 'text_delta', taskId: 't1', text: ' world' });

    expect(emitted).toHaveLength(0);
    fireAll();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ type: 'text_delta', text: 'hello world' });
  });

  it('reasoning_delta 与 text_delta 各自独立合并', () => {
    const { emitted, handler, fireAll } = makeHarness();
    handler({ type: 'reasoning_delta', taskId: 't1', text: 'think' });
    handler({ type: 'text_delta', taskId: 't1', text: 'answer' });
    fireAll();
    expect(emitted.map((e) => e.type)).toEqual(['reasoning_delta', 'text_delta']);
  });

  it('tool_exec_output 按 toolCallId 合并增量', () => {
    const { emitted, handler, fireAll } = makeHarness();
    handler({ type: 'tool_exec_output', taskId: 't1', toolCallId: 'a', contentPreview: 'x', isDelta: true });
    handler({ type: 'tool_exec_output', taskId: 't1', toolCallId: 'a', contentPreview: 'y', isDelta: true });
    handler({ type: 'tool_exec_output', taskId: 't1', toolCallId: 'b', contentPreview: 'z', isDelta: true });
    fireAll();

    const a = emitted.filter((e) => e.type === 'tool_exec_output' && e.toolCallId === 'a');
    const b = emitted.filter((e) => e.type === 'tool_exec_output' && e.toolCallId === 'b');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ contentPreview: 'xy' });
    expect(b).toHaveLength(1);
  });

  it('全量快照覆盖增量（不重复拼接）', () => {
    const { emitted, handler, fireAll } = makeHarness();
    handler({ type: 'tool_exec_output', taskId: 't1', toolCallId: 'a', contentPreview: '$ ls\n', isDelta: false });
    handler({ type: 'tool_exec_output', taskId: 't1', toolCallId: 'a', contentPreview: '$ ls\nok', isDelta: false });
    fireAll();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ contentPreview: '$ ls\nok' });
  });

  it('tool_args_delta 按 toolCallId 合并增量（大文件写入不逐 chunk 刷 UI）', () => {
    const { emitted, handler, fireAll } = makeHarness();
    for (let i = 0; i < 500; i++) {
      handler({ type: 'tool_args_delta', taskId: 't1', toolCallId: 'c1', partial: 'x' });
    }
    handler({ type: 'tool_args_delta', taskId: 't1', toolCallId: 'c2', partial: 'y' });
    expect(emitted).toHaveLength(0);

    fireAll();
    expect(emitted).toHaveLength(2);
    expect(emitted[0]).toMatchObject({ type: 'tool_args_delta', toolCallId: 'c1' });
    expect((emitted[0] as { partial: string }).partial).toHaveLength(500);
    expect(emitted[1]).toMatchObject({ type: 'tool_args_delta', toolCallId: 'c2', partial: 'y' });
  });
});

describe('coalesceTaskEvents · 顺序与统计', () => {
  it('非缓冲事件先 flush 缓冲再直投（顺序与输入一致）', () => {
    const { emitted, handler, fireAll } = makeHarness();
    handler({ type: 'text_delta', taskId: 't1', text: 'a' });
    handler({ type: 'tool_exec_start', taskId: 't1', toolCallId: 'c1', name: 'read_file', args: {}, startTime: 1 });
    handler({ type: 'text_delta', taskId: 't1', text: 'b' });
    fireAll();

    expect(emitted.map((e) => e.type)).toEqual(['text_delta', 'tool_exec_start', 'text_delta']);
    expect((emitted[0] as { text: string }).text).toBe('a');
    expect((emitted[2] as { text: string }).text).toBe('b');
  });

  it('task_end 会先把缓冲吐完', () => {
    const { emitted, handler } = makeHarness();
    handler({ type: 'text_delta', taskId: 't1', text: 'done' });
    handler({ type: 'task_end', taskId: 't1', reason: 'completed' });
    expect(emitted.map((e) => e.type)).toEqual(['text_delta', 'task_end']);
  });

  it('usage 在窗口内累加（不漏计费）', () => {
    const { emitted, handler, fireAll } = makeHarness();
    handler({ type: 'usage', taskId: 't1', promptTokens: 10, completionTokens: 2, cachedTokens: 4 });
    handler({ type: 'usage', taskId: 't1', promptTokens: 5, completionTokens: 3 });
    fireAll();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: 'usage',
      promptTokens: 15,
      completionTokens: 5,
      cachedTokens: 4,
    });
  });

  it('context_stats 取窗口内最新一条', () => {
    const { emitted, handler, fireAll } = makeHarness();
    const base = {
      type: 'context_stats' as const,
      taskId: 't1',
      originalTokens: 100,
      compressedTokens: 100,
      savingsPercent: 0,
    };
    handler({ ...base, level: 'none' });
    handler({ ...base, level: 'light', compressedTokens: 60, savingsPercent: 40 });
    fireAll();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ level: 'light', compressedTokens: 60 });
  });

  it('subagent_usage 在窗口内按子代理累加合并', () => {
    const { emitted, handler, fireAll } = makeHarness();
    const base = {
      type: 'subagent_event' as const,
      taskId: 't1',
      parentToolCallId: 'p1',
      agentType: 'Research',
    };
    handler({ ...base, progress: { type: 'subagent_usage', promptTokens: 10, completionTokens: 2 } });
    handler({ ...base, progress: { type: 'subagent_usage', promptTokens: 5, completionTokens: 3, cachedTokens: 4 } });
    handler({ ...base, parentToolCallId: 'p2', progress: { type: 'subagent_usage', promptTokens: 1, completionTokens: 1 } });
    expect(emitted).toHaveLength(0);
    fireAll();
    expect(emitted).toHaveLength(2);
    expect(emitted[0]).toMatchObject({
      type: 'subagent_event',
      parentToolCallId: 'p1',
      progress: { type: 'subagent_usage', promptTokens: 15, completionTokens: 5, cachedTokens: 4 },
    });
    expect(emitted[1]).toMatchObject({
      type: 'subagent_event',
      parentToolCallId: 'p2',
      progress: { type: 'subagent_usage', promptTokens: 1, completionTokens: 1 },
    });
  });

  it('dispose 立即 flush 且之后直投', () => {
    const { emitted, handler } = makeHarness();
    handler({ type: 'text_delta', taskId: 't1', text: 'tail' });
    handler.dispose();
    handler({ type: 'text_delta', taskId: 't1', text: 'after' });

    expect(emitted.map((e) => e.type)).toEqual(['text_delta', 'text_delta']);
    expect((emitted[1] as { text: string }).text).toBe('after');
  });
});
