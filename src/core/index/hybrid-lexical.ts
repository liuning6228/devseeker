/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M8-1 · HybridLexicalController —— 融合检索的词法分量
 *
 * 背景：`resolveEffectiveEmbedProvider` 让单一 `codebaseIndex` 在**向量档**
 * （local-bert / dashscope / ollama / openai-compatible）与 **bm25** 之间二选一。
 * 于是 BM25 只是向量不可用时的**替代**，二者从不同时参与 `FusionSearcher` 的
 * RRF 融合 —— 拿不到「语义 + 词法」混合召回的红利：
 *   - 精确标识符 / 符号名 / 罕见 token：语义向量易漂移，词法路能稳稳命中
 *   - 自然语言意图：词法路无能为力，语义路补足
 *
 * 本控制器维护一份**独立的第二 BM25 索引**，作为 `bm25` 融合源与向量主索引互补。
 *
 * 设计约束：
 *   - **不依赖 vscode API**（依赖通过构造注入，便于单测）
 *   - `isVectorPrimary()` 门控：主索引已是 bm25（无向量档）时**让路**（size=0、
 *     search 返回空），避免与 `codebase` 源重复命中、重复计入 RRF
 *   - **懒建 + 并发共享**：首个 search 触发建库，并发调用共享同一 building promise；
 *     失败清空 building 以便下次重试（不热循环，对齐 GraphIndex 的失败禁用思路）
 *   - 空库首用自动 `reindex()` 一次（对齐 KnowledgeIndex 的 W14.1 模式）
 *   - 增量：仅索引已建时转发 `updateFile/removeFile`，未建时不强制冷建
 */

import type { CodebaseIndexLike } from './codebase-index.js';
import type { SearchSource } from './fusion-searcher.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('index.hybrid-lexical');

/** watcher 消费的最小索引面（对齐 `IndexWatcherDeps.getIndex` 返回契约）。 */
export interface HybridLexicalWatcherTarget {
  size(): number;
  updateFile(relPath: string): Promise<unknown>;
  removeFile(relPath: string): unknown;
}

export interface HybridLexicalDeps {
  /**
   * 主 `codebaseIndex` 是否走向量档。返回 false 表示主索引已是 bm25，
   * 词法分量让路（避免与 codebase 源重复）。每次调用实时求值，配置切换即时生效。
   */
  isVectorPrimary(): boolean;
  /** 生产实现 = `Bm25CodebaseIndex.create`；测试可注入替身。 */
  buildIndex(): Promise<CodebaseIndexLike>;
  /**
   * 已加载非空词法索引与工作区/索引 manifest 对账。
   * 返回 reconciled/unchanged 表示已处理；skipped 表示保守跳过（例如扫描截断）。
   */
  reconcileIndex?(idx: CodebaseIndexLike): Promise<'unchanged' | 'reconciled' | 'skipped'>;
  /** 空库首用是否自动 reindex 一次（默认 true，对齐 KnowledgeIndex）。 */
  autoReindexOnEmpty?: boolean;
}

export class HybridLexicalController {
  private readonly deps: HybridLexicalDeps;
  private readonly autoReindex: boolean;
  private index: CodebaseIndexLike | undefined;
  private building: Promise<CodebaseIndexLike | undefined> | undefined;
  /** 已加载索引只对账/冷建一次，避免每次 search 都扫工作区 */
  private lifecycleChecked = false;
  /**
   * review-fix#10 · 失效纪元：invalidate() 自增。在途 build 完成时若纪元已变，
   * 不回填 index、不清 building（那属于失效之后的新一轮），杜绝旧构建污染新状态。
   */
  private epoch = 0;

  constructor(deps: HybridLexicalDeps) {
    this.deps = deps;
    this.autoReindex = deps.autoReindexOnEmpty ?? true;
  }

