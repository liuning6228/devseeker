/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 每窗口独立缓冲（v2.4.0；v2.4.2 加字节预算）
 *
 * ## 解决什么
 *
 * 旧实现的 `thread_messages` 只接受「当前可见窗口」的回包：切到 B 之后 A 的迟到回包
 * 被直接丢弃，切回 A 还要重新拉一次（白屏 + 多一次请求）。
 *
 * 现在**每个 threadKey 各有一份缓冲**：
 * - 迟到回包照常写入它自己的缓冲，不丢；
 * - 切回某窗口时先渲染缓冲（0 延迟），再发一次刷新请求对齐最新；
 * - 缓冲有固定上限，超出的消息与最久未用的整窗缓冲会被**淘汰并交给调用方落盘**。
 *
 * ## 为什么同时受「条数」和「字节」约束
 *
 * 只按条数（200）不成立：200 条长代码块与 200 条短句的内存占用差两个数量级，
 * 一个窗口就能把 webview 的堆顶上去。所以每个窗口是
 * `min(perThreadCap 条, perThreadBytes 字节)`，另外还有一层全局 `totalBytes` 预算——
 * 条数/窗口数只是护栏，真正兜住内存的是总字节。
 *
 * ## 淘汰永远保留最新
 *
 * 从**头部**淘汰，且至少保留 1 条：单条消息本身就超预算时宁可让这个窗口略超，
 * 也不把窗口清空（清空等于用户切回来看到空白，比多占几百 KB 更糟）。
 */

import { mergeBySeq } from '../../../src/core/collab/thread-gap.js';
import type { ThreadMessagePayload, ThreadMessagesPayload } from '../protocol.js';

/** 缓冲上限（全部可覆盖，便于测试与后续按设备能力调整） */
export interface BufferLimits {
  /** 每窗口最多保留的条数，默认 200（对齐 FR-8.1 R2） */
  readonly perThreadCap?: number;
  /** 每窗口最多占用的字节，默认 512KB */
  readonly perThreadBytes?: number;
  /** 同时保留的窗口数，默认 12 */
  readonly maxThreads?: number;
  /** 全部窗口合计的字节预算，默认 8MB */
  readonly totalBytes?: number;
}

export interface ThreadBuffer {
  readonly messages: readonly ThreadMessagePayload[];
  /** 当前缓冲占用的估算字节（正文 UTF-8 字节 + 固定开销） */
  readonly bytes: number;
  /**
   * v2.4.2 · 当前生效的条数上限。
   *
   * 首屏是 `perThreadCap`；每次「加载更早」向上扩一页（粘性，不因后续 append 回调），
   * 封顶 `perThreadCap × PREPEND_CAP_FACTOR`。没有它的话，向前翻页拉回的
   * 一页会被常驻上限立刻从头部淘汰 —— 用户点多少次都一样（死按钮）。
   */
  readonly cap: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly hasMoreBefore: boolean;
  /**
   * v2.4.2 · 「放弃加载更早」的粘性标记。
   *
   * prepend 装不下时记录当时的 firstSeq。之后**只有一次成功的 prepend**
   * 才能解除（说明又能装下更早的历史）；单纯被新消息挤出头部不算。
   * 没有它的话降级只会“擦一下”：线程来一条新消息，按钮又亮了。
   */
  readonly blockedBeforeSeq?: number;
  readonly totalCount: number;
  readonly updatedAt: number;
}

/** 向前翻页时窗口最多能扩到多少页（之后淘汰最旧的历史，SQLite 里仍有） */
export const PREPEND_CAP_FACTOR = 5;

/** 被 LRU 淘汰的其它窗口（各自带 threadKey，调用方必须分别落盘） */
export interface EvictedBatch {
  readonly threadKey: string;
  readonly messages: readonly ThreadMessagePayload[];
}

