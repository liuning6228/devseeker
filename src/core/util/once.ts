/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M4-B4 · 幂等执行守卫（D8 修复配套）
 *
 * 场景：面板激活期需要“只触发一次”的后台预热（图索引构建、融合检索 warmup 等）。
 * 直接用 `private xxxWarmedUp = false` 分散在各处，既重复又易漏判并发重入。
 * 这里收敛为单一守卫：首次 `run()` 执行回调并返回 true，后续返回 false 且不再执行。
 *
 * 注意：守卫只保证“回调被调用一次”，不等待回调内部的异步完成；
 * 需要防重入的异步任务应自行对被 await 的 Promise 去重。
 */

/** 幂等守卫实例 */
export interface OnceRunner {
  /**
   * 首次调用执行 `fn` 并返回 `true`；此后返回 `false` 且不执行。
   * 同步语义：不关心 `fn` 内部是否启动异步任务。
   */
  run(fn: () => void): boolean;
  /** 是否已触发过（无论 `fn` 是否抛错都已置位） */
  readonly fired: boolean;
}

/** 创建一个幂等守卫 */
export function createOnce(): OnceRunner {
  let fired = false;
  return {
    run(fn: () => void): boolean {
      if (fired) return false;
      fired = true;
      fn();
      return true;
    },
    get fired(): boolean {
      return fired;
    },
  };
}
