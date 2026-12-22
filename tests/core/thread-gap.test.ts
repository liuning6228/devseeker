/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 序号空洞与分页窗口（FR-8.2）
 *
 * 这两个纯函数出错的后果是**静默少消息**，靠肉眼很难发现，所以边界要写满。
 */

import { describe, expect, it } from 'vitest';
import {
  findSeqGaps,
  mergeBySeq,
  resolveMessageWindow,
  THREAD_MESSAGE_PAGE,
} from '../../src/core/collab/thread-gap.js';

describe('findSeqGaps', () => {
  it('连续序号 → 无空洞', () => {
    expect(findSeqGaps([1, 2, 3])).toEqual([]);
  });

  it('中间缺一段 → 返回闭区间', () => {
    expect(findSeqGaps([1, 2, 5, 6])).toEqual([{ from: 3, to: 4 }]);
  });

  it('多处空洞分别返回', () => {
    expect(findSeqGaps([1, 3, 6])).toEqual([
      { from: 2, to: 2 },
      { from: 4, to: 5 },
    ]);
  });

  it('乱序 / 重复 / 非法值不影响结果', () => {
    expect(findSeqGaps([5, 3, 3, 1, Number.NaN, 0, -1])).toEqual([{ from: 2, to: 2 }, { from: 4, to: 4 }]);
  });

  it('前导空洞：首条不是 1', () => {
    expect(findSeqGaps([5, 6])).toEqual([{ from: 1, to: 4 }]);
  });

  it('尾部空洞：expectedEnd 大于末条', () => {
    expect(findSeqGaps([1, 2], { expectedEnd: 5 })).toEqual([{ from: 3, to: 5 }]);
  });

  it('expectedStart 可抬升下界（用于忽略未加载的更早历史）', () => {
    expect(findSeqGaps([10, 11, 13], { expectedStart: 10 })).toEqual([{ from: 12, to: 12 }]);
  });

  it('空集合 + expectedEnd → 整段缺失', () => {
    expect(findSeqGaps([], { expectedEnd: 3 })).toEqual([{ from: 1, to: 3 }]);
  });

  it('空集合且没有 expectedEnd → 无法判定，返回空', () => {
    expect(findSeqGaps([])).toEqual([]);
  });

  it('已覆盖到 expectedEnd → 无尾部空洞', () => {
    expect(findSeqGaps([1, 2, 3], { expectedEnd: 3 })).toEqual([]);
  });
});

describe('resolveMessageWindow', () => {
  it('首屏：取最新一页（beforeSeq = total + 1），不再从 seq=1 取最老', () => {
    expect(resolveMessageWindow({ totalSeq: 500 })).toEqual({
      beforeSeq: 501,
      limit: THREAD_MESSAGE_PAGE,
    });
  });

  it('afterSeq 优先（空洞补拉 / 增量）', () => {
    expect(resolveMessageWindow({ totalSeq: 500, afterSeq: 120, limit: 30 })).toEqual({
      afterSeq: 120,
      limit: 30,
    });
  });

  it('beforeSeq 用于加载更早一页', () => {
    expect(resolveMessageWindow({ totalSeq: 500, beforeSeq: 301 })).toEqual({
      beforeSeq: 301,
      limit: THREAD_MESSAGE_PAGE,
    });
  });

  it('limit 超过一页会被夹到 page', () => {
    expect(resolveMessageWindow({ totalSeq: 10, afterSeq: 0, limit: 9999 }).limit)
      .toBe(THREAD_MESSAGE_PAGE);
  });

  it('limit 为 0 / 负数 → 夹到 1', () => {
    expect(resolveMessageWindow({ totalSeq: 10, afterSeq: 0, limit: 0 }).limit).toBe(1);
    expect(resolveMessageWindow({ totalSeq: 10, afterSeq: 0, limit: -5 }).limit).toBe(1);
  });

  it('自定义 page 生效', () => {
    expect(resolveMessageWindow({ totalSeq: 10, page: 50 }).limit).toBe(50);
  });

  it('totalSeq=0 → beforeSeq 至少为 1（避免负区间）', () => {
    expect(resolveMessageWindow({ totalSeq: 0 }).beforeSeq).toBe(1);
  });

  it('afterSeq 为负 → 夹到 0', () => {
    expect(resolveMessageWindow({ totalSeq: 10, afterSeq: -3 }).afterSeq).toBe(0);
  });
});

describe('mergeBySeq', () => {
  const m = (seq: number, text = `t${seq}`) => ({ seq, text });

  it('合并后按 seq 升序', () => {
    expect(mergeBySeq([m(3)], [m(1), m(2)]).map((x) => x.seq)).toEqual([1, 2, 3]);
  });

  it('同 seq 以后到的为准（幂等重拉不重复）', () => {
    const out = mergeBySeq([m(1, 'old')], [m(1, 'new')]);
    expect(out).toHaveLength(1);
    expect(out[0]!.text).toBe('new');
  });

  it('空输入', () => {
    expect(mergeBySeq([], [])).toEqual([]);
  });
});
