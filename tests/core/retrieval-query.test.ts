/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * buildRetrievalQuery 单测（M4-A1 · D4）
 *
 * 覆盖：首轮原值 / 跟进轮近轮融合 / 截断 / 去重 / maxTurns 上限。
 */

import { describe, it, expect } from 'vitest';
import { buildRetrievalQuery } from '../../src/core/prompts/retrieval-query.js';
import type { Message } from '../../src/providers/types.js';

function user(text: string): Message {
  return { role: 'user', content: text };
}
function assistant(text: string): Message {
  return { role: 'assistant', content: text };
}

describe('buildRetrievalQuery', () => {
  it('首轮（无历史）→ 原样返回 userInput', () => {
    expect(buildRetrievalQuery(undefined, 'init project')).toBe('init project');
    expect(buildRetrievalQuery([], 'init project')).toBe('init project');
    // 只有 assistant 历史也算首轮
    expect(buildRetrievalQuery([assistant('hi')], 'init project')).toBe('init project');
  });

  it('跟进轮 → 含近轮 user 文本，按时间正序拼在当前输入之前', () => {
    const prior: Message[] = [user('first task'), assistant('ok'), user('second task')];
    const q = buildRetrievalQuery(prior, 'this too');
    const lines = q.split('\n');
    expect(lines).toEqual(['first task', 'second task', 'this too']);
  });

  it('perTurnChars 截断每条历史', () => {
    const prior: Message[] = [user('abcdefghij')];
    const q = buildRetrievalQuery(prior, 'x', { perTurnChars: 5 });
    expect(q).toBe('abcde\nx');
    expect(q).not.toContain('abcdefghij');
  });

  it('去重：重复的历史 user 文本只保留一次', () => {
    const prior: Message[] = [user('DUP_MARKER'), user('DUP_MARKER')];
    const q = buildRetrievalQuery(prior, 'x');
    const occurrences = q.split('DUP_MARKER').length - 1;
    expect(occurrences).toBe(1);
  });

  it('maxTurns 限制纳入的历史条目数', () => {
    const prior: Message[] = [user('u1'), user('u2'), user('u3'), user('u4')];
    const q = buildRetrievalQuery(prior, 'now', { maxTurns: 2 });
    const lines = q.split('\n');
    // 最近 2 条（u3,u4）+ 当前
    expect(lines).toEqual(['u3', 'u4', 'now']);
  });

  it('maxTurns<=0 时退化为仅当前输入', () => {
    expect(buildRetrievalQuery([user('old')], 'now', { maxTurns: 0 })).toBe('now');
  });

  it('兼容 ContentPart[] 历史内容', () => {
    const prior: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'parted history' }] },
    ];
    const q = buildRetrievalQuery(prior, 'now');
    expect(q).toBe('parted history\nnow');
  });
});
