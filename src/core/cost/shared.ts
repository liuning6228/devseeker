/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 共享 CostTracker 门面（A′）
 *
 * 背景：`CostTracker` 没有单例——它的全部引用原本都在 `panel.ts` 内，而面板是按需
 * 创建的。于是「面板没开时也要记账」的场景（行内补全、Wiki 摘要）拿不到实例；
 * 旧代码还得靠 `(this as any).costTracker = new CostTracker(...)` 强写 `readonly`
 * 字段来完成"异步替换实例"。
 *
 * 本模块提供一个**稳定引用**：对外永远是同一个 `CostTrackerRef`，内部指向的
 * 真实 `CostTracker` 可以被 `swap()` 换掉（例如 `initDb()` 从 InMemoryDb 切换到
 * SQLite 后重建 tracker 并回填持久化 total）。
 *
 * 使用纪律：
 * - 记账方（补全、面板）持 `getCostTrackerRef()`，不要自己 `new`；
 * - 需要替换实例时调 `swap()`，不要给字段赋值；
 * - `resetCostTrackerRefForTests()` 只给单测用（保证用例间不串状态）。
 */

import type { Pricing, ProviderId } from '../../providers/types.js';
import type { CostSink, IUsageRecord, UsageOperation } from './types.js';
import { CostTracker, type CostSummary, type CostTrackerInit, type ProviderCost, type UsageDelta } from './tracker.js';

/** 合并两组累计（同 providerId + currency 逐字段相加；不修改入参） */
export function mergeCostTotals(base: ProviderCost[], extra: ProviderCost[]): ProviderCost[] {
  const byKey = new Map<string, ProviderCost>();
  for (const entry of [...base, ...extra]) {
    const key = `${entry.providerId}|${entry.currency}`;
    const cur = byKey.get(key);
    if (!cur) {
      byKey.set(key, { ...entry });
      continue;
    }
    cur.promptTokens += entry.promptTokens;
    cur.completionTokens += entry.completionTokens;
    cur.cachedTokens += entry.cachedTokens;
    cur.cost += entry.cost;
    cur.calls += entry.calls;
  }
  for (const entry of byKey.values()) {
    entry.cost = Math.round(entry.cost * 1_000_000) / 1_000_000;
  }
  return Array.from(byKey.values());
}

/** `CostTracker` 的公开面（`panel.ts` 用到的 6 个方法全在此） */
export class CostTrackerRef {
  private cur: CostTracker;
  /** 是否已经接过持久层（sink）。只有“还没接”的那段累计才需要合并，见 `carryOver` */
  private attached = false;

  constructor(init?: CostTrackerInit) {
    this.cur = new CostTracker(init);
  }

  /** 换掉内部实例（唯一合法替换方式） */
  swap(next: CostTracker): void {
    this.cur = next;
  }

  /**
   * 用持久化回填值重建内部实例，但**继承当前累计**（否则面板一开，面板开启前的
   * 补全/Wiki 记账就从今日成本里消失：那段时间没有 sink，DB 里根本没有这些记录）。
   *
   * **只在首次接持久层时合并**：之后每次记账都会同时写进 sink，重开面板时
   * `init.base` 已包含这些增量，再叠加一次就是双计。
   *
   * 返回基准今日成本：`hydrateTodayFrom()` 会把 today 清零后按记录重算，
   * 所以调用方要在 hydrate **之后** `addToday(carried.today)` 补回。
   */
  carryOver(init: { base?: ProviderCost[]; sink?: CostSink }): { today: { CNY: number; USD: number } } {
    const carried = this.attached
      ? { total: [] as ProviderCost[], today: { CNY: 0, USD: 0 } }
      : { total: this.serializeTotal(), today: this.todayCost() };
    this.cur = new CostTracker({
      initialTotalByProvider: mergeCostTotals(init.base ?? [], carried.total),
      ...(init.sink !== undefined ? { sink: init.sink } : {}),
    });
    this.attached = true;
    return { today: carried.today };
  }

  /** 叠加今日基准（补在 `hydrateTodayFrom` 之后，见 `carryOver`） */
  addToday(delta: { CNY: number; USD: number }): void {
    this.cur.addToday(delta);
  }

  /** 只读访问当前实例（供 `serializeTotal` 之外的诊断用途；写入请走下方转发） */
  current(): CostTracker {
    return this.cur;
  }

  setSink(sink: CostSink | undefined): void {
    this.cur.setSink(sink);
  }

  record(
    providerId: ProviderId,
    usage: UsageDelta,
    pricing: Pricing,
    ctx?: { sessionId?: string; turnId?: string; operation?: UsageOperation; model?: string },
  ): ProviderCost {
    return this.cur.record(providerId, usage, pricing, ctx);
  }

  recordRaw(r: IUsageRecord): void {
    this.cur.recordRaw(r);
  }

  todayCost(): { CNY: number; USD: number } {
    return this.cur.todayCost();
  }

  async hydrateTodayFrom(records: IUsageRecord[], now?: number): Promise<void> {
    return this.cur.hydrateTodayFrom(records, now);
  }

  resetSession(): void {
    this.cur.resetSession();
  }

  serializeTotal(): ProviderCost[] {
    return this.cur.serializeTotal();
  }

  summary(): CostSummary {
    return this.cur.summary();
  }
}

let singleton: CostTrackerRef | undefined;

/** 进程级单例。首次调用时创建（内部为空的 InMemory 语义 tracker） */
export function getCostTrackerRef(): CostTrackerRef {
  singleton ??= new CostTrackerRef();
  return singleton;
}

/** 仅供单测：清空单例，避免用例间互相污染 */
export function resetCostTrackerRefForTests(): void {
  singleton = undefined;
}
