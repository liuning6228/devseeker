/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-1 白盒回归 · Panel/UI 侧的 steering 行为
 *
 * 两块：
 *   ① `shouldQueueAsSteering()` —— "运行中收到的文本输入 = 追加指令"这条分流判据。
 *      修复前没有这个判据：`startTask()` 见 `this.taskLoop` 非空就无条件 abort 重开，
 *      用户补一句话等于把已完成的工作全部作废。
 *   ② webview reducer —— `steering_queued` / `steering_applied` 必须在聊天流里留下可见标记，
 *      否则用户不知道自己的话到底有没有被收到、在第几轮生效。
 */

import { describe, it, expect } from 'vitest';
import { shouldQueueAsSteering } from '../../src/webview/panel.js';
import {
  reducer,
  initialState,
  type AppState,
} from '../../webview-ui/src/state/reducer.js';
import type { TaskEvent } from '../../src/shared/protocol.js';

function lastAssistantText(state: AppState): string {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const msg = state.messages[i]!;
    if (msg.role !== 'assistant') continue;
    return msg.parts
      .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
      .map((p) => p.text)
      .join('');
  }
  return '';
}

function feed(state: AppState, event: TaskEvent): AppState {
  return reducer(state, { type: 'TASK_EVENT', event });
}

describe('M7-1 · shouldQueueAsSteering 分流判据', () => {
  it('任务运行中 + 纯文本 → 入队（不中止）', () => {
    expect(shouldQueueAsSteering({ running: true, text: '改用 UTC 时区' })).toBe(true);
  });

  it('任务空闲 → 走新任务路径（不能把上一次的 loop 当还在跑）', () => {
    expect(shouldQueueAsSteering({ running: false, text: '再来一版' })).toBe(false);
  });

  it('带图片附件 → 退回"中止 + 重开"旧语义（队列只收文本）', () => {
    expect(
      shouldQueueAsSteering({ running: true, text: '看这张图', images: ['data:image/png;base64,x'] }),
    ).toBe(false);
    // 空数组不算带图
    expect(shouldQueueAsSteering({ running: true, text: '看这张图', images: [] })).toBe(true);
  });

  it('空 / 纯空白文本不入队', () => {
    expect(shouldQueueAsSteering({ running: true, text: '' })).toBe(false);
    expect(shouldQueueAsSteering({ running: true, text: '  \n\t ' })).toBe(false);
  });
});

describe('M7-1 · reducer 渲染 steering 状态标记', () => {
  function runningState(): AppState {
    let s = reducer(initialState, { type: 'USER_SEND', text: '初始任务' });
    s = feed(s, { type: 'task_start', taskId: 't1', userInput: '初始任务' });
    s = feed(s, { type: 'turn_start', taskId: 't1', turn: 1 });
    s = feed(s, { type: 'text_delta', taskId: 't1', text: '正在读代码' });
    return s;
  }

  it('steering_queued → 聊天流出现"已入队（第 N 条）"', () => {
    const s = feed(runningState(), {
      type: 'steering_queued',
      taskId: 't1',
      text: '记得加错误处理',
      queued: 2,
    });
    expect(lastAssistantText(s)).toContain('正在读代码');
    expect(lastAssistantText(s)).toContain('追加指令已入队（第 2 条）');
  });

  it('steering_applied → 聊天流出现"已注入上下文（N 条）"', () => {
    let s = runningState();
    s = feed(s, { type: 'turn_start', taskId: 't1', turn: 2 });
    s = feed(s, { type: 'steering_applied', taskId: 't1', count: 3, text: '三条指令' });
    expect(lastAssistantText(s)).toContain('追加指令已注入上下文（3 条）');
  });

  it('入队事件不改变任务状态、不新建用户消息（用户那句话本地已经上屏）', () => {
    const before = runningState();
    const after = feed(before, {
      type: 'steering_queued',
      taskId: 't1',
      text: '补充约束',
      queued: 1,
    });
    expect(after.taskStatus).toBe(before.taskStatus);
    expect(after.messages.filter((m) => m.role === 'user')).toHaveLength(
      before.messages.filter((m) => m.role === 'user').length,
    );
  });
});
