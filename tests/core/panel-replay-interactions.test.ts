/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · webview 重载时重放交互请求必须晚于 history
 *
 * 修复前 ready 顺序是 replayPendingInteractions → tryRestoreLatestSession(history: [])，
 * webview 收到 history 会清空 pendingApprovals / askQuestion，刚重放的卡片被立刻清掉，
 * 宿主侧 approvalPending / askPending 的 Promise 永远挂着（无超时、无再次重放）。
 * 修复后：先 history 再重放，交互请求保留在 UI 中可作答。
 */

import { describe, it, expect } from 'vitest';
import { DualMindChatPanel } from '../../src/webview/panel.js';
import {
  reducer,
  initialState,
  type AppState,
} from '../../webview-ui/src/state/reducer.js';
import type { TaskEvent } from '../../src/shared/protocol.js';

function feed(state: AppState, event: TaskEvent): AppState {
  return reducer(state, { type: 'TASK_EVENT', event });
}

describe('回归 · webview ready 先 history 后重放交互请求', () => {
  it('重放顺序为 history → approval_request → ask_question；reducer 保留 pendingApprovals', () => {
    const posted: any[] = [];
    const approvalPayload = {
      requestId: 'approval_1',
      toolCallId: 'tc_1',
      toolName: 'bash',
    };
    const askPayload = {
      requestId: 'ask_1',
      questions: [],
    };
    const fake: any = {
      approvalPending: new Map([
        ['approval_1', { payload: approvalPayload, toolName: 'bash' }],
      ]),
      askPending: new Map([
        ['ask_1', { payload: askPayload }],
      ]),
      restoreGeneration: 0,
      post(m: any) { posted.push(m); },
      pushSessionList() {},
    };

    // 按 ready 分支的真实调用顺序
    (DualMindChatPanel.prototype as any).tryRestoreLatestSession.call(fake);
    (DualMindChatPanel.prototype as any).replayPendingInteractions.call(fake);

    expect(posted.map((m) => m.type)).toEqual([
      'history',
      'approval_request',
      'ask_question',
    ]);

    let state: AppState = reducer(initialState, { type: 'USER_SEND', text: 'hello' });
    state = feed(state, { type: 'task_start', taskId: 't1', userInput: 'hello' });
    for (const m of posted) {
      if (m.type === 'history') {
        state = reducer(state, { type: 'HISTORY_RESET', messages: [] });
      } else if (m.type === 'approval_request') {
        state = reducer(state, { type: 'APPROVAL_REQUEST', payload: m.payload });
      }
    }
    // 交互请求在 history 之后写入，不再被清空
    expect(Object.keys(state.pendingApprovals)).toEqual(['tc_1']);

    // 宿主侧等待状态与 UI 一致
    expect(fake.approvalPending.size).toBe(1);
    expect(fake.askPending.size).toBe(1);
  });
});
