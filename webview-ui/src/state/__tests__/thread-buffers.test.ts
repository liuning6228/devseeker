/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 每窗口缓冲（v2.4.0）
 *
 * 锁住这次改动的四个关键行为：
 * 1. 迟到回包按 threadKey 各自保存（不再“非可见就丢”）；
 * 2. 切回窗口能立刻拿到缓冲内容；
 * 3. 超容量从头部淘汰，最新的必须保留；
 * 4. 窗口数超限按 LRU 淘汰整窗，但**绝不淘汰当前窗口**。
 */

import { describe, expect, it } from 'vitest';
import { ThreadBuffers, estimateMessageBytes } from '../thread-buffers.js';
import type { ThreadMessagePayload, ThreadMessagesPayload } from '../../protocol.js';

const msg = (seq: number, text = `m${seq}`): ThreadMessagePayload => ({
  messageId: `msg-${seq}`,
  seq,
  senderId: 'leader',
  senderName: 'Leader',
  text,
  ts: 1000 + seq,
});

const page = (
  threadKey: string,
  messages: ThreadMessagePayload[],
  over: Partial<ThreadMessagesPayload> = {},
): ThreadMessagesPayload => ({
  threadKey,
  sessionId: 's1',
  mode: 'append',
  messages,
  totalCount: messages.length > 0 ? messages[messages.length - 1]!.seq : 0,
  hasMoreBefore: false,
  ...over,
});

