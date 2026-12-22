/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * HybridLexicalController 单测（M8-1）
 *
 * 覆盖：
 *   - 非向量主索引 → 让路（不建库、size=0、search 空、watcherTarget undefined）
 *   - 向量主索引命中 → 懒建、size>0、search 转发
 *   - 空库首用 auto-reindex（含关闭开关）
 *   - 增量 updateFile/removeFile 仅在已建后转发
 *   - 并发 ensure() 共享同一 building（buildIndex 只调一次）
 *   - 建库失败 → 返回 undefined 且下次可重试
 *   - invalidate → 下次重新求值并按需重建
 */

import { describe, it, expect, vi } from 'vitest';
import { HybridLexicalController } from '../../src/core/index/hybrid-lexical.js';
import type { CodebaseIndexLike, SearchResult, ReindexStats } from '../../src/core/index/codebase-index.js';

// ─────────── helpers ───────────

function hit(filePath: string, startLine: number, score: number): SearchResult {
  return { filePath, startLine, endLine: startLine + 5, text: `${filePath}:${startLine}`, score };
}

class FakeIndex implements CodebaseIndexLike {
  reindexCalls = 0;
  saveCalls = 0;
  updateCalls: string[] = [];
  removeCalls: string[] = [];

  constructor(private n: number, private readonly hits: SearchResult[] = []) {}

  size(): number {
    return this.n;
  }

  listIndexedFiles(): string[] {
    return [];
  }

  async search(_q: string, topK = 10): Promise<SearchResult[]> {
    if (this.n === 0) throw new Error('INDEX_NOT_READY');
    return this.hits.slice(0, topK);
  }

  async reindex(): Promise<ReindexStats> {
    this.reindexCalls++;
    this.n = Math.max(this.n, 5);
    return {} as ReindexStats;
  }

  async save(): Promise<void> {
    this.saveCalls++;
  }

  async updateFile(relPath: string): Promise<{ removed: number; added: number }> {
    this.updateCalls.push(relPath);
    return { removed: 0, added: 1 };
  }

  removeFile(relPath: string): { removed: number; added: number } {
    this.removeCalls.push(relPath);
    return { removed: 1, added: 0 };
  }
}

// ─────────── 非向量主索引让路 ───────────

describe('HybridLexicalController · 非向量主档让路', () => {
  it('isVectorPrimary=false → 不建库、size=0、search 空、watcherTarget undefined', async () => {
    const buildIndex = vi.fn(async () => new FakeIndex(5, [hit('a.ts', 1, 1)]));
    const c = new HybridLexicalController({ isVectorPrimary: () => false, buildIndex });

    const src = c.asSource();
    expect(src.name).toBe('bm25');
    expect(src.size()).toBe(0);
    await expect(src.search('q', 5)).resolves.toEqual([]);
    expect(await c.ensure()).toBeUndefined();
    expect(c.watcherTarget()).toBeUndefined();
    expect(buildIndex).not.toHaveBeenCalled();
  });
});

// ─────────── 向量主档命中 ───────────

describe('HybridLexicalController · 向量主档命中', () => {
  it('已加载非空索引只在首次 ensure 时对账一次', async () => {
    const idx = new FakeIndex(5);
    const reconcile = vi.fn(async () => 'unchanged' as const);
    const c = new HybridLexicalController({
      isVectorPrimary: () => true,
      buildIndex: async () => idx,
      reconcileIndex: reconcile,
    });
    await c.ensure();
    await c.ensure();
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(idx);
    expect(idx.reindexCalls).toBe(0);
  });

  it('懒建后 size>0 且 search 转发命中结果', async () => {
    const idx = new FakeIndex(5, [hit('a.ts', 1, 3), hit('b.ts', 2, 2)]);
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex: async () => idx });

    const src = c.asSource();
    expect(src.size()).toBe(0); // 未建前 size=0（不激活）
    const results = await src.search('a', 5);
    expect(results.map((r) => r.filePath)).toEqual(['a.ts', 'b.ts']);
    expect(src.size()).toBe(5); // 建后转正
  });

  it('search 命中内部抛错时软降级为空数组', async () => {
    // 已建但 size 归零（异常态）：search 抛 → source 捕获返回 []
    const idx = new FakeIndex(5, [hit('a.ts', 1, 3)]);
    const spy = vi.spyOn(idx, 'search').mockRejectedValue(new Error('boom'));
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex: async () => idx });
    await c.ensure();
    spy.mockRejectedValue(new Error('boom'));
    await expect(c.asSource().search('a', 5)).resolves.toEqual([]);
  });
});

// ─────────── 空库 auto-reindex ───────────

describe('HybridLexicalController · 空库首用自动 reindex', () => {
  it('默认开启：buildIndex 返回空库 → ensure 触发一次 reindex 后转正', async () => {
    const idx = new FakeIndex(0, [hit('a.ts', 1, 3)]);
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex: async () => idx });
    const got = await c.ensure();
    expect(got).toBe(idx);
    expect(idx.reindexCalls).toBe(1);
    expect(idx.size()).toBe(5);
  });

  it('关闭开关：不触发 reindex，空库 search 返回空', async () => {
    const idx = new FakeIndex(0, [hit('a.ts', 1, 3)]);
    const c = new HybridLexicalController({
      isVectorPrimary: () => true,
      buildIndex: async () => idx,
      autoReindexOnEmpty: false,
    });
    await c.ensure();
    expect(idx.reindexCalls).toBe(0);
    await expect(c.asSource().search('a', 5)).resolves.toEqual([]);
  });

  it('已非空：不重复 reindex', async () => {
    const idx = new FakeIndex(5, [hit('a.ts', 1, 3)]);
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex: async () => idx });
    await c.ensure();
    expect(idx.reindexCalls).toBe(0);
  });

  it('reindex 失败静默：ensure 仍返回实例（下次可再试）', async () => {
    const idx = new FakeIndex(0);
    vi.spyOn(idx, 'reindex').mockImplementation(async () => {
      throw new Error('reindex boom');
    });
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex: async () => idx });
    await expect(c.ensure()).resolves.toBe(idx);
    expect(idx.size()).toBe(0);
  });
});

