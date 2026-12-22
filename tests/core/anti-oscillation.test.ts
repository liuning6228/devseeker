/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  AntiOscillation,
  DEFAULT_ANTI_OSCILLATION,
} from '../../src/core/collab/anti-oscillation.js';

const T0 = 1_700_000_000_000;

describe('AntiOscillation · 机制②同源去重', () => {
  it('窗口内同 (sender, recipient, text) → 判重', () => {
    const a = new AntiOscillation();
    const input = { senderId: 'leader', recipientId: 'a1', text: '继续调研', now: T0 };
    expect(a.isDuplicate(input)).toBe(false);
    expect(a.isDuplicate({ ...input, now: T0 + 1000 })).toBe(true);
  });

  it('超过窗口 → 不再判重', () => {
    const a = new AntiOscillation();
    const input = { senderId: 'leader', recipientId: 'a1', text: 'x', now: T0 };
    expect(a.isDuplicate(input)).toBe(false);
    expect(a.isDuplicate({ ...input, now: T0 + DEFAULT_ANTI_OSCILLATION.dedupeWindowMs + 1 }))
      .toBe(false);
  });

  it('不同收件人 / 不同正文互不影响', () => {
    const a = new AntiOscillation();
    expect(a.isDuplicate({ senderId: 'l', recipientId: 'a', text: 'x', now: T0 })).toBe(false);
    expect(a.isDuplicate({ senderId: 'l', recipientId: 'b', text: 'x', now: T0 })).toBe(false);
    expect(a.isDuplicate({ senderId: 'l', recipientId: 'a', text: 'y', now: T0 })).toBe(false);
  });
});

describe('AntiOscillation · 机制③ P2 消费配额', () => {
  it('同一窗口内最多消费 limit 次', () => {
    const a = new AntiOscillation({ informConsumeLimit: 3, informConsumeTurns: 10 });
    expect(a.canConsumeInform('a1', 0)).toBe(true);
    expect(a.canConsumeInform('a1', 1)).toBe(true);
    expect(a.canConsumeInform('a1', 2)).toBe(true);
    expect(a.canConsumeInform('a1', 3)).toBe(false);
  });

  it('进入下一个窗口 → 配额重置', () => {
    const a = new AntiOscillation({ informConsumeLimit: 1, informConsumeTurns: 10 });
    expect(a.canConsumeInform('a1', 0)).toBe(true);
    expect(a.canConsumeInform('a1', 5)).toBe(false);
    expect(a.canConsumeInform('a1', 10)).toBe(true);
  });

  it('不同 agent 的配额互相独立', () => {
    const a = new AntiOscillation({ informConsumeLimit: 1 });
    expect(a.canConsumeInform('a1', 0)).toBe(true);
    expect(a.canConsumeInform('a2', 0)).toBe(true);
  });
});

describe('AntiOscillation · 机制④ replan 配额', () => {
  it('窗口内超过上限 → 拒绝', () => {
    const a = new AntiOscillation({ replanQuota: 3, replanQuotaWindowMs: 600_000 });
    expect(a.tryConsumeReplan('a1', T0)).toBe(true);
    expect(a.tryConsumeReplan('a1', T0 + 1)).toBe(true);
    expect(a.tryConsumeReplan('a1', T0 + 2)).toBe(true);
    expect(a.tryConsumeReplan('a1', T0 + 3)).toBe(false);
  });

  it('窗口滑过 → 额度恢复', () => {
    const a = new AntiOscillation({ replanQuota: 1, replanQuotaWindowMs: 1000 });
    expect(a.tryConsumeReplan('a1', T0)).toBe(true);
    expect(a.tryConsumeReplan('a1', T0 + 500)).toBe(false);
    expect(a.tryConsumeReplan('a1', T0 + 1001)).toBe(true);
  });
});

