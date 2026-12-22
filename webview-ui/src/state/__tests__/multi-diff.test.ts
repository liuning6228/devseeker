/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { reducer, initialState, type AppState, type ToolCallPart } from '../reducer';

function findTool(state: AppState, toolCallId: string): ToolCallPart | undefined {
  for (const msg of state.messages) {
    for (const p of msg.parts) {
      if (p.kind === 'tool' && p.toolCallId === toolCallId) return p;
    }
  }
  return undefined;
}

describe('WP-06 · apply_patch 多文件 diff 累积', () => {
  it('同一 toolCallId 的多个 TOOL_DIFF 累积到 diffs，diff 保留最新一条', () => {
    let s = initialState;
    s = reducer(s, {
      type: 'TASK_EVENT',
      event: { type: 'turn_start', taskId: 't1', turn: 1 },
    });
    s = reducer(s, {
      type: 'TASK_EVENT',
      event: { type: 'tool_start', taskId: 't1', toolCallId: 'c1', name: 'apply_patch' },
    });
    for (const [relPath, added] of [['src/a.ts', 2], ['src/b.ts', 5]] as const) {
      s = reducer(s, {
        type: 'TOOL_DIFF',
        payload: {
          toolCallId: 'c1',
          toolName: 'apply_patch',
          relPath,
          added,
          removed: 1,
          unified: '@@ -1 +1 @@\n-a\n+b',
        },
      });
    }
    const tool = findTool(s, 'c1');
    expect(tool?.diffs?.map((d) => d.relPath)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(tool?.diff?.relPath).toBe('src/b.ts');
  });

  it('按 relPath 拒绝回执只标记对应文件的 diffRevertStates', () => {
    let s = initialState;
    s = reducer(s, {
      type: 'TASK_EVENT',
      event: { type: 'turn_start', taskId: 't1', turn: 1 },
    });
    s = reducer(s, {
      type: 'TASK_EVENT',
      event: { type: 'tool_start', taskId: 't1', toolCallId: 'c1', name: 'apply_patch' },
    });
    for (const relPath of ['src/a.ts', 'src/b.ts']) {
      s = reducer(s, {
        type: 'TOOL_DIFF',
        payload: {
          toolCallId: 'c1',
          toolName: 'apply_patch',
          relPath,
          added: 1,
          removed: 1,
          unified: '@@ -1 +1 @@\n-a\n+b',
        },
      });
    }
    s = reducer(s, {
      type: 'REJECT_RESULT',
      relPath: 'src/a.ts',
      ok: true,
    });
    const tool = findTool(s, 'c1');
    expect(tool?.diffRevertStates?.['src/a.ts']?.ok).toBe(true);
    expect(tool?.diffRevertStates?.['src/b.ts']).toBeUndefined();
  });
});