// ─────────── 增量转发 ───────────

describe('HybridLexicalController · 增量转发', () => {
  it('未建时 façade size=0，updateFile/removeFile 不转发', () => {
    const c = new HybridLexicalController({
      isVectorPrimary: () => true,
      buildIndex: async () => new FakeIndex(5),
    });
    const t = c.watcherTarget();
    expect(t).toBeDefined();
    expect(t!.size()).toBe(0); // 未建
    expect(() => t!.removeFile('a.ts')).not.toThrow();
  });

  it('已建后转发 updateFile/removeFile', async () => {
    const idx = new FakeIndex(5);
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex: async () => idx });
    await c.ensure();
    const t = c.watcherTarget()!;
    expect(t.size()).toBe(5);
    await t.updateFile('x.ts');
    t.removeFile('y.ts');
    expect(idx.updateCalls).toEqual(['x.ts']);
    expect(idx.removeCalls).toEqual(['y.ts']);
  });
});

// ─────────── 并发共享 building ───────────

describe('HybridLexicalController · 并发共享', () => {
  it('两个并发 ensure 共享同一 building，buildIndex 只调一次', async () => {
    let resolveBuild!: (v: CodebaseIndexLike) => void;
    const buildIndex = vi.fn(
      () =>
        new Promise<CodebaseIndexLike>((resolve) => {
          resolveBuild = resolve;
        }),
    );
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex });

    const p1 = c.ensure();
    const p2 = c.ensure();
    expect(buildIndex).toHaveBeenCalledTimes(1);
    resolveBuild(new FakeIndex(7));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(r1!.size()).toBe(7);
  });
});

// ─────────── 失败重试 ───────────

describe('HybridLexicalController · 建库失败可重试', () => {
  it('buildIndex 抛错 → ensure 返回 undefined；下次重新调用 buildIndex', async () => {
    let attempt = 0;
    const okIdx = new FakeIndex(5);
    const buildIndex = vi.fn(async () => {
      attempt++;
      if (attempt === 1) throw new Error('cold fail');
      return okIdx;
    });
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex });

    expect(await c.ensure()).toBeUndefined();
    expect(buildIndex).toHaveBeenCalledTimes(1);
    expect(await c.ensure()).toBe(okIdx);
    expect(buildIndex).toHaveBeenCalledTimes(2);
  });
});

// ─────────── invalidate 重建 ───────────

describe('HybridLexicalController · invalidate', () => {
  it('invalidate 后下次 ensure 重新建库', async () => {
    const idx1 = new FakeIndex(5);
    const idx2 = new FakeIndex(9);
    let next = idx1 as FakeIndex;
    const buildIndex = vi.fn(async () => next);
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex });

    expect(await c.ensure()).toBe(idx1);
    c.invalidate();
    expect(c.asSource().size()).toBe(0); // 失效后回到未建
    next = idx2;
    expect(await c.ensure()).toBe(idx2);
    expect(buildIndex).toHaveBeenCalledTimes(2);
  });

  it('invalidate 切换到非向量主档 → 让路', async () => {
    let vector = true;
    const c = new HybridLexicalController({
      isVectorPrimary: () => vector,
      buildIndex: async () => new FakeIndex(5),
    });
    await c.ensure();
    expect(c.asSource().size()).toBe(5);
    vector = false;
    c.invalidate();
    expect(c.asSource().size()).toBe(0);
    expect(await c.ensure()).toBeUndefined();
  });

  it('review-fix#10 · 构建在途时被 invalidate：旧构建结果作废、不回填、不清新 building', async () => {
    const resolvers: Array<(v: CodebaseIndexLike) => void> = [];
    const buildIndex = vi.fn(
      () => new Promise<CodebaseIndexLike>((r) => { resolvers.push(r); }),
    );
    const c = new HybridLexicalController({ isVectorPrimary: () => true, buildIndex });

    const p1 = c.ensure(); // 第一轮在途（未 resolve）
    c.invalidate(); // epoch 自增：第一轮作废
    const idxNew = new FakeIndex(11);
    const p2 = c.ensure(); // 第二轮必须新起（旧 building 已被 invalidate 清空）
    expect(buildIndex).toHaveBeenCalledTimes(2);

    resolvers[0](new FakeIndex(3));
    expect(await p1).toBeUndefined(); // 旧轮结果不回填、不作为本次 ensure 返回值

    resolvers[1](idxNew);
    expect(await p2).toBe(idxNew);
    expect(c.asSource().size()).toBe(11); // 只有新轮被回填
    // 旧轮 finally 不得清掉新轮留下的状态：ensure 直接命中已建索引，不再触发第三次 build
    await c.ensure();
    expect(buildIndex).toHaveBeenCalledTimes(2);
  });
});