describe('AntiOscillation · 机制⑤ 对聊刹车', () => {
  it('连续往返达上限 → exceeded', () => {
    const a = new AntiOscillation({ pingPongLimit: 4 });
    for (let i = 1; i <= 3; i++) {
      const v = a.recordPairMessage({ fromId: 'a', toId: 'b', now: T0 + i });
      expect(v.count).toBe(i);
      expect(v.exceeded).toBe(false);
    }
    const v = a.recordPairMessage({ fromId: 'b', toId: 'a', now: T0 + 4 });
    expect(v.count).toBe(4);
    expect(v.exceeded).toBe(true);
  });

  it('isAck 不计数', () => {
    const a = new AntiOscillation({ pingPongLimit: 2 });
    a.recordPairMessage({ fromId: 'a', toId: 'b', now: T0 });
    const ack = a.recordPairMessage({ fromId: 'b', toId: 'a', isAck: true, now: T0 + 1 });
    expect(ack.count).toBe(1);
    expect(ack.exceeded).toBe(false);
  });

  it('与第三方交互 → 旧对计数清零', () => {
    const a = new AntiOscillation({ pingPongLimit: 3 });
    a.recordPairMessage({ fromId: 'a', toId: 'b', now: T0 });
    a.recordPairMessage({ fromId: 'b', toId: 'a', now: T0 + 1 });
    expect(a.pingPongCount('a', 'b')).toBe(2);
    // a 与 c 交互
    a.recordPairMessage({ fromId: 'a', toId: 'c', now: T0 + 2 });
    expect(a.pingPongCount('a', 'b')).toBe(0);
  });

  it('静默超过 5 分钟 → 重新计数', () => {
    const a = new AntiOscillation({ pingPongLimit: 2 });
    a.recordPairMessage({ fromId: 'a', toId: 'b', now: T0 });
    const v = a.recordPairMessage({ fromId: 'b', toId: 'a', now: T0 + 5 * 60_000 + 1 });
    expect(v.count).toBe(1);
    expect(v.exceeded).toBe(false);
  });

  it('resetPair 可手动清零（Leader 介入）', () => {
    const a = new AntiOscillation({ pingPongLimit: 2 });
    a.recordPairMessage({ fromId: 'a', toId: 'b', now: T0 });
    a.recordPairMessage({ fromId: 'b', toId: 'a', now: T0 + 1 });
    a.resetPair('a', 'b');
    expect(a.pingPongCount('a', 'b')).toBe(0);
  });
});

describe('AntiOscillation · peek/record 配额（空批次不扣费）', () => {
  it('只 peek 不扣配额：连续 peek 10 次仍可用', () => {
    const a = new AntiOscillation({ informConsumeLimit: 1, informConsumeTurns: 10 });
    for (let i = 0; i < 10; i++) {
      expect(a.peekInformQuota('a1', 1), `peek#${i}`).toBe(true);
    }
  });

  it('record 一次后 peek 变 false（同窗口）', () => {
    const a = new AntiOscillation({ informConsumeLimit: 1, informConsumeTurns: 10 });
    a.recordInformConsume('a1', 1);
    expect(a.peekInformQuota('a1', 2)).toBe(false);
  });

  it('turn 从 1 开始：第 1 轮就落在 window 0（无 9 轮空窗）', () => {
    const a = new AntiOscillation({ informConsumeLimit: 1, informConsumeTurns: 10 });
    a.recordInformConsume('a1', 1);
    expect(a.peekInformQuota('a1', 9)).toBe(false);
    // 进入下一窗口（turn 11）恢复
    expect(a.peekInformQuota('a1', 11)).toBe(true);
  });
});

describe('AntiOscillation · 对聊挂起（pausePair）', () => {
  it('未挂起 → false', () => {
    expect(new AntiOscillation().isPairPaused('a', 'b', T0)).toBe(false);
  });

  it('挂起后 5 分钟内为 true，过后自动失效', () => {
    const a = new AntiOscillation();
    a.pausePair('a', 'b', T0);
    expect(a.isPairPaused('a', 'b', T0 + 1000)).toBe(true);
    expect(a.isPairPaused('a', 'b', T0 + 5 * 60_000 + 1)).toBe(false);
  });

  it('挂起与对聊方向无关（无序）', () => {
    const a = new AntiOscillation();
    a.pausePair('a', 'b', T0);
    expect(a.isPairPaused('b', 'a', T0 + 1)).toBe(true);
  });

  it('resetPair 同时清除挂起', () => {
    const a = new AntiOscillation();
    a.pausePair('a', 'b', T0);
    a.resetPair('a', 'b');
    expect(a.isPairPaused('a', 'b', T0 + 1)).toBe(false);
  });
});

describe('AntiOscillation · 机制⑥ 义务上限 / 其他', () => {
  it('未完成义务超限 → 不允许再发', () => {
    const a = new AntiOscillation({ maxPendingObligations: 5 });
    expect(a.allowsNewMessage(4)).toBe(true);
    expect(a.allowsNewMessage(5)).toBe(false);
  });

  it('coalesceWindowMs 暴露给 Mailbox 复用', () => {
    expect(new AntiOscillation().coalesceWindowMs)
      .toBe(DEFAULT_ANTI_OSCILLATION.coalesceWindowMs);
  });

  it('reset 清空全部状态', () => {
    const a = new AntiOscillation();
    a.isDuplicate({ senderId: 'l', recipientId: 'a', text: 'x', now: T0 });
    a.recordPairMessage({ fromId: 'a', toId: 'b', now: T0 });
    a.tryConsumeReplan('a', T0);
    a.reset();
    expect(a.pingPongCount('a', 'b')).toBe(0);
    // 重置后同一条消息不再判重
    expect(a.isDuplicate({ senderId: 'l', recipientId: 'a', text: 'x', now: T0 })).toBe(false);
  });
});
