/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  deriveThreadKey,
  isDirectThreadKey,
  isGroupThreadKey,
  parseThreadKey,
} from '../../src/core/collab/thread-key.js';

describe('deriveThreadKey（不变量 I3）', () => {
  it('幂等：同输入必得同输出', () => {
    const a = deriveThreadKey({ kind: 'user-agent', participantIds: ['user', 'leader'] });
    const b = deriveThreadKey({ kind: 'user-agent', participantIds: ['user', 'leader'] });
    expect(a).toBe(b);
  });

  it('对称：参与者顺序无关（A↔B 与 B↔A 同 key）', () => {
    const ab = deriveThreadKey({ kind: 'agent-agent', participantIds: ['agent-1', 'agent-2'] });
    const ba = deriveThreadKey({ kind: 'agent-agent', participantIds: ['agent-2', 'agent-1'] });
    expect(ab).toBe(ba);
    expect(ab).toBe('dm--agent-1--agent-2');
  });

  it('user-agent 与 agent-agent 共用 dm-- 前缀', () => {
    expect(deriveThreadKey({ kind: 'user-agent', participantIds: ['user', 'leader'] }))
      .toBe('dm--leader--user');
  });

  it('群聊只由 groupId 决定，与成员无关', () => {
    const k = deriveThreadKey({
      kind: 'group',
      participantIds: ['a', 'b', 'c'],
      groupId: 'dev-team',
    });
    expect(k).toBe('group--dev-team');
  });

  it('无碰撞：不同参与者集合产生不同 key', () => {
    const k1 = deriveThreadKey({ kind: 'agent-agent', participantIds: ['a', 'b'] });
    const k2 = deriveThreadKey({ kind: 'agent-agent', participantIds: ['a', 'c'] });
    expect(k1).not.toBe(k2);
  });

  it('群聊缺 groupId 抛错', () => {
    expect(() => deriveThreadKey({ kind: 'group', participantIds: ['a', 'b'] })).toThrow();
    expect(() => deriveThreadKey({ kind: 'group', participantIds: ['a'], groupId: '  ' })).toThrow();
  });

  it('双人线程参与者数 ≠ 2 抛错', () => {
    expect(() => deriveThreadKey({ kind: 'agent-agent', participantIds: ['a'] })).toThrow();
    expect(() => deriveThreadKey({ kind: 'agent-agent', participantIds: ['a', 'b', 'c'] })).toThrow();
  });

  it('忽略空白参与者 id', () => {
    expect(deriveThreadKey({ kind: 'agent-agent', participantIds: ['a', '  ', 'b'] }))
      .toBe('dm--a--b');
  });
});

describe('parseThreadKey（可解析）', () => {
  it('双人键往返', () => {
    const k = deriveThreadKey({ kind: 'agent-agent', participantIds: ['agent-1', 'agent-2'] });
    expect(parseThreadKey(k)).toEqual(['agent-1', 'agent-2']);
  });

  it('群键往返', () => {
    expect(parseThreadKey('group--dev')).toEqual(['dev']);
  });

  it('非法格式返回 null', () => {
    expect(parseThreadKey('dm--only-one')).toBeNull();
    expect(parseThreadKey('dm--a--b--c')).toBeNull();
    expect(parseThreadKey('group--')).toBeNull();
    expect(parseThreadKey('unknown--x')).toBeNull();
    expect(parseThreadKey('')).toBeNull();
  });
});

describe('前缀判断', () => {
  it('isDirectThreadKey / isGroupThreadKey', () => {
    expect(isDirectThreadKey('dm--a--b')).toBe(true);
    expect(isDirectThreadKey('group--x')).toBe(false);
    expect(isGroupThreadKey('group--x')).toBe(true);
    expect(isGroupThreadKey('dm--a--b')).toBe(false);
  });
});