  /**
   * 懒建并返回词法索引实例；未就绪/让路/失败返回 undefined。
   * 并发调用共享同一 building promise，避免重复冷建。
   */
  async ensure(): Promise<CodebaseIndexLike | undefined> {
    if (!this.deps.isVectorPrimary()) return undefined;
    if (this.index) {
      await this.maybeAutoReindex(this.index);
      return this.index;
    }
    if (this.building) return this.building;

    const myEpoch = this.epoch;
    const p = (async (): Promise<CodebaseIndexLike | undefined> => {
      try {
        const idx = await this.deps.buildIndex();
        await this.maybeAutoReindex(idx);
        if (this.epoch !== myEpoch) {
          // 构建期间被 invalidate：结果作废（不回填，让新一轮按需重建）
          return undefined;
        }
        this.index = idx;
        return idx;
      } catch (e) {
        // 建库失败不缓存：清空 building 让下次调用可重试（例如首次扫描瞬时 IO 失败）
        log.warn({ err: (e as Error).message }, '[M8-1] hybrid lexical build failed; will retry on next use');
        return undefined;
      } finally {
        // 只清理属于本纪元的那次 building；invalidate 后新起的 building 不许被旧回调抹掉
        if (this.epoch === myEpoch) this.building = undefined;
      }
    })();
    this.building = p;
    return p;
  }

  /**
   * 后台预热：把冷建索引成本挪离首轮实时检索（同 warmupGraphOnce 思路）。
   * ensure() 内部已消化异常，此处仅保证不产生未处理 rejection。
   */
  warmup(): void {
    void this.ensure().catch(() => {
      /* 预热失败静默：后续 search 仍会懒触发 */
    });
  }

  /**
   * 失效当前词法索引（配置切换向量↔bm25 主档时调用）。
   * 置空后下次使用重新求值 isVectorPrimary 并按需重建；
   * epoch 自增使**在途**构建的结果作废（review-fix#10）。
   */
  invalidate(): void {
    this.epoch++;
    this.index = undefined;
    this.building = undefined;
    this.lifecycleChecked = false;
  }

  /** 注册进 FusionSearcher 的 `bm25` 融合源。 */
  asSource(): SearchSource {
    return {
      name: 'bm25',
      search: async (query: string, topK: number) => {
        const idx = await this.ensure();
        if (!idx || idx.size() === 0) return [];
        try {
          return await idx.search(query, topK);
        } catch {
          return [];
        }
      },
      // size() 反映**已建**状态：routeQuery 仅在 >0 时激活本源，故冷建成本不落在首查关键路径。
      size: () => (this.deps.isVectorPrimary() ? this.index?.size() ?? 0 : 0),
    };
  }

  /**
   * 供 `IndexFileWatcher` 的 getIndex 消费的 façade。
   * 非向量主档 → undefined（watcher 跳过）；向量主档但索引未建 → size=0，
   * `IndexFileWatcher.flush` 的空库守卫（watcher.ts `idx.size() === 0` 即返回）会跳过，
   * 不强制冷建；本 façade 内 updateFile/removeFile 也有未建兜底（双保险）。
   */
  watcherTarget(): HybridLexicalWatcherTarget | undefined {
    if (!this.deps.isVectorPrimary()) return undefined;
    return {
      size: () => this.index?.size() ?? 0,
      updateFile: async (relPath: string) => {
        if (!this.index) return { removed: 0, added: 0 };
        return this.index.updateFile(relPath);
      },
      removeFile: (relPath: string) => {
        if (!this.index) return { removed: 0, added: 0 };
        return this.index.removeFile(relPath);
      },
    };
  }

  /** 空库首用自动 reindex 一次；失败静默（下次仍可按需重试）。 */
  private async maybeAutoReindex(idx: CodebaseIndexLike): Promise<void> {
    if (this.lifecycleChecked) return;
    if (this.deps.reconcileIndex && idx.size() > 0) {
      this.lifecycleChecked = true;
      try {
        await this.deps.reconcileIndex(idx);
      } catch (e) {
        log.warn({ err: (e as Error).message }, '[M8-1] hybrid lexical reconcile failed');
      }
      return;
    }
    if (!this.autoReindex || idx.size() > 0) {
      this.lifecycleChecked = true;
      return;
    }
    try {
      await idx.reindex();
      this.lifecycleChecked = true;
    } catch (e) {
      log.warn({ err: (e as Error).message }, '[M8-1] hybrid lexical auto-reindex failed');
    }
  }
}