export interface ApplyResult {
  readonly buffer: ThreadBuffer;
  /** 因超出容量而被淘汰的消息（只属于入参 threadKey） */
  readonly evicted: readonly ThreadMessagePayload[];
  /** 被 LRU 淘汰的**其它窗口**；与 `evicted` 分开，避免串台落盘 */
  readonly evictedThreads: readonly EvictedBatch[];
}

export interface HydrateResult {
  readonly adopted: boolean;
  readonly evictedThreads: readonly EvictedBatch[];
}

/** 每条消息除正文外的固定开销（id/seq/sender/ts 等字段的保守估计） */
export const MESSAGE_OVERHEAD_BYTES = 120;

const ENCODER = new TextEncoder();
/**
 * 字节估算缓存。
 *
 * `mergeBySeq` 会重建数组但复用消息对象引用，所以缓存命中率很高；
 * 没有它的话每次 apply 都要把 200 条正文重新编码一遍。
 */
const sizeCache = new WeakMap<object, number>();

/** 估算一条消息占用的字节（正文 UTF-8 + 固定开销） */
export function estimateMessageBytes(m: ThreadMessagePayload): number {
  const cached = sizeCache.get(m);
  if (cached !== undefined) return cached;
  const text = typeof m.text === 'string' ? m.text : '';
  const n = ENCODER.encode(text).length + MESSAGE_OVERHEAD_BYTES;
  sizeCache.set(m, n);
  return n;
}

const DEFAULTS = {
  perThreadCap: 200,
  perThreadBytes: 512 * 1024,
  maxThreads: 12,
  totalBytes: 8 * 1024 * 1024,
} as const;

export class ThreadBuffers {
  private readonly map = new Map<string, ThreadBuffer>();

  constructor(private readonly opts: BufferLimits = {}) {}

  private get perThreadCap(): number {
    return Math.max(1, Math.floor(this.opts.perThreadCap ?? DEFAULTS.perThreadCap));
  }

  private get perThreadBytes(): number {
    return Math.max(1, Math.floor(this.opts.perThreadBytes ?? DEFAULTS.perThreadBytes));
  }

  private get maxThreads(): number {
    return Math.max(1, Math.floor(this.opts.maxThreads ?? DEFAULTS.maxThreads));
  }

  private get totalBytes(): number {
    return Math.max(1, Math.floor(this.opts.totalBytes ?? DEFAULTS.totalBytes));
  }

  get(threadKey: string): ThreadBuffer | undefined {
    return this.map.get(threadKey);
  }

  /** 只把该窗口标记为“最近使用”（打开窗口时调用，影响 LRU） */
  touch(threadKey: string): void {
    const cur = this.map.get(threadKey);
    if (!cur) return;
    this.map.delete(threadKey);
    this.map.set(threadKey, cur); // Map 保持插入顺序，末尾即最近使用
  }

