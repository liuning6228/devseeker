/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  clampPercent,
  formatProgress,
  PROGRESS_MIN_DELTA,
  PROGRESS_MIN_INTERVAL_MS,
  PROGRESS_SUMMARY_MAX,
  shouldPublish,
  trimSummary,
  type ProgressReport,
} from '../../src/core/collab/progress.js';

function report(over: Partial<ProgressReport> = {}): ProgressReport {
  return {
    sessionId: 's1',
    teamId: 'alpha',
    percent: 50,
    summary: '正在联调',
    updatedAt: 1_000_000,
    ...over,
  };
}

describe('clampPercent', () => {
  it('夹到 0–100 并取整', () => {
    expect(clampPercent(-10)).toBe(0);
    expect(clampPercent(150)).toBe(100);
    expect(clampPercent(45.6)).toBe(46);
    expect(clampPercent(50)).toBe(50);
  });

  it('非法输入回落 0', () => {
    expect(clampPercent('abc')).toBe(0);
    expect(clampPercent(null)).toBe(0);
    expect(clampPercent(Infinity)).toBe(0);
  });
});

describe('trimSummary', () => {
  it('压掉换行并保留短句', () => {
    expect(trimSummary('支付\n通道  已完成')).toBe('支付 通道 已完成');
  });

  it('超长截断加省略号', () => {
    const out = trimSummary('x'.repeat(100));
    expect(out.length).toBe(PROGRESS_SUMMARY_MAX + 1); // + 省略号
    expect(out.endsWith('…')).toBe(true);
  });

  it('空输入返回空串', () => {
    expect(trimSummary('')).toBe('');
  });
});

describe('shouldPublish（FR-7.3 只在关键节点更新）', () => {
  it('首次一定推', () => {
    expect(shouldPublish(undefined, report())).toBe(true);
  });

  it('阶段变化无视节流', () => {
    const prev = report({ percent: 50 });
    const next = report({ percent: 50, updatedAt: prev.updatedAt + 1, reason: 'phase_change' });
    expect(shouldPublish(prev, next)).toBe(true);
  });

  it('计划变化无视节流', () => {
    const prev = report();
    const next = report({ updatedAt: prev.updatedAt + 1, reason: 'plan_change' });
    expect(shouldPublish(prev, next)).toBe(true);
  });

  it('阻塞无视节流', () => {
    const prev = report();
    const next = report({ updatedAt: prev.updatedAt + 1, reason: 'agent_blocked' });
    expect(shouldPublish(prev, next)).toBe(true);
  });

  it('摘要变化就推', () => {
    const prev = report({ summary: 'A' });
    const next = report({ summary: 'B', updatedAt: prev.updatedAt + 1 });
    expect(shouldPublish(prev, next)).toBe(true);
  });

  it('百分比变化 ≥ 5 就推', () => {
    const prev = report({ percent: 50 });
    const next = report({ percent: 50 + PROGRESS_MIN_DELTA, updatedAt: prev.updatedAt + 1 });
    expect(shouldPublish(prev, next)).toBe(true);
  });

  it('小幅变化 + 时间不足 → 不推', () => {
    const prev = report({ percent: 50 });
    const next = report({ percent: 52, updatedAt: prev.updatedAt + 5_000 });
    expect(shouldPublish(prev, next)).toBe(false);
  });

  it('小幅变化但间隔够 30s → 推', () => {
    const prev = report({ percent: 50 });
    const next = report({ percent: 52, updatedAt: prev.updatedAt + PROGRESS_MIN_INTERVAL_MS });
    expect(shouldPublish(prev, next)).toBe(true);
  });

  it('完全没变 → 不推', () => {
    const prev = report();
    expect(shouldPublish(prev, report({ updatedAt: prev.updatedAt + 60_000 }))).toBe(false);
  });

  it('允许回退：下降 ≥ 5 也推（不强制单调）', () => {
    const prev = report({ percent: 80 });
    const next = report({ percent: 70, updatedAt: prev.updatedAt + 1 });
    expect(shouldPublish(prev, next)).toBe(true);
  });
});

describe('formatProgress', () => {
  it('百分比 + 摘要一行', () => {
    expect(formatProgress(report({ percent: 45, summary: '支付通道已完成' })))
      .toBe('45% · 支付通道已完成');
  });

  it('越界百分比被夹取', () => {
    expect(formatProgress(report({ percent: 150, summary: 'x' }))).toContain('100%');
  });
});
