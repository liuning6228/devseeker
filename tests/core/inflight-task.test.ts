/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 在飞任务标记测试（v2.1 · 重启恢复）
 *
 * 覆盖：构造/序列化/解析的健壮性、过期判定、提示条件、meta 表往返。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  InMemoryDb,
  openSqliteDatabase,
  type SqliteDatabaseLike,
} from '../../src/core/storage/sqlite-db.js';
import {
  buildInflightTask,
  clearInflightTask,
  inflightPromptMessage,
  INFLIGHT_HEAD_MAX,
  INFLIGHT_TASK_KEY,
  INFLIGHT_TTL_MS,
  isInflightStale,
  makeInflightHead,
  parseInflightTask,
  readInflightTask,
  serializeInflightTask,
  shouldPromptInflight,
  writeInflightTask,
  type InflightTask,
} from '../../src/core/session/inflight.js';

const T0 = 1_700_000_000_000;

describe('makeInflightHead', () => {
  it('压成单行并去首尾空白', () => {
    expect(makeInflightHead('  重构\n\n支付   模块  ')).toBe('重构 支付 模块');
  });

  it('超长截断并加省略号', () => {
    const head = makeInflightHead('x'.repeat(INFLIGHT_HEAD_MAX + 50));
    expect(head.length).toBe(INFLIGHT_HEAD_MAX + 1);
    expect(head.endsWith('…')).toBe(true);
  });

  it('空输入 → 空串', () => {
    expect(makeInflightHead(undefined)).toBe('');
    expect(makeInflightHead(null)).toBe('');
  });
});

describe('buildInflightTask', () => {
  it('正常构造', () => {
    const t = buildInflightTask({ sessionId: 's1', taskId: 't1', userInput: 'hello', now: T0 });
    expect(t).toEqual({ sessionId: 's1', taskId: 't1', startedAt: T0, userInputHead: 'hello' });
  });

  it('缺 sessionId → undefined（没有归属的标记无法恢复）', () => {
    expect(buildInflightTask({ sessionId: undefined, taskId: 't1', userInput: 'x', now: T0 }))
      .toBeUndefined();
    expect(buildInflightTask({ sessionId: '   ', taskId: 't1', userInput: 'x', now: T0 }))
      .toBeUndefined();
  });
});

describe('parseInflightTask', () => {
  const valid: InflightTask = {
    sessionId: 's1', taskId: 't1', startedAt: T0, userInputHead: 'hi',
  };

  it('序列化 → 解析可还原', () => {
    expect(parseInflightTask(serializeInflightTask(valid))).toEqual(valid);
  });

  it('非法输入一律 undefined', () => {
    for (const raw of [undefined, null, '', '   ', 'not json', '[]', '{}', '{"sessionId":"s1"}']) {
      expect(parseInflightTask(raw), String(raw)).toBeUndefined();
    }
  });

  it('缺字段用默认值补齐（taskId / userInputHead）', () => {
    const parsed = parseInflightTask(JSON.stringify({ sessionId: 's1', startedAt: T0 }));
    expect(parsed?.taskId).toBe('');
    expect(parsed?.userInputHead).toBe('');
  });
});

describe('isInflightStale', () => {
  const t = (age: number): InflightTask => ({
    sessionId: 's1', taskId: 't', startedAt: T0 - age, userInputHead: '',
  });

  it('未超 TTL → 不陈旧', () => {
    expect(isInflightStale(t(1000), T0)).toBe(false);
  });

  it('刚过 TTL → 陈旧', () => {
    expect(isInflightStale(t(INFLIGHT_TTL_MS + 1), T0)).toBe(true);
  });

  it('未来时间戳（时钟回拨）→ 按陈旧处理', () => {
    expect(isInflightStale({ ...t(0), startedAt: T0 + 5000 }, T0)).toBe(true);
  });

  it('NaN 时间戳 → 陈旧', () => {
    expect(isInflightStale({ ...t(0), startedAt: NaN }, T0)).toBe(true);
  });
});

describe('shouldPromptInflight', () => {
  const fresh: InflightTask = {
    sessionId: 's1', taskId: 't', startedAt: T0, userInputHead: 'hi',
  };

  it('无标记 → 不提示', () => {
    expect(shouldPromptInflight(undefined, { now: T0, sessionExists: () => true })).toBe(false);
  });

  it('新鲜 + 会话存在 → 提示', () => {
    expect(shouldPromptInflight(fresh, { now: T0, sessionExists: () => true })).toBe(true);
  });

  it('会话已删 → 不提示', () => {
    expect(shouldPromptInflight(fresh, { now: T0, sessionExists: () => false })).toBe(false);
  });

  it('已过期 → 不提示（即使会话还在）', () => {
    expect(
      shouldPromptInflight(fresh, { now: T0 + INFLIGHT_TTL_MS + 1, sessionExists: () => true }),
    ).toBe(false);
  });
});

describe('inflightPromptMessage', () => {
  it('带输入摘录', () => {
    const msg = inflightPromptMessage({
      sessionId: 's1', taskId: 't', startedAt: T0, userInputHead: '重构支付模块',
    });
    expect(msg).toContain('重构支付模块');
    expect(msg).toContain('中断');
  });

  it('无摘录时给出占位文案', () => {
    const msg = inflightPromptMessage({
      sessionId: 's1', taskId: 't', startedAt: T0, userInputHead: '',
    });
    expect(msg).toContain('无输入摘录');
  });
});

describe('meta 表往返（真 SQLite）', () => {
  let db: SqliteDatabaseLike;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-inflight-'));
    db = await openSqliteDatabase({ dbPath: join(tmpDir, 'inflight.sqlite') });
    if (db instanceof InMemoryDb) throw new Error('SQLite 不可用');
    applyMigrations(db);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('写入后可读回', () => {
    const task = buildInflightTask({
      sessionId: 's1', taskId: 't1', userInput: '建一个登录页', now: T0,
    })!;
    writeInflightTask(db, task);
    expect(readInflightTask(db)).toEqual(task);
  });

  it('同一键重复写入是覆盖而非累加', () => {
    writeInflightTask(db, buildInflightTask({ sessionId: 's1', taskId: 'a', userInput: 'x', now: T0 })!);
    writeInflightTask(db, buildInflightTask({ sessionId: 's2', taskId: 'b', userInput: 'y', now: T0 + 1 })!);
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM meta WHERE key = ?`)
      .get(INFLIGHT_TASK_KEY) as { n: number };
    expect(rows.n).toBe(1);
    expect(readInflightTask(db)?.sessionId).toBe('s2');
  });

  it('清除后读不到', () => {
    writeInflightTask(db, buildInflightTask({ sessionId: 's1', taskId: 't', userInput: 'x', now: T0 })!);
    clearInflightTask(db);
    expect(readInflightTask(db)).toBeUndefined();
  });

  it('清除不存在的键不抛错', () => {
    expect(() => clearInflightTask(db)).not.toThrow();
  });
});
