/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * v2.7.4 · 子代理执行过程归档（成员详情页数据源）
 */

import { describe, expect, it } from 'vitest';
import {
  SUBAGENT_RUN_KEEP,
  SUBAGENT_RUN_MAX_TEXT,
  applySubagentRun,
  describeSubagentRun,
  subagentRunKey,
  upsertSubagentRun,
  type SubagentRunState,
} from '../subagent-runs.js';

const input = (event: Parameters<typeof applySubagentRun>[1]['event'], agentId = 'agent-1') => ({
  agentId,
  agentType: 'teamx-expert1',
  event,
});

describe('subagent-runs · applySubagentRun', () => {
  it('start / turn / tool / text / end 串起来', () => {
    let run: SubagentRunState | undefined;
    run = applySubagentRun(run, input({ type: 'subagent_start', agentType: 'teamx-expert1', description: '追平上游', startTime: 1000, maxTurns: 30 }));
    expect(run.maxTurns).toBe(30);
    expect(run.description).toBe('追平上游');

    run = applySubagentRun(run, input({ type: 'subagent_turn', turn: 1 }));
    run = applySubagentRun(run, input({ type: 'subagent_tool_start', name: 'bash', toolId: 't1' }));
    expect(run.toolCalls).toBe(1);
    run = applySubagentRun(run, input({ type: 'subagent_tool_end', name: 'bash', toolId: 't1', ok: true, durationMs: 42 }));
    const toolStep = run.steps.find((s) => s.kind === 'tool');
    expect(toolStep).toMatchObject({ name: 'bash', ok: true, durationMs: 42 });

    run = applySubagentRun(run, input({ type: 'subagent_text', text: '读上游 ' }));
    run = applySubagentRun(run, input({ type: 'subagent_text', text: '3 个文件' }));
    expect(run.steps[run.steps.length - 1]).toEqual({ kind: 'text', text: '读上游 3 个文件' });

    run = applySubagentRun(run, input({ type: 'subagent_end', ok: true, summary: '完成 2 个文件', toolCalls: 1, durationMs: 5000 }));
    expect(run.ended).toMatchObject({ ok: true, summary: '完成 2 个文件', durationMs: 5000 });
    expect(describeSubagentRun(run)).toContain('已完成');
    expect(describeSubagentRun(run)).toContain('第 1/30 轮');
  });

  it('同一条 tool_end 重复到达只更新同一步', () => {
    let run = applySubagentRun(undefined, input({ type: 'subagent_tool_start', name: 'read_file', toolId: 'x' }));
    run = applySubagentRun(run, input({ type: 'subagent_tool_end', name: 'read_file', toolId: 'x', ok: false }));
    run = applySubagentRun(run, input({ type: 'subagent_tool_end', name: 'read_file', toolId: 'x', ok: true }));
    expect(run.steps.filter((s) => s.kind === 'tool')).toHaveLength(1);
    expect(run.steps[0]).toMatchObject({ ok: true });
  });

  it('subagent_restart 撤掉已累积的正文尾巴', () => {
    let run = applySubagentRun(undefined, input({ type: 'subagent_text', text: '作废的正文' }));
    run = applySubagentRun(run, input({ type: 'subagent_restart', attempt: 1 }));
    expect(run.steps).toHaveLength(0);
  });

  it('正文片段按上限保留尾部', () => {
    let run = applySubagentRun(undefined, input({ type: 'subagent_text', text: 'a'.repeat(SUBAGENT_RUN_MAX_TEXT) }));
    run = applySubagentRun(run, input({ type: 'subagent_text', text: 'TAIL' }));
    const step = run.steps[0];
    expect(step.kind).toBe('text');
    expect((step as { text: string }).text.endsWith('TAIL')).toBe(true);
    expect((step as { text: string }).text.length).toBeLessThanOrEqual(SUBAGENT_RUN_MAX_TEXT);
  });

  it('未结束状态显示「运行中」', () => {
    const run = applySubagentRun(undefined, input({ type: 'subagent_turn', turn: 2 }));
    expect(describeSubagentRun(run)).toContain('运行中');
  });

  it('上一轮已结束后再次 start → 重置本轮过程（常驻成员连续接任务）', () => {
    let run = applySubagentRun(undefined, input({ type: 'subagent_start', agentType: 'teamx-expert1', description: '第一件事', startTime: 1000 }));
    run = applySubagentRun(run, input({ type: 'subagent_turn', turn: 3 }));
    run = applySubagentRun(run, input({ type: 'subagent_tool_start', name: 'bash', toolId: 't1' }));
    run = applySubagentRun(run, input({ type: 'subagent_end', ok: true, summary: 'done', toolCalls: 1 }));
    expect(run.turns).toBe(3);
    expect(run.toolCalls).toBe(1);

    run = applySubagentRun(run, input({ type: 'subagent_start', agentType: 'teamx-expert1', description: '第二件事', startTime: 2000 }));
    expect(run.description).toBe('第二件事');
    expect(run.turns).toBe(0);
    expect(run.toolCalls).toBe(0);
    expect(run.steps).toHaveLength(0);
    expect(run.ended).toBeUndefined();
  });
});

describe('subagent-runs · upsertSubagentRun', () => {
  it('按 agentId 分桶（同类型不同运行互不覆盖）', () => {
    const map = new Map<string, SubagentRunState>();
    upsertSubagentRun(map, input({ type: 'subagent_turn', turn: 1 }, 'agent-a'));
    upsertSubagentRun(map, input({ type: 'subagent_turn', turn: 5 }, 'agent-b'));
    expect(map.get('agent-a')?.turns).toBe(1);
    expect(map.get('agent-b')?.turns).toBe(5);
  });

  it('没有 agentId 时回落 agentType', () => {
    expect(subagentRunKey({ agentType: 'teamx-expert1' })).toBe('teamx-expert1');
    expect(subagentRunKey({ agentId: ' agent-1 ', agentType: 'x' })).toBe('agent-1');
  });

  it('超过上限按 LRU 淘汰最旧的', () => {
    const map = new Map<string, SubagentRunState>();
    for (let i = 0; i < SUBAGENT_RUN_KEEP + 2; i++) {
      upsertSubagentRun(map, input({ type: 'subagent_turn', turn: i + 1 }, `agent-${i}`));
    }
    expect(map.size).toBe(SUBAGENT_RUN_KEEP);
    expect(map.has('agent-0')).toBe(false);
    expect(map.has(`agent-${SUBAGENT_RUN_KEEP + 1}`)).toBe(true);
  });
});
