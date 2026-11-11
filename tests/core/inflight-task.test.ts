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
  buildInflightProgress,
  buildInflightTask,
  buildResumePrompt,
  clearInflightTask,
  formatInflightProgress,
  inflightPromptMessage,
  INFLIGHT_ASSISTANT_HEAD_MAX,
  INFLIGHT_FILES_MAX,
  INFLIGHT_HEAD_MAX,
  INFLIGHT_TASK_KEY,
  INFLIGHT_TTL_MS,
  isInflightStale,
  makeInflightHead,
  parseInflightProgress,
  parseInflightTask,
  readInflightTask,
  serializeInflightTask,
  shouldPromptInflight,
  withInflightProgress,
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

  it('带进度时给出中断位置（v2.6）', () => {
    const msg = inflightPromptMessage({
      sessionId: 's1', taskId: 't', startedAt: T0, userInputHead: '改造',
      progress: { lastTurn: 2, lastAssistantHead: '', editedFiles: ['a.ts'], toolCalls: 4 },
    });
    expect(msg).toContain('第 2 轮');
    expect(msg).toContain('4 次工具调用');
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

  it('带进度的标记可往返（v2.6）', () => {
    const base = buildInflightTask({ sessionId: 's1', taskId: 't1', userInput: '改造', now: T0 })!;
    const task = withInflightProgress(base, buildInflightProgress({
      lastTurn: 3,
      assistantText: '正在跑测试',
      editedFiles: ['src/a.ts', 'src/b.ts'],
      toolCalls: 7,
    }));
    writeInflightTask(db, task);
    expect(readInflightTask(db)).toEqual(task);
  });
});

describe('buildInflightProgress（v2.6）', () => {
  it('正常裁剪：轮次/次数取整，文件数受限', () => {
    const p = buildInflightProgress({
      lastTurn: 2.7,
      assistantText: '  下一步\n跑测试  ',
      editedFiles: Array.from({ length: INFLIGHT_FILES_MAX + 4 }, (_, i) => `f${i}.ts`),
      toolCalls: 12.9,
    });
    expect(p.lastTurn).toBe(2);
    expect(p.toolCalls).toBe(12);
    expect(p.editedFiles).toHaveLength(INFLIGHT_FILES_MAX);
    expect(p.lastAssistantHead).toBe('下一步 跑测试');
  });

  it('assistant 摘录超长截断；非法数字钳到 0', () => {
    const p = buildInflightProgress({
      lastTurn: Number.NaN,
      assistantText: 'x'.repeat(INFLIGHT_ASSISTANT_HEAD_MAX + 100),
      editedFiles: ['', '   ', 'ok.ts'],
      toolCalls: -5,
    });
    expect(p.lastTurn).toBe(0);
    expect(p.toolCalls).toBe(0);
    expect(p.editedFiles).toEqual(['ok.ts']);
    expect(p.lastAssistantHead.length).toBeLessThanOrEqual(INFLIGHT_ASSISTANT_HEAD_MAX);
  });

  it('空文件列表 / null 输入不抛错', () => {
    const p = buildInflightProgress({ lastTurn: 1, assistantText: null, editedFiles: null, toolCalls: 0 });
    expect(p).toEqual({ lastTurn: 1, lastAssistantHead: '', editedFiles: [], toolCalls: 0 });
  });
});

describe('withInflightProgress / 序列化兼容（v2.6）', () => {
  const base: InflightTask = { sessionId: 's1', taskId: 't', startedAt: T0, userInputHead: 'hi' };

  it('不改入参', () => {
    const progress = { lastTurn: 2, lastAssistantHead: '', editedFiles: [], toolCalls: 1 };
    const next = withInflightProgress(base, progress);
    expect(next).not.toBe(base);
    expect(base.progress).toBeUndefined();
    expect(next.progress).toEqual(progress);
  });

  it('无进度时不写 progress 键（旧标记不变形）', () => {
    const raw = serializeInflightTask(base);
    expect(JSON.parse(raw)).not.toHaveProperty('progress');
    expect(parseInflightTask(raw)).toEqual(base);
  });

  it('有进度时往返可还原', () => {
    const task = withInflightProgress(base, {
      lastTurn: 4, lastAssistantHead: '收尾', editedFiles: ['a.ts'], toolCalls: 9,
    });
    expect(parseInflightTask(serializeInflightTask(task))).toEqual(task);
  });

  it('progress 字段坏掉 → 整个进度丢掉，主体照常解析', () => {
    const raw = JSON.stringify({ ...base, progress: { lastTurn: 'nope' } });
    const parsed = parseInflightTask(raw);
    expect(parsed?.sessionId).toBe('s1');
    expect(parsed?.progress).toBeUndefined();
  });

  it('parseInflightProgress 非法输入 → undefined', () => {
    for (const raw of [undefined, null, 1, 'x', {}, []]) {
      expect(parseInflightProgress(raw), String(raw)).toBeUndefined();
    }
  });
});

describe('formatInflightProgress（v2.6）', () => {
  it('无进度 → 空串', () => {
    expect(formatInflightProgress(undefined)).toBe('');
  });

  it('拼出轮次/工具次数/改动文件数', () => {
    const s = formatInflightProgress({ lastTurn: 3, lastAssistantHead: '', editedFiles: ['a'], toolCalls: 5 });
    expect(s).toContain('第 3 轮');
    expect(s).toContain('5 次工具调用');
    expect(s).toContain('1 个文件');
  });
});

describe('buildResumePrompt（v2.6）', () => {
  const task: InflightTask = {
    sessionId: 's1', taskId: 't1', startedAt: T0, userInputHead: '改造支付模块',
    progress: { lastTurn: 3, lastAssistantHead: '正在跑测试', editedFiles: ['src/pay.ts'], toolCalls: 6 },
  };

  it('包含原任务 / 中断轮次 / 已改文件 / 自查要求', () => {
    const p = buildResumePrompt(task);
    expect(p).toContain('改造支付模块');
    expect(p).toContain('第 3 轮');
    expect(p).toContain('src/pay.ts');
    expect(p).toContain('正在跑测试');
    expect(p).toContain('不要从头重做');
    expect(p).toContain('自查');
  });

  it('extraNote 插在自查要求之前', () => {
    const p = buildResumePrompt(task, '团队已解散，需重新派发');
    expect(p).toContain('团队已解散，需重新派发');
    expect(p.indexOf('团队已解散')).toBeLessThan(p.indexOf('自查'));
  });

  it('无进度时也能生成（只靠输入摘录）', () => {
    const p = buildResumePrompt({ sessionId: 's1', taskId: 't', startedAt: T0, userInputHead: '改 bug' });
    expect(p).toContain('改 bug');
    expect(p).not.toContain('中断位置');
  });
});
