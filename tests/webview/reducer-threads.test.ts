/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { initialState, reducer, type AppState, type UiMessage } from '../../webview-ui/src/state/reducer.js';

function msg(id: string): UiMessage {
  return { id, role: 'assistant', parts: [{ kind: 'text', text: id }] };
}

function withActive(key: string): AppState {
  return reducer(initialState, { type: 'THREAD_SET_ACTIVE', threadKey: key });
}

describe('Thread 分桶（P5）', () => {
  it('初始态无 threads（契约 C3：关闭态恒为空）', () => {
    expect(initialState.threads).toBeUndefined();
    expect(initialState.activeThreadKey).toBeUndefined();
  });

  it('THREAD_APPEND 创建新桶', () => {
    const s1 = reducer(initialState, {
      type: 'THREAD_APPEND', threadKey: 'dm--a--b', message: msg('m1'),
    });
    expect(s1.threads?.['dm--a--b']?.messages).toHaveLength(1);
    expect(s1.threads?.['dm--a--b']?.lastSeq).toBe(1);
  });

  it('活跃线程追加不计未读', () => {
    let s = withActive('dm--a--b');
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'dm--a--b', message: msg('m1') });
    expect(s.threads?.['dm--a--b']?.unread).toBe(0);
  });

  it('非活跃线程追加累加未读', () => {
    let s = withActive('dm--a--b');
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'dm--c--d', message: msg('m1') });
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'dm--c--d', message: msg('m2') });
    expect(s.threads?.['dm--c--d']?.unread).toBe(2);
    expect(s.threads?.['dm--c--d']?.messages).toHaveLength(2);
  });

  it('切到另一线程后，原线程开始累计未读', () => {
    let s = withActive('dm--a--b');
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'dm--a--b', message: msg('m1') });
    s = reducer(s, { type: 'THREAD_SET_ACTIVE', threadKey: 'dm--c--d' });
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'dm--a--b', message: msg('m2') });
    expect(s.threads?.['dm--a--b']?.unread).toBe(1);
  });

  it('THREAD_MARK_READ 清零未读', () => {
    let s = withActive('x');
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'y', message: msg('m1') });
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'y', message: msg('m2') });
    s = reducer(s, { type: 'THREAD_MARK_READ', threadKey: 'y' });
    expect(s.threads?.y?.unread).toBe(0);
    expect(s.threads?.y?.messages).toHaveLength(2); // 消息不丢
  });

  it('MARK_READ 对不存在的线程是 no-op（不新建桶）', () => {
    const s = reducer(initialState, { type: 'THREAD_MARK_READ', threadKey: 'ghost' });
    expect(s.threads).toBeUndefined();
  });

  it('lastSeq 单调递增（补洞基线）', () => {
    let s = withActive('t');
    for (let i = 1; i <= 5; i++) {
      s = reducer(s, { type: 'THREAD_APPEND', threadKey: 't', message: msg(`m${i}`) });
    }
    expect(s.threads?.t?.lastSeq).toBe(5);
  });

  it('分桶不影响 state.messages（兼容性关键）', () => {
    const before = initialState.messages.length;
    const s = reducer(initialState, {
      type: 'THREAD_APPEND', threadKey: 't', message: msg('m1'),
    });
    expect(s.messages.length).toBe(before);
    expect(s.threads?.t?.messages).toHaveLength(1);
  });

  it('多线程互不干扰', () => {
    let s = withActive('a');
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'a', message: msg('a1') });
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'b', message: msg('b1') });
    s = reducer(s, { type: 'THREAD_APPEND', threadKey: 'b', message: msg('b2') });
    expect(s.threads?.a?.messages.map((m) => m.id)).toEqual(['a1']);
    expect(s.threads?.b?.messages.map((m) => m.id)).toEqual(['b1', 'b2']);
    expect(s.threads?.a?.unread).toBe(0); // a 是活跃
    expect(s.threads?.b?.unread).toBe(2);
  });

  it('THREAD_SET_ACTIVE 可置空回到单会话模式', () => {
    let s = withActive('a');
    s = reducer(s, { type: 'THREAD_SET_ACTIVE', threadKey: undefined });
    expect(s.activeThreadKey).toBeUndefined();
  });
});
