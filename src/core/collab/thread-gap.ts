/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 线程消息的分页窗口与序号空洞检测（FR-8.2）
 *
 * ## 为什么需要
 *
 * FR-8.2 R2/R3/R4 要求三件事：
 * - 切换窗口首屏用内存镜像，0 延迟；
 * - **发现序号空洞时自动补拉**；
 * - 历史按需分页加载，不一次推全量。
 *
 * 宿主只提供 `seq > afterSeq` 的升序原语，前端必须自己判断「我缺了哪几段」。
 * 本文件把这两件事做成纯函数，便于单测——它们出错的后果是**静默少消息**，
 * 靠肉眼很难发现。
 *
 * ## 两个函数的边界
 *
 * - `findSeqGaps` 只回答「已知集合里缺哪些区间」，不决定要不要去拉；
 * - `resolveMessageWindow` 只回答「这次该按什么范围查」，不碰数据库。
 */

/** 一页消息的默认条数（与 FR-8.1 R2 的 200 对齐） */
export const THREAD_MESSAGE_PAGE = 200;

/** 缺失的序号区间，**闭区间** `[from, to]` */
export interface SeqGap {
  readonly from: number;
  readonly to: number;
}

/**
 * 找出已知序号集合里缺失的区间。
 *
 * @param seqs 已持有的 `seq`（可乱序、可重复、可含非法值）
 * @param opts.expectedStart 期望的最小序号（通常是 1）；首条大于它会算作前导空洞
 * @param opts.expectedEnd   期望的最大序号（通常是 `threads.seq`）；末条小于它会算作尾部空洞
 *
 * 为什么需要 start/end：只看相邻差值会漏掉「最前面 1..N 条从没加载过」和
 * 「最后几条还没到」——这两种才是首屏最常见的缺口。
 */
export function findSeqGaps(
  seqs: readonly number[],
  opts: { readonly expectedStart?: number; readonly expectedEnd?: number } = {},
): SeqGap[] {
  const valid = [...new Set(
    seqs.filter((s): s is number => Number.isFinite(s) && s > 0).map((s) => Math.floor(s)),
  )].sort((a, b) => a - b);

  const gaps: SeqGap[] = [];

  const start = Math.max(1, Math.floor(opts.expectedStart ?? 1));
  if (valid.length === 0) {
    const end = Math.floor(opts.expectedEnd ?? 0);
    if (opts.expectedEnd !== undefined && end >= start) {
      return [{ from: start, to: end }];
    }
    return [];
  }

  if (valid[0]! > start) {
    gaps.push({ from: start, to: valid[0]! - 1 });
  }

  for (let i = 1; i < valid.length; i++) {
    const prev = valid[i - 1]!;
    const cur = valid[i]!;
    if (cur > prev + 1) gaps.push({ from: prev + 1, to: cur - 1 });
  }

  if (opts.expectedEnd !== undefined) {
    const end = Math.floor(opts.expectedEnd);
    const last = valid[valid.length - 1]!;
    if (end > last) gaps.push({ from: last + 1, to: end });
  }

  return gaps;
}

/** 本次查询的窗口 */
export interface MessageWindow {
  /** 只取 `seq > afterSeq`（undefined = 不限下界） */
  readonly afterSeq?: number;
  /** 只取 `seq < beforeSeq`（undefined = 不限上界） */
  readonly beforeSeq?: number;
  readonly limit: number;
}

/**
 * 解析本次该查哪一段。
 *
 * 三种典型调用：
 * 1. **首屏**：只给 `totalSeq` → 取最近 `page` 条（`beforeSeq = totalSeq + 1`，limit = page）。
 *    之前的实现是「从 1 开始取 200 条」，长会话看到的反而是**最老**的 200 条，属真实缺陷。
 * 2. **加载更早**：给 `beforeSeq` → 取它之前的一页。
 * 3. **空洞补拉 / 增量**：给 `afterSeq`，`limit` 取空洞长度。
 *
 * 输出统一裁剪：`limit` 落在 `[1, page]`。
 */
export function resolveMessageWindow(input: {
  readonly totalSeq: number;
  readonly page?: number;
  readonly afterSeq?: number;
  readonly beforeSeq?: number;
  readonly limit?: number;
}): MessageWindow {
  const page = Math.max(1, Math.floor(input.page ?? THREAD_MESSAGE_PAGE));
  const limit = Math.min(page, Math.max(1, Math.floor(input.limit ?? page)));

  if (input.afterSeq !== undefined) {
    return { afterSeq: Math.max(0, Math.floor(input.afterSeq)), limit };
  }
  if (input.beforeSeq !== undefined) {
    return { beforeSeq: Math.max(1, Math.floor(input.beforeSeq)), limit };
  }
  // 首屏：取最新一页。totalSeq + 1 作为开区间上界，正好包含最后一条。
  return { beforeSeq: Math.max(1, Math.floor(input.totalSeq) + 1), limit };
}

/** 把两批消息按 `seq` 去重合并（升序） */
export function mergeBySeq<T extends { readonly seq: number }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  const map = new Map<number, T>();
  for (const m of existing) map.set(m.seq, m);
  for (const m of incoming) map.set(m.seq, m);
  return [...map.values()].sort((a, b) => a.seq - b.seq);
}
