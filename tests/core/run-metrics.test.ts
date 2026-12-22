/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-O1 白盒 · 运行指标埋点（repeatBlocked / codeHintsHit）。
 *
 * 缺陷复现（修复前必失败）：
 * 指标里只有"轮次/工具失败/token"，无法回答两个最关键的效率问题——
 *   1. 模型是不是在原地打转？（同参重试被机械防护拦了几次）
 *   2. 自动检索提示（codeHints）到底有没有送达？（送了 0 次说明预取链路是死的）
 * 没有这两个数字，U 系列优化就只能靠感觉验收。
 *
 * 守的行为：
 * - 累加器记录并快照出两个新计数（默认 0，非法入参不得为负）；
 * - 落盘的 jsonl 单行含这两个字段；
 * - 聚合对旧记录（没有这两个字段）向后兼容，按 0 计。
 */

import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentRunMetricsAccumulator,
  METRICS_RELATIVE_PATH,
  appendRunMetrics,
  summarizeRunMetrics,
  type AgentRunMetrics,
} from '../../src/core/metrics/agent-run-metrics.js';

function mkRecord(patch: Partial<AgentRunMetrics> = {}): AgentRunMetrics {
  return {
    ts: '2026-01-01T00:00:00.000Z',
    taskId: 't',
    ok: true,
    turns: 1,
    toolCalls: 1,
    toolFailures: 0,
    toolTimeouts: 0,
    toolArgsInvalid: 0,
    promptTokens: 100,
    completionTokens: 10,
    cachedTokens: 0,
    historyPeak: 2,
    durationMs: 10,
    ...patch,
  };
}

describe('AgentRunMetricsAccumulator（M5-O1）', () => {
  it('未记录时快照里两个新计数为 0（不是 undefined，jsonl 里要有稳定字段）', () => {
    const snap = new AgentRunMetricsAccumulator().snapshot('task-1', true);
    expect(snap.repeatBlocked).toBe(0);
    expect(snap.codeHintsHit).toBe(0);
  });

  it('支持累计与批量补记（Panel 启动窗口期一次性补记用）', () => {
    const acc = new AgentRunMetricsAccumulator();
    acc.recordRepeatBlocked();
    acc.recordRepeatBlocked();
    acc.recordCodeHintsHit();
    acc.recordCodeHintsHit(3);
    const snap = acc.snapshot('task-2', false, 'TASK_LOOP_ABORTED');
    expect(snap.repeatBlocked).toBe(2);
    expect(snap.codeHintsHit).toBe(4);
    expect(snap.errorCode).toBe('TASK_LOOP_ABORTED');
  });

  it('非法计数（0 / 负数）不污染统计', () => {
    const acc = new AgentRunMetricsAccumulator();
    acc.recordRepeatBlocked(0);
    acc.recordRepeatBlocked(-5);
    acc.recordCodeHintsHit(-1);
    const snap = acc.snapshot('task-3', true);
    expect(snap.repeatBlocked).toBe(0);
    expect(snap.codeHintsHit).toBe(0);
  });
});

