/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  guardSend,
  MAX_MESSAGE_CHARS,
  MAX_OUTBOUND_PER_MINUTE,
  OutboundRateCounter,
  type SendGuardInput,
} from '../../src/core/collab/send-guard.js';

const TEAM = ['leader', 'agent-1', 'agent-2', 'user'];

function input(over: Partial<SendGuardInput> = {}): SendGuardInput {
  return {
    sender: { id: 'agent-1', role: 'worker' },
    recipients: ['agent-2'],
    mode: 'team',
    teamMemberIds: TEAM,
    priority: 'P2',
    textLength: 100,
    recentOutboundCount: 0,
    ...over,
  };
}

describe('guardSend · 六项守卫', () => {
  it('正常发送通过', () => {
    const r = guardSend(input());
    expect(r.allowed).toBe(true);
  });

  // ① 空收件人
  it('空收件人 → 拒', () => {
    const r = guardSend(input({ recipients: [] }));
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toContain('至少有一个收件人');
  });

  // ② 作用域
  it('收件人不在同团队 → 拒（跨团队隔离，FR-13.2）', () => {
    const r = guardSend(input({ recipients: ['outsider'] }));
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toContain('不在同一团队');
  });

  it('部分收件人越界 → 整体拒（不做部分投递）', () => {
    const r = guardSend(input({ recipients: ['agent-2', 'outsider'] }));
    expect(r.allowed).toBe(false);
  });

  // ③ 用户直连（FR-2.4 / I10）
  it('团队模式子 agent 发给 user → 拒', () => {
    const r = guardSend(input({ recipients: ['user'] }));
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toContain('不得直接向用户');
  });

  it('团队模式 Leader 发给 user → 通过', () => {
    const r = guardSend(input({ sender: { id: 'leader', role: 'main' }, recipients: ['user'] }));
    expect(r.allowed).toBe(true);
  });

  it('专家模式子 agent 发给 user → 通过（无 Leader 中转）', () => {
    const r = guardSend(input({ mode: 'expert', recipients: ['user'] }));
    expect(r.allowed).toBe(true);
  });

  // ④ 频率
  it('达到频率上限 → 拒', () => {
    const r = guardSend(input({ recentOutboundCount: MAX_OUTBOUND_PER_MINUTE }));
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toContain('频率上限');
  });

  it('略低于上限 → 通过', () => {
    const r = guardSend(input({ recentOutboundCount: MAX_OUTBOUND_PER_MINUTE - 1 }));
    expect(r.allowed).toBe(true);
  });

  // ⑤ 优先级提升
  it('子 agent 发 P1 → 降为 P2', () => {
    const r = guardSend(input({ priority: 'P1' }));
    expect(r.allowed).toBe(true);
    if (r.allowed) expect(r.adjustedPriority).toBe('P2');
  });

  it('子 agent 发 P0 → 降为 P2', () => {
    const r = guardSend(input({ priority: 'P0' }));
    expect(r.allowed).toBe(true);
    if (r.allowed) expect(r.adjustedPriority).toBe('P2');
  });

  it('Leader 发 P0 → 不降级', () => {
    const r = guardSend(input({ sender: { id: 'leader', role: 'main' }, priority: 'P0' }));
    expect(r.allowed).toBe(true);
    if (r.allowed) expect(r.adjustedPriority).toBeUndefined();
  });

  it('user 发 P1 → 不降级（人的意图最高）', () => {
    const r = guardSend(input({ sender: { id: 'user', role: 'main' }, recipients: ['leader'], priority: 'P1' }));
    expect(r.allowed).toBe(true);
    if (r.allowed) expect(r.adjustedPriority).toBeUndefined();
  });

  // ⑥ 长度
  it('超长 → 允许但给截断建议', () => {
    const r = guardSend(input({ textLength: MAX_MESSAGE_CHARS + 1 }));
    expect(r.allowed).toBe(true);
    if (r.allowed) expect(r.truncatedTo).toBe(MAX_MESSAGE_CHARS);
  });

  it('边界长度 → 不截断', () => {
    const r = guardSend(input({ textLength: MAX_MESSAGE_CHARS }));
    expect(r.allowed).toBe(true);
    if (r.allowed) expect(r.truncatedTo).toBeUndefined();
  });

  it('守卫顺序：作用域先于频率（先拒更具体的错）', () => {
    const r = guardSend(input({ recipients: ['outsider'], recentOutboundCount: 999 }));
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toContain('不在同一团队');
  });
});

describe('OutboundRateCounter', () => {
  it('窗口内累计', () => {
    const c = new OutboundRateCounter();
    expect(c.record('a', 1000)).toBe(1);
    expect(c.record('a', 2000)).toBe(2);
    expect(c.count('a', 2000)).toBe(2);
  });

  it('超过 60s 的旧记录被清理', () => {
    const c = new OutboundRateCounter();
    c.record('a', 1000);
    c.record('a', 2000);
    // 窗口为左开区间 (now-60000, now]
    expect(c.count('a', 60_000)).toBe(2); // (0, 60000]：两条都在
    expect(c.count('a', 61_001)).toBe(1); // (1001, 61001]：只剩 2000
    expect(c.count('a', 62_001)).toBe(0); // (2001, 62001]：全部出窗
  });

  it('不同 sender 互不影响', () => {
    const c = new OutboundRateCounter();
    c.record('a', 1000);
    c.record('a', 1000);
    expect(c.count('b', 1000)).toBe(0);
  });

  it('reset 清空', () => {
    const c = new OutboundRateCounter();
    c.record('a', 1000);
    c.reset('a');
    expect(c.count('a', 1000)).toBe(0);
    c.record('a', 1000);
    c.record('b', 1000);
    c.reset();
    expect(c.count('a', 1000)).toBe(0);
    expect(c.count('b', 1000)).toBe(0);
  });
});
