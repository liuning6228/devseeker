/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../../src/providers/types.js';
import { validateSessionSnapshot, mergeReplayMessages } from '../../src/core/session/session-integrity.js';

const system: Message = { role: 'system', content: 'sys' };
const user: Message = { role: 'user', content: 'hi' };
const assistant: Message = { role: 'assistant', content: 'ok' };

describe('session-integrity', () => {
  it('系统消息忽略，其余一致为 ok', () => {
    const result = validateSessionSnapshot([system, user, assistant], [system, user, assistant]);
    expect(result).toMatchObject({
      ok: true,
      recoverable: false,
      issue: 'ok',
      snapshotCount: 2,
      replayCount: 2,
    });
  });

  it('无回放基线时返回 no_replay，不判故障', () => {
    expect(validateSessionSnapshot([user], undefined))
      .toMatchObject({ ok: true, recoverable: false, issue: 'no_replay' });
  });

  it('快照是回放前缀 => 可安全恢复', () => {
    const result = validateSessionSnapshot([user], [system, user, assistant]);
    expect(result).toMatchObject({
      ok: false,
      recoverable: true,
      issue: 'replay_extends',
      snapshotCount: 1,
      replayCount: 2,
    });
    expect(result.message).toContain('可用回放补齐');
  });

  it('快照比回放多 => 不自动覆盖', () => {
    const result = validateSessionSnapshot([user, assistant], [system, user]);
    expect(result).toMatchObject({
      ok: false,
      recoverable: false,
      issue: 'snapshot_extends',
      snapshotCount: 2,
      replayCount: 1,
    });
    expect(result.message).toContain('不自动覆盖');
  });

  it('内容分叉 => 需要人工确认', () => {
    const result = validateSessionSnapshot(
      [user, { role: 'assistant', content: 'local' }],
      [system, user, { role: 'assistant', content: 'replay' }],
    );
    expect(result).toMatchObject({
      ok: false,
      recoverable: false,
      issue: 'diverged',
    });
    expect(result.message).toContain('分叉');
  });
});


describe('mergeReplayMessages · v3.9.4', () => {
  it('过滤早于基线的过期事件、去重完全相同事件并拼接后续消息', () => {
    const tool: Message = { role: 'tool', name: 'bash', content: 'out' } as Message;
    const old: Message = { role: 'assistant', content: 'old' };
    const merged = mergeReplayMessages(
      [system, user, assistant],
      [
        { turnId: 't1', createdAt: 100, messages: [tool] },
        { turnId: 't1', createdAt: 101, messages: [tool] },
        { turnId: 't0', createdAt: 50, messages: [old] },
      ],
      { since: 100 },
    );
    expect(merged.messages).toEqual([system, user, assistant, tool]);
    expect(merged.timeFilteredEvents).toBe(1);
    expect(merged.duplicateEvents).toBe(1);
    expect(merged.overlapTrimmed).toBe(0);
  });

  it('裁剪 >=2 条的 after 后缀与后续事件前缀重叠消息', () => {
    const merged = mergeReplayMessages(
      [user, assistant],
      [{ turnId: 't1', createdAt: 100, messages: [user, assistant, user] }],
      { since: 100 },
    );
    expect(merged.overlapTrimmed).toBe(2);
    expect(merged.messages).toEqual([user, assistant, user]);
  });

  it('同 key 事件中间穿插其他事件时不被误判重复', () => {
    const merged = mergeReplayMessages(
      [user],
      [
        { turnId: 't1', createdAt: 100, messages: [{ role: 'user', content: 'A' }] },
        { turnId: 't2', createdAt: 200, messages: [{ role: 'assistant', content: 'B' }] },
        { turnId: 't1', createdAt: 300, messages: [{ role: 'user', content: 'A' }] },
      ],
      { since: 100 },
    );
    expect(merged.duplicateEvents).toBe(0);
    expect(merged.messages).toHaveLength(4);
  });

  it('单条重复消息（例如连续发送“继续”）不被误裁剪', () => {
    const merged = mergeReplayMessages(
      [{ role: 'user', content: '继续' }],
      [{ turnId: 't1', createdAt: 100, messages: [{ role: 'user', content: '继续' }] }],
      { since: 100 },
    );
    expect(merged.overlapTrimmed).toBe(0);
    expect(merged.messages).toHaveLength(2);
  });
});