describe('appendRunMetrics（M5-O1）', () => {
  it('落盘单行 JSON 含 repeatBlocked / codeHintsHit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ds-metrics-'));
    try {
      const acc = new AgentRunMetricsAccumulator();
      acc.recordRepeatBlocked();
      acc.recordCodeHintsHit(2);
      await appendRunMetrics(root, acc.snapshot('task-4', true));

      const raw = await readFile(join(root, METRICS_RELATIVE_PATH), 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]!) as AgentRunMetrics;
      expect(parsed.repeatBlocked).toBe(1);
      expect(parsed.codeHintsHit).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('summarizeRunMetrics（M5-O1）', () => {
  it('累加两个新计数', () => {
    const s = summarizeRunMetrics([
      mkRecord({ repeatBlocked: 2, codeHintsHit: 1 }),
      mkRecord({ repeatBlocked: 1, codeHintsHit: 4 }),
    ]);
    expect(s.totalRepeatBlocked).toBe(3);
    expect(s.totalCodeHintsHit).toBe(5);
  });

  it('旧记录（无新字段）按 0 计，其余聚合不受影响', () => {
    const s = summarizeRunMetrics([mkRecord({ turns: 4 }), mkRecord({ repeatBlocked: 2 })]);
    expect(s.totalRepeatBlocked).toBe(2);
    expect(s.totalCodeHintsHit).toBe(0);
    expect(s.avgTurns).toBe(2.5); // (4 + 1) / 2，旧字段聚合照旧
    expect(s.runs).toBe(2);
  });

  it('空记录时两个新计数为 0', () => {
    const s = summarizeRunMetrics([]);
    expect(s.totalRepeatBlocked).toBe(0);
    expect(s.totalCodeHintsHit).toBe(0);
  });
});

/**
 * M7-0 / M7-1 · 缓存纪律漏风计数与运行中追加指令计数
 *
 * 这两个字段是 M7 的"是否真的生效"探针：`totalEditContextFallback` 正常应为 0
 * （非 0 = 有轮次没产生 tool 结果，缓存纪律在静默退化）；
 * `totalSteeringApplied` 长期为 0 则说明打断式交互并没被 steering 队列替代掉。
 */
describe('AgentRunMetricsAccumulator（M7-0 / M7-1）', () => {
  it('未记录时快照里两个新计数为 0（jsonl 字段稳定）', () => {
    const snap = new AgentRunMetricsAccumulator().snapshot('task-m7-0', true);
    expect(snap.editContextFallback).toBe(0);
    expect(snap.steeringApplied).toBe(0);
  });

  it('steering 按条数累加（不是按批次）；非法值不污染', () => {
    const acc = new AgentRunMetricsAccumulator();
    acc.recordSteering(3);
    acc.recordSteering(2);
    acc.recordSteering(0);
    acc.recordSteering(-4);
    acc.recordEditContextFallback();
    const snap = acc.snapshot('task-m7-1', true);
    expect(snap.steeringApplied).toBe(5);
    expect(snap.editContextFallback).toBe(1);
  });

  it('summarize 累加两个新计数，旧记录（无字段）按 0 计', () => {
    const s = summarizeRunMetrics([
      mkRecord({ editContextFallback: 1, steeringApplied: 3 }),
      mkRecord({ steeringApplied: 2 }),
      mkRecord({}),
    ]);
    expect(s.totalEditContextFallback).toBe(1);
    expect(s.totalSteeringApplied).toBe(5);
  });

  it('空记录时两个新计数为 0', () => {
    const s = summarizeRunMetrics([]);
    expect(s.totalEditContextFallback).toBe(0);
    expect(s.totalSteeringApplied).toBe(0);
  });
});

describe('Phase 2 · 指标口径扩展', () => {
  it('activeDurationMs / wallClockMs / summaryFailures / terminalFallbacks / waitAgentTimeouts 落盘与聚合', () => {
    const acc = new AgentRunMetricsAccumulator();
    acc.beginRun();
    acc.recordSummaryFailure(2);
    acc.recordTerminalFallback(3);
    acc.recordWaitAgentTimeout(1);
    const snap = acc.snapshot('task-p2', true);
    expect(snap.summaryFailures).toBe(2);
    expect(snap.terminalFallbacks).toBe(3);
    expect(snap.waitAgentTimeouts).toBe(1);
    expect(snap.activeDurationMs).toBeGreaterThanOrEqual(0);
    expect(snap.wallClockMs).toBeGreaterThanOrEqual(snap.activeDurationMs ?? 0);
    expect(snap.durationMs).toBe(snap.activeDurationMs);

    const s = summarizeRunMetrics([
      snap,
      mkRecord({ summaryFailures: 1, terminalFallbacks: 2, waitAgentTimeouts: 4 }),
      mkRecord({}),
    ]);
    expect(s.totalSummaryFailures).toBe(3);
    expect(s.totalTerminalFallbacks).toBe(5);
    expect(s.totalWaitAgentTimeouts).toBe(5);
  });

  it('旧记录缺少 Phase 2 字段时按 0 聚合', () => {
    const s = summarizeRunMetrics([mkRecord({})]);
    expect(s.totalSummaryFailures).toBe(0);
    expect(s.totalTerminalFallbacks).toBe(0);
    expect(s.totalWaitAgentTimeouts).toBe(0);
  });
});
