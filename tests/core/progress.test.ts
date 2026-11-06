/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clampPercent,
  clearAllProgressSnapshots,
  clearProgressSnapshot,
  formatProgress,
  parseProgressReport,
  PROGRESS_MIN_DELTA,
  PROGRESS_MIN_INTERVAL_MS,
  PROGRESS_SUMMARY_MAX,
  progressMetaKey,
  readProgressSnapshot,
  saveProgressSnapshot,
  serializeProgressReport,
  shouldPublish,
  trimSummary,
  type ProgressReport,
} from '../../src/core/collab/progress.js';
import {
  InMemoryDb,
  applyMigrations,
  openSqliteDatabase,
  type SqliteDatabaseLike,
} from '../../src/core/storage/sqlite-db.js';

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

describe('shouldPublish · 关键节点扩展（v2.1.7）', () => {
  const prev = {
    sessionId: 's', teamId: 't', percent: 50, summary: '同一句话', updatedAt: 1000,
  };

  it('started / finished 属于关键节点（无视节流）', () => {
    for (const reason of ['started', 'finished'] as const) {
      expect(shouldPublish(prev, { ...prev, updatedAt: 1001, reason }), reason).toBe(true);
    }
  });

  it('无 reason 且摘要/百分比未变 → 不推', () => {
    expect(shouldPublish(prev, { ...prev, updatedAt: 1001 })).toBe(false);
  });

  it('百分比变化 <5 且距上次 <30s → 不推', () => {
    expect(shouldPublish(prev, { ...prev, percent: 52, updatedAt: 1001 })).toBe(false);
  });

  it('百分比变化 ≥5 → 推', () => {
    expect(shouldPublish(prev, { ...prev, percent: 55, updatedAt: 1001 })).toBe(true);
  });

  it('允许回退（55 → 40 也推）', () => {
    expect(shouldPublish({ ...prev, percent: 55 }, { ...prev, percent: 40 })).toBe(true);
  });
});

describe('进度快照持久化（v2.1.8 · 复用 meta 表）', () => {
  const base = {
    sessionId: 's1', teamId: 'team-1', percent: 42, summary: '联调中', updatedAt: 1000,
    reason: 'manual' as const,
  };

  it('序列化 → 反序列化可还原', () => {
    expect(parseProgressReport(serializeProgressReport(base))).toEqual(base);
  });

  it('序列化会夹取值与截断摘要', () => {
    const raw = serializeProgressReport({ ...base, percent: 999, summary: 'x'.repeat(200) });
    const parsed = parseProgressReport(raw)!;
    expect(parsed.percent).toBe(100);
    expect(parsed.summary.length).toBeLessThanOrEqual(PROGRESS_SUMMARY_MAX + 1);
  });

  it('非法输入一律 undefined', () => {
    for (const raw of [undefined, null, '', '  ', 'not json', '[]', '{}',
      JSON.stringify({ sessionId: 's1', teamId: 't' }),
      JSON.stringify({ ...base, updatedAt: 'x' }),
      JSON.stringify({ ...base, summary: '   ' }),
    ]) {
      expect(parseProgressReport(raw as never), String(raw)).toBeUndefined();
    }
  });

  it('meta 键为 progress.<teamId>', () => {
    expect(progressMetaKey('team-9')).toBe('progress.team-9');
  });
});

describe('进度快照 · 真 SQLite 往返', () => {
  let db: SqliteDatabaseLike;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-progress-'));
    db = await openSqliteDatabase({ dbPath: join(tmpDir, 'p.sqlite') });
    if (db instanceof InMemoryDb) throw new Error('SQLite 不可用');
    applyMigrations(db);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const report = {
    sessionId: 's1', teamId: 'team-1', percent: 30, summary: '进行中', updatedAt: 1000,
  };

  it('写入后可读回', () => {
    saveProgressSnapshot(db, report);
    expect(readProgressSnapshot(db, 'team-1', 's1')).toEqual(report);
  });

  it('会话不匹配视为无效（防止跨会话贴进度）', () => {
    saveProgressSnapshot(db, report);
    expect(readProgressSnapshot(db, 'team-1', 'other-session')).toBeUndefined();
  });

  it('重复写入是覆盖', () => {
    saveProgressSnapshot(db, report);
    saveProgressSnapshot(db, { ...report, percent: 80, summary: '快完成' });
    expect(readProgressSnapshot(db, 'team-1', 's1')?.percent).toBe(80);
  });

  it('clearProgressSnapshot 删单个', () => {
    saveProgressSnapshot(db, report);
    clearProgressSnapshot(db, 'team-1');
    expect(readProgressSnapshot(db, 'team-1', 's1')).toBeUndefined();
  });

  it('clearAllProgressSnapshots 清全部并返回条数', () => {
    saveProgressSnapshot(db, report);
    saveProgressSnapshot(db, { ...report, teamId: 'team-2' });
    expect(clearAllProgressSnapshots(db)).toBe(2);
    expect(readProgressSnapshot(db, 'team-1', 's1')).toBeUndefined();
  });

  it('未写过 → undefined', () => {
    expect(readProgressSnapshot(db, 'nope', 's1')).toBeUndefined();
  });
});