describe('ThreadBuffers · 基本行为', () => {
  it('迟到回包写入它自己的缓冲（不因不可见而丢）', () => {
    const b = new ThreadBuffers();
    b.apply('dm--a', page('dm--a', [msg(1), msg(2)]));
    b.apply('dm--b', page('dm--b', [msg(1)]));

    // 模拟“切到 b 之后 a 的回包才到”
    b.apply('dm--a', page('dm--a', [msg(3)]));
    expect(b.get('dm--a')!.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(b.get('dm--b')!.messages.map((m) => m.seq)).toEqual([1]);
  });

  it('replace 与 append 都按 seq 合并，旧快照不会覆盖新内容', () => {
    const b = new ThreadBuffers();
    b.apply('t', page('t', [msg(1), msg(2), msg(3)]));
    // 迟到的“首屏 replace”只带 1..2，不能把 3 顶掉
    b.apply('t', page('t', [msg(1), msg(2)], { mode: 'replace' }));
    expect(b.get('t')!.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
  });

  it('切回窗口能直接读到缓冲内容', () => {
    const b = new ThreadBuffers();
    b.apply('t', page('t', [msg(1)]));
    b.touch('t');
    expect(b.get('t')!.messages).toHaveLength(1);
  });
});

describe('ThreadBuffers · 容量与 LRU', () => {
  it('超容量从头部淘汰，最新的保留，淘汰项回给调用方落盘', () => {
    const b = new ThreadBuffers({ perThreadCap: 3 });
    const r = b.apply('t', page('t', [msg(1), msg(2), msg(3), msg(4), msg(5)]));
    expect(r.buffer.messages.map((m) => m.seq)).toEqual([3, 4, 5]);
    expect(r.evicted.map((m) => m.seq)).toEqual([1, 2]);
  });

  it('窗口数超限按 LRU 淘汰整窗，当前窗口永不淘汰', () => {
    const b = new ThreadBuffers({ maxThreads: 2, perThreadCap: 10 });
    b.apply('a', page('a', [msg(1)]));
    b.apply('b', page('b', [msg(1)]));
    const r = b.apply('c', page('c', [msg(1)]));
    // a 最久未用 → 被淘汰；c 必须还在
    expect(b.get('a')).toBeUndefined();
    expect(b.get('b')).toBeTruthy();
    expect(b.get('c')).toBeTruthy();
    // v2.4.1 · 整窗淘汰的消息带自己的 threadKey，不能混进当前窗口的落盘批次
    expect(r.evicted).toHaveLength(0);
    expect(r.evictedThreads.map((e) => e.threadKey)).toEqual(['a']);
    expect(r.evictedThreads[0]!.messages.map((m) => m.messageId)).toEqual(['msg-1']);
  });

  it('v2.4.1 · 当前窗口溢出与 LRU 整窗淘汰分开返回（不串台）', () => {
    const b = new ThreadBuffers({ maxThreads: 2, perThreadCap: 2 });
    b.apply('a', page('a', [msg(1)]));
    b.apply('b', page('b', [msg(1)]));
    // c 自己溢出 1 条，同时把 a 整窗挤掉
    const r = b.apply('c', page('c', [msg(1), msg(2), msg(3)]));
    expect(r.evicted.map((m) => m.seq)).toEqual([1]);
    expect(r.evictedThreads.map((e) => e.threadKey)).toEqual(['a']);
    expect(r.evictedThreads[0]!.messages.map((m) => m.seq)).toEqual([1]);
  });

  it('hydrate 按 seq 合并：缓存只能补前段，不能盖掉内存里的新内容', () => {
    const b = new ThreadBuffers();
    // 真实时序：get_thread_messages 先到（3、4 是新版正文）
    b.apply('t', page('t', [msg(3, 'new-3'), msg(4, 'new-4')]));
    // 落盘缓存后到（含 1、2 与旧版 3）
    const r = b.hydrate('t', [msg(1, 'old-1'), msg(2, 'old-2'), msg(3, 'old-3')]);

    expect(r.adopted).toBe(true);
    const got = b.get('t')!.messages;
    expect(got.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(got.find((m) => m.seq === 3)!.text).toBe('new-3'); // 内存优先
  });

  it('空回包不阻断后续 hydrate', () => {
    const b = new ThreadBuffers();
    b.apply('t', page('t', []));
    const r = b.hydrate('t', [msg(1), msg(2)]);
    expect(r.adopted).toBe(true);
    expect(b.get('t')!.messages.map((m) => m.seq)).toEqual([1, 2]);
  });

  it('clear 清空所有缓冲（会话切换用）', () => {
    const b = new ThreadBuffers();
    b.apply('a', page('a', [msg(1)]));
    b.clear();
    expect(b.size).toBe(0);
    expect(b.get('a')).toBeUndefined();
  });
});

describe('ThreadBuffers · 向前翻页（v2.4.2 BLOCKER 回归）', () => {
  it('拉回更早的一页不被常驻上限淘汰（否则「加载更早」是死按钮）', () => {
    const b = new ThreadBuffers({ perThreadCap: 5, perThreadBytes: 100_000 });
    b.apply('t', page('t', [6, 7, 8, 9, 10].map((n) => msg(n))));
    const r = b.apply('t', page('t', [1, 2, 3, 4, 5].map((n) => msg(n))));

    expect(r.buffer.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(r.evicted).toHaveLength(0);
    expect(r.buffer.firstSeq).toBe(1);
    expect(r.buffer.cap).toBe(10);
  });

  it('连续翻页可继续扩展，封顶后淘汰最旧（仍保留最新）', () => {
    const b = new ThreadBuffers({ perThreadCap: 2, perThreadBytes: 100_000 });
    b.apply('t', page('t', [11, 12].map((n) => msg(n)))); // 首屏 cap=2
    // 连续向前翻 5 页：cap 2→4→6→8→10→10（封顶 2×5）
    for (let i = 5; i >= 1; i--) {
      b.apply('t', page('t', [i * 2 - 1, i * 2].map((n) => msg(n))));
    }
    const buf = b.get('t')!;
    expect(buf.cap).toBe(10);
    expect(buf.messages.length).toBeLessThanOrEqual(10);
    expect(buf.messages[buf.messages.length - 1]!.seq).toBe(12);
  });

  it('prepend 完全装不下（已封顶）→ 放弃本批、不重复请求、不白写落盘', () => {
    // perThreadCap=1 → 封顶 5 条：前 5 次翻页都能装下，第 6 次会被头部淘汰
    const b = new ThreadBuffers({ perThreadCap: 1, perThreadBytes: 100_000 });
    b.apply('t', page('t', [msg(6)]));
    for (let n = 5; n >= 2; n--) {
      b.apply('t', page('t', [msg(n)]));
    }
    expect(b.get('t')!.messages.map((m) => m.seq)).toEqual([2, 3, 4, 5, 6]);
    expect(b.get('t')!.cap).toBe(5); // 已封顶

    const r = b.apply('t', page('t', [msg(1)]));
    expect(r.buffer.firstSeq).toBe(2);          // 没有前移
    expect(r.buffer.hasMoreBefore).toBe(false); // 告知前端“更早的没缓存”
    expect(r.evicted).toHaveLength(0);          // 不白写落盘

    // v2.4.2 · 粘性：之后来新消息也不能把按钮点亮（否则又变成“点了没反应”）
    const r2 = b.apply('t', page('t', [msg(7)]));
    expect(r2.buffer.hasMoreBefore).toBe(false);
  });

  it('向前翻页的窗口在后续追加新消息时不再收缩（粘性）', () => {
    const b = new ThreadBuffers({ perThreadCap: 5, perThreadBytes: 100_000 });
    b.apply('t', page('t', [6, 7, 8, 9, 10].map((n) => msg(n))));
    b.apply('t', page('t', [1, 2, 3, 4, 5].map((n) => msg(n)))); // cap → 10
    b.apply('t', page('t', [11].map((n) => msg(n))));            // 新消息：11 条超 cap，淘汰最旧
    const buf = b.get('t')!;
    expect(buf.cap).toBe(10);        // 粘性：不回到 5
    expect(buf.messages.length).toBe(10);
    expect(buf.lastSeq).toBe(11);    // 最新必须保留
  });
});

describe('ThreadBuffers · 字节预算（v2.4.2）', () => {
  const longMsg = (seq: number): ThreadMessagePayload => msg(seq, 'x'.repeat(300));
  const longPage = (key: string, seqs: number[]): ThreadMessagesPayload =>
    page(key, seqs.map(longMsg));

  it('长文本按字节淘汰，而不是只看条数', () => {
    // 每条约 420B；上限 1000B → 最多留 2 条
    const b = new ThreadBuffers({ perThreadCap: 50, perThreadBytes: 1000 });
    const r = b.apply('t', longPage('t', [1, 2, 3]));
    expect(r.buffer.messages.map((m) => m.seq)).toEqual([2, 3]);
    expect(r.buffer.bytes).toBeLessThanOrEqual(1000);
    expect(r.evicted.map((m) => m.seq)).toEqual([1]);
  });

  it('单条消息就超预算时保留它（不能把窗口清空）', () => {
    const b = new ThreadBuffers({ perThreadCap: 50, perThreadBytes: 100 });
    const r = b.apply('t', longPage('t', [1]));
    expect(r.buffer.messages.map((m) => m.seq)).toEqual([1]);
    expect(r.buffer.bytes).toBeGreaterThan(100);
    expect(r.evicted).toHaveLength(0);
  });

  it('全局字节预算超限 → 按 LRU 淘汰整窗（当前窗口不淘汰）', () => {
    const b = new ThreadBuffers({
      perThreadCap: 50, perThreadBytes: 10_000, maxThreads: 10, totalBytes: 900,
    });
    b.apply('a', longPage('a', [1]));
    b.apply('b', longPage('b', [1]));
    const r = b.apply('c', longPage('c', [1])); // 3 × 420B > 900B
    expect(b.get('a')).toBeUndefined();
    expect(b.get('b')).toBeTruthy();
    expect(b.get('c')).toBeTruthy();
    expect(r.evictedThreads.map((e) => e.threadKey)).toEqual(['a']);
    expect(b.totalBytesUsed).toBeLessThanOrEqual(900);
  });

  it('protectKey（当前可见窗口）不被 LRU 淘汰', () => {
    const b = new ThreadBuffers({ maxThreads: 2, perThreadCap: 10 });
    b.apply('a', page('a', [msg(1)]));
    b.apply('b', page('b', [msg(1)]));
    const r = b.apply('c', page('c', [msg(1)]), { protectKey: 'a' });

    expect(b.get('a')).toBeTruthy(); // 可见窗口必须保留
    expect(b.get('b')).toBeUndefined();
    expect(r.evictedThreads.map((e) => e.threadKey)).toEqual(['b']);
  });

  it('hydrate 同样跳过 protectKey', () => {
    const b = new ThreadBuffers({ maxThreads: 2, perThreadCap: 10 });
    b.apply('a', page('a', [msg(1)]));
    b.apply('b', page('b', [msg(1)]));
    const r = b.hydrate('c', [msg(1)], false, { protectKey: 'a' });

    expect(b.get('a')).toBeTruthy();
    expect(r.evictedThreads.map((e) => e.threadKey)).toEqual(['b']);
  });

  it('hydrate 同样受字节约束，但淘汰项不再回给调用方（文件里已有）', () => {
    const b = new ThreadBuffers({ perThreadCap: 50, perThreadBytes: 1000 });
    const r = b.hydrate('t', [1, 2, 3, 4, 5].map(longMsg));
    expect(r.adopted).toBe(true);
    expect(r.evictedThreads).toHaveLength(0);
    expect(b.get('t')!.messages.map((m) => m.seq)).toEqual([4, 5]);
  });

  it('估算函数：中文按 UTF-8 计字节（一个汉字 3 字节）', () => {
    const zh = { ...msg(1, ''), text: '汉字' };
    const en = { ...msg(2, ''), text: 'ab' };
    expect(estimateMessageBytes(zh) - estimateMessageBytes(en)).toBe(4);
  });
});