  /**
   * 写入一页回包。
   *
   * 无论 `mode` 是 replace 还是 append 都走 **按 seq 合并**：seq 单调递增，
   * 合并天然同时满足“补洞去重”和“首屏覆盖”，也避免了“旧快照整体覆盖新内容”。
   */
  apply(
    threadKey: string,
    payload: ThreadMessagesPayload,
    opts: { readonly protectKey?: string } = {},
  ): ApplyResult {
    const prev = this.map.get(threadKey);
    const merged = mergeBySeq(
      prev?.messages ?? [],
      payload.messages as ThreadMessagePayload[],
    );

    // v2.4.2 · 这批是「更早的历史」还是「新消息」？
    // 向前翻页必须放宽上限，否则 merged 超限后从头部淘汰掉的
    // 正好是刚拉回来的那一页（firstSeq 不变 → 再点还是同一页）。
    const incomingFirstSeq = (payload.messages as ThreadMessagePayload[]).reduce(
      (min, m) => (m.seq < min ? m.seq : min),
      Number.POSITIVE_INFINITY,
    );
    const isPrepend = prev !== undefined && incomingFirstSeq < prev.firstSeq;
    const prevCap = prev?.cap ?? this.perThreadCap;
    const cap = isPrepend
      ? Math.min(prevCap + this.perThreadCap, this.perThreadCap * PREPEND_CAP_FACTOR)
      : Math.max(prevCap, this.perThreadCap);
    // 字节上限同步放宽：只放宽条数的话，代码块多的线程第 2~3 次翻页就顶到 512KB
    const bytesLimit = isPrepend
      ? this.perThreadBytes * PREPEND_CAP_FACTOR
      : this.perThreadBytes;

    const trimmed = this.trim(merged, cap, bytesLimit);

    // v2.4.2 · prepend 本批完全装不下（firstSeq 没前移）→ 放弃本批，并告知前端“更早的没缓存”。
    // 不这样做的话：用户点一次「加载更早」→ 本批被头部淘汰 → 游标不变 →
    // 下次点击又拉同一页，且每次白写 200 条落盘。
    if (
      isPrepend
      && prev
      && payload.messages.length > 0
      && (trimmed.kept[0]?.seq ?? 0) >= prev.firstSeq
    ) {
      const buffer: ThreadBuffer = {
        ...prev,
        hasMoreBefore: false,
        blockedBeforeSeq: prev.firstSeq,
        updatedAt: Date.now(),
      };
      this.map.delete(threadKey);
      this.map.set(threadKey, buffer);
      return {
        buffer,
        evicted: [],
        evictedThreads: this.evictOverflow(threadKey, opts.protectKey),
      };
    }

    const firstSeq = trimmed.kept[0]?.seq ?? 0;
    const lastSeq = trimmed.kept[trimmed.kept.length - 1]?.seq ?? 0;
    const blocked = prev?.blockedBeforeSeq;
    // 只有本次是“成功的 prepend”（真的装下了更早的一页）才解除降级；
    // 被新消息挤出头部导致的 firstSeq 前移不算
    const stillBlocked = !isPrepend && blocked !== undefined;
    const buffer: ThreadBuffer = {
      messages: trimmed.kept,
      bytes: trimmed.bytes,
      cap,
      firstSeq,
      lastSeq,
      // 本地还有更早的缓存时也算“还有更早”，否则沿用宿主结论；
      // 曾经因容量放弃过且尚未成功翻页时，保持“不可再加载”
      hasMoreBefore: (payload.hasMoreBefore || firstSeq > 1) && !stillBlocked,
      blockedBeforeSeq: isPrepend ? undefined : blocked,
      totalCount: Math.max(payload.totalCount, prev?.totalCount ?? 0, lastSeq),
      updatedAt: Date.now(),
    };

    // LRU：写回末尾
    this.map.delete(threadKey);
    this.map.set(threadKey, buffer);

    return {
      buffer,
      evicted: trimmed.evicted,
      evictedThreads: this.evictOverflow(threadKey, opts.protectKey),
    };
  }

