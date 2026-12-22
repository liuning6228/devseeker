/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 窗口键反解（v2.3.8）
 *
 * 用户在一个窗口里发言时，宿主只能靠 threadKey 判断“投给谁”。
 * 解析错 = 消息发给错误的人且不会报错，因此边界必须写满。
 */

import { describe, expect, it } from 'vitest';
import {
  acceptThreadPayload,
  isLeaderDmThread,
  isUserAgentThread,
  parseThreadKey,
  peerOf,
} from '../../src/core/collab/thread-route.js';

describe('parseThreadKey', () => {
  it('dm--user--agent-x → 双人线程', () => {
    expect(parseThreadKey('dm--user--agent-1a2b3c4d')).toEqual({
      kind: 'dm',
      a: 'user',
      b: 'agent-1a2b3c4d',
    });
  });

  it('参与者 id 自带 - 也能正确切分（按最后一个 --）', () => {
    expect(parseThreadKey('dm--agent-aaaa--agent-bbbb')).toEqual({
      kind: 'dm',
      a: 'agent-aaaa',
      b: 'agent-bbbb',
    });
  });

  it('group--<gid> → 群聊', () => {
    expect(parseThreadKey('group--g-1a2b')).toEqual({ kind: 'group', groupId: 'g-1a2b' });
  });

  it('非法输入一律 null（不猜）', () => {
    for (const bad of ['', '   ', 'dm--', 'dm--a', 'dm--a--', 'dm--a--a', 'group--', 'thread-1']) {
      expect(parseThreadKey(bad), bad).toBeNull();
    }
  });
});

describe('peerOf / isUserAgentThread', () => {
  it('user 在左侧或右侧都能取到对方', () => {
    expect(peerOf('dm--user--agent-1')).toBe('agent-1');
    expect(peerOf('dm--agent-1--user')).toBe('agent-1');
  });

  it('自己不在线程里 → null', () => {
    expect(peerOf('dm--agent-1--agent-2')).toBeNull();
  });

  it('群聊没有“对方”', () => {
    expect(peerOf('group--g1')).toBeNull();
  });

  it('isUserAgentThread 精确匹配', () => {
    expect(isUserAgentThread('dm--user--agent-1', 'agent-1')).toBe(true);
    expect(isUserAgentThread('dm--user--agent-1', 'agent-2')).toBe(false);
  });
});

describe('isLeaderDmThread（v2.4.1 主智能体 = 主对话）', () => {
  const leaders = new Set(['leader', 'leader-team-abc']);

  it('人 ↔ 主智能体（两侧顺序都算）→ true', () => {
    expect(isLeaderDmThread('dm--user--leader-team-abc', leaders)).toBe(true);
    expect(isLeaderDmThread('dm--leader-team-abc--user', leaders)).toBe(true);
  });

  it('人 ↔ 子智能体 → false（子智能体应当开独立窗口）', () => {
    expect(isLeaderDmThread('dm--user--agent-1a2b', leaders)).toBe(false);
  });

  it('群聊 / 非法键 → false（不能把群聊当成主对话）', () => {
    expect(isLeaderDmThread('group--g1', leaders)).toBe(false);
    expect(isLeaderDmThread('', leaders)).toBe(false);
  });
});

describe('acceptThreadPayload（v2.4.2 会话校验）', () => {
  it("UI 还没有会话（'default'）→ 通配放行", () => {
    expect(acceptThreadPayload('default', 's-real')).toBe(true);
    expect(acceptThreadPayload('default', 'default')).toBe(true);
  });

  it('会话一致 → 接受', () => {
    expect(acceptThreadPayload('s-1', 's-1')).toBe(true);
  });

  it('切会话后迟到的旧回包 → 丢弃', () => {
    expect(acceptThreadPayload('s-2', 's-1')).toBe(false);
  });
});