  /**
   * 把落盘缓存灌回内存（重启后秒开）。
   *
   * 只在内存里**没有**该窗口时生效，避免覆盖更新的数据。
   * 同样受条数/字节约束：落盘文件可能比当前预算大（改过配置、旧版本写入）。
   *
   * 淘汰项来自落盘文件本身，**不再返回给调用方落盘**（否则同一批消息被反复追加）。
   */
  hydrate(
    threadKey: string,
    messages: readonly ThreadMessagePayload[],
    hasMoreBefore = false,
    opts: { readonly protectKey?: string } = {},
  ): HydrateResult {
    if (!messages || messages.length === 0) return { adopted: false, evictedThreads: [] };

    // v2.4.2 · 不能“已有缓冲就跳过”：打开窗口时 `load_thread_spill` 是异步文件读，
    // `get_thread_messages` 同步先回 → 缓冲一定已存在，旧实现会让缓存 **永远不生效**。
    // 按 seq 合并，且**内存优先**（incoming=内存，existing=落盘）：缓存只能补前段，
    // 不能把 DB 刚回的新内容盖回旧版本。淘汰项不回写（文件里已有）。
    const prev = this.map.get(threadKey);
    const merged = mergeBySeq(messages as ThreadMessagePayload[], prev?.messages ?? []);
    // 与 apply 对齐预算：已经翻过页的窗口不能用 512KB 把这批历史砍回去
    const bytesLimit = prev && prev.cap > this.perThreadCap
      ? this.perThreadBytes * PREPEND_CAP_FACTOR
      : this.perThreadBytes;
    const trimmed = this.trim(merged, prev?.cap ?? this.perThreadCap, bytesLimit);
    const firstSeq = trimmed.kept[0]?.seq ?? 0;
    const lastSeq = trimmed.kept[trimmed.kept.length - 1]?.seq ?? 0;

    this.map.delete(threadKey);
    this.map.set(threadKey, {
      messages: trimmed.kept,
      bytes: trimmed.bytes,
      cap: prev?.cap ?? this.perThreadCap,
      firstSeq,
      lastSeq,
      hasMoreBefore: ((prev?.hasMoreBefore ?? hasMoreBefore) || firstSeq > 1)
        && prev?.blockedBeforeSeq === undefined,
      blockedBeforeSeq: prev?.blockedBeforeSeq,
      totalCount: Math.max(prev?.totalCount ?? 0, lastSeq),
      updatedAt: Date.now(),
    });

    return { adopted: true, evictedThreads: this.evictOverflow(threadKey, opts.protectKey) };
  }

  remove(threadKey: string): void {
    this.map.delete(threadKey);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }

  /** 全部缓冲的估算字节合计（诊断/测试用） */
  get totalBytesUsed(): number {
    let n = 0;
    for (const b of this.map.values()) n += b.bytes;
    return n;
  }

  /**
   * 从头部淘汰，直到同时满足条数与字节约束，**至少保留 1 条**。
   */
  private trim(
    messages: readonly ThreadMessagePayload[],
    cap: number,
    maxBytes: number,
  ): { kept: ThreadMessagePayload[]; evicted: ThreadMessagePayload[]; bytes: number } {
    const kept = [...messages];
    const evicted: ThreadMessagePayload[] = [];
    let bytes = 0;
    for (const m of kept) bytes += estimateMessageBytes(m);

    while (kept.length > 1 && (kept.length > cap || bytes > maxBytes)) {
      const head = kept.shift()!;
      bytes -= estimateMessageBytes(head);
      evicted.push(head);
    }
    return { kept, evicted, bytes };
  }

  /**
   * 淘汰最久未用的整窗，直到窗口数与总字节都达标。
   *
   * `keepKey`（刚写入的）与 `protectKey`（当前可见窗口）永不淘汰；
   * 若只剩它们仍超预算，由 perThreadBytes 约束兜底（总预算远大于单窗口上限）。
   */
  private evictOverflow(keepKey: string, protectKey?: string): EvictedBatch[] {
    const out: EvictedBatch[] = [];
    while (this.map.size > this.maxThreads || this.totalBytesUsed > this.totalBytes) {
      const victimKey = this.pickVictim(keepKey, protectKey);
      // 用 === undefined 而不是 falsy：threadKey 为空串时 !'' 会误判成“没有窗口”
      if (victimKey === undefined) break;
      const victim = this.map.get(victimKey);
      if (!victim) {
        this.map.delete(victimKey);
        continue;
      }
      out.push({ threadKey: victimKey, messages: victim.messages });
      this.map.delete(victimKey);
    }
    return out;
  }

  /** 最久未用的窗口键（跳过刚写入的与可见窗口） */
  private pickVictim(keepKey: string, protectKey?: string): string | undefined {
    for (const key of this.map.keys()) {
      if (key === keepKey) continue;
      if (protectKey !== undefined && key === protectKey) continue;
      return key;
    }
    return undefined;
  }
}
