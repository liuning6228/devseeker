/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * FusionSearcher —— 多路融合搜索（P3）
 *
 * 在现有检索模块之上构建统一的融合搜索层：
 *   - CodebaseIndex（语义向量）
 *   - Bm25CodebaseIndex（BM25 词法）
 *   - GraphIndex（调用图，P2 可选）
 *
 * 融合算法采用 Reciprocal Rank Fusion (RRF)：
 *   RRF_score(d) = Σ 1 / (k + rank_i(d))    // k = 60
 *
 * 查询路由根据查询特征动态选择激活哪些搜索路：
 *   - 语义搜索（CodebaseIndex）：始终激活
 *   - BM25（Bm25CodebaseIndex）：始终激活
 *   - 图索引（GraphIndex）：包含函数名/类名模式时激活
 *
 * 设计约束：
 *   - 各路搜索并行执行
 *   - 单路失败静默降级（不影响其他路）
 *   - 无图索引时自动退化为双路融合
 */

import type { SearchResult } from './codebase-index.js';
import { extractKeywords, keywordRerank } from './reranker.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('index.fusion-searcher');

// ─────────── 公共类型 ───────────

/** 融合搜索单条结果 */
export interface FusionHit extends SearchResult {
  /** 该结果来自哪些搜索源（用于 UI 标记） */
  sources: string[];
  /** RRF 融合分数 */
  rrfScore: number;
}

/** 融合搜索完整返回 */
export interface FusionSearchResult {
  hits: FusionHit[];
  /** 实际激活的搜索源列表 */
  activeSources: string[];
  /** 各路原始命中数（诊断用） */
  sourceCounts: Record<string, number>;
}

/** 搜索源接口 —— 各路索引需实现此接口 */
export interface SearchSource {
  readonly name: string;
  search(query: string, topK: number): Promise<SearchResult[]>;
  /** 返回 > 0 表示该源就绪可用 */
  size(): number;
}

/** FusionSearcher 构造选项 */
export interface FusionSearcherOptions {
  /** RRF 常数 k，默认 60 */
  rrfK?: number;
  /** 每路搜索的候选数（比最终 topK 多一些以提高召回），默认 topK * 2 */
  perSourceMultiplier?: number;
  /**
   * M4-B1 · RRF 融合后是否再做一次本地关键词重排（默认 true）。
   * 关闭时退回“纯 RRF 排名”（便于 A/B 与回滚）。
   */
  rerank?: boolean;
  /**
   * WP-07 · 可选查询扩展器：返回额外查询变体（原查询始终保留且排在首位）。
   * 未提供时行为与旧版完全一致（零额外开销）。
   */
  queryExpander?: QueryExpander;
  /**
   * WP-07 · 可选自定义重排器：接收 RRF 融合候选并返回重排结果。
   * 提供时覆盖内置 keywordRerank（便于接入 cross-encoder / 小模型重排）。
   */
  reranker?: FusionReranker;
  /**
   * 可选文本补全器：在 RRF 融合后、rerank 前调用。
   * 向量/图源命中只有 filePath+行号时，不补全文本会让 rerank 只能看路径、
   * 系统性偏向自带 text 的 BM25。
   */
  hydrateText?: FusionTextHydrator;
}

/** 查询扩展器：返回额外查询（不包含原查询也可以，调用方会去重保留原查询首位） */
export type QueryExpander = (query: string) => Promise<readonly string[]> | readonly string[];

/** 自定义重排器：输入 RRF 候选（sources 已归一），返回重排后的 topK 结果 */
export type FusionReranker = (
  query: string,
  candidates: readonly FusionHit[],
  topK: number,
) => Promise<FusionHit[]> | FusionHit[];

/** 可选文本补全器：接收融合命中的副本，返回同序的补全结果（失败时宿主可原样返回） */
export type FusionTextHydrator = (
  hits: readonly FusionHit[],
) => Promise<readonly SearchResult[]> | readonly SearchResult[];

const MAX_QUERY_VARIANTS = 4;

/**
 * WP-07 · 确定性符号查询扩展器（零网络/零模型）。
 *
 * 仅当查询中出现显式代码标识符（驼峰/下划线/反引号/点分调用）时，
 * 追加“标识符拼接”的短查询变体，帮助 BM25/图索引精确命中；
 * 纯自然语言查询不扩展（避免额外 embedding 调用与召回噪声）。
 */
export function createSymbolQueryExpander(opts: {
  maxVariants?: number;
} = {}): QueryExpander {
  const maxVariants = Math.max(2, Math.min(MAX_QUERY_VARIANTS, opts.maxVariants ?? 3));
  return (query: string): readonly string[] => {
    const ids = extractQueryIdentifiers(query);
    if (ids.length === 0) return [];
    const symbolQuery = ids.slice(0, 4).join(' ');
    const variants: string[] = [];
    if (symbolQuery && symbolQuery.toLowerCase() !== query.trim().toLowerCase()) {
      variants.push(symbolQuery);
    }
    return variants.slice(0, maxVariants - 1);
  };
}

/** 从查询文本中提取显式代码标识符（供查询扩展与图搜索复用） */
export function extractQueryIdentifiers(query: string, limit = 8): string[] {
  const q = String(query ?? '');
  const out: string[] = [];
  const push = (raw: string): void => {
    const id = raw.trim().replace(/^[^A-Za-z_$]+|[^A-Za-z0-9_$]+$/g, '');
    if (id.length < 2) return;
    if (!out.includes(id)) out.push(id);
  };
  // 反引号包裹的标识符/路径（取末段）
  for (const m of q.matchAll(/`([^`\s]+)`/g)) {
    const token = m[1]!.split('/').pop()?.replace(/\.[A-Za-z0-9]+$/, '') ?? '';
    if (/^[A-Za-z_$][\w$]*$/.test(token)) push(token);
  }
  // 驼峰 / 下划线 / 点分成员
  for (const m of q.matchAll(/\b([A-Za-z_$][\w$]*(?:[._][A-Za-z_$][\w$]*)+)\b/g)) {
    const token = m[1]!;
    if (token.includes('.')) {
      // 文件名不是代码标识符：`src/core/foo.ts` / `package.json` 的最后一段
      // 是扩展名，若当成标识符会生成 "ts"/"json" 这样的噪声查询变体。
      if (/\.(?:[cm]?[jt]sx?|vue|svelte|json|jsonc|md|ya?ml|toml|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|scala|lua|dart|sh|ps1|css|scss|less|html)$/i.test(token)) {
        continue;
      }
      // 点分取末段（obj.method → method）；下划线标识符保留整词（read_file）
      const parts = token.split('.').filter(Boolean);
      push(parts[parts.length - 1] ?? token);
    } else {
      push(token);
    }
  }
  // camelCase / PascalCase
  for (const m of q.matchAll(/\b([a-z]+[A-Z][a-zA-Z0-9]*|[A-Z][a-z]+[A-Z][a-zA-Z0-9]*)\b/g)) {
    push(m[1]!);
  }
  // 方法调用 identifier(
  for (const m of q.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    push(m[1]!);
  }
  return out.slice(0, Math.max(1, limit));
}

// ─────────── RRF 核心算法 ───────────

/**
 * Reciprocal Rank Fusion
 *
 * 对多路搜索结果按排名融合：
 *   RRF_score(d) = Σ 1 / (k + rank_i(d))
 *
 * @param results  各路搜索结果 Map<sourceName, rankedResults>
 * @param k        RRF 常数（默认 60）
 * @returns 融合后的去重排序列表
 */
export function reciprocalRankFusion(
  results: Map<string, SearchResult[]>,
  k: number = 60,
): FusionHit[] {
  // docKey → { rrfScore, sources, bestResult }
  const aggregated = new Map<string, {
    rrfScore: number;
    sources: string[];
    result: SearchResult;
  }>();

  for (const [sourceName, ranked] of results) {
    for (let rank = 0; rank < ranked.length; rank++) {
      const doc = ranked[rank];
      const key = `${doc.filePath}:${doc.startLine}-${doc.endLine}`;

      const rrfContribution = 1.0 / (k + rank + 1); // rank 从 0 开始，+1 避免除零
      const existing = aggregated.get(key);

      if (existing) {
        existing.rrfScore += rrfContribution;
        if (!existing.sources.includes(sourceName)) {
          existing.sources.push(sourceName);
        }
        // 保留原始 score 较高的结果（用于展示）
        if (doc.score > existing.result.score) {
          existing.result = doc;
        }
      } else {
        aggregated.set(key, {
          rrfScore: rrfContribution,
          sources: [sourceName],
          result: doc,
        });
      }
    }
  }

  // 按 RRF 分数降序排列
  return Array.from(aggregated.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map(({ rrfScore, sources, result }) => ({
      ...result,
      sources,
      rrfScore,
    }));
}

// ─────────── 查询路由 ───────────

/** 查询路由决策 */
export interface RouteDecision {
  /** 激活的搜索源名称列表 */
  sources: string[];
  /** 路由原因（诊断用） */
  reasons: string[];
}

/**
 * 根据查询特征决定激活哪些搜索源
 *
 * 规则：
 *   - codebase（语义向量）：始终激活
 *   - bm25（词法搜索）：始终激活
 *   - graph（调用图）：查询包含函数名/类名模式，或包含调用关系关键词时激活
 *   - knowledge（知识库）：查询包含文档/规范/说明类关键词时激活
 */
export function routeQuery(
  query: string,
  availableSources: Map<string, SearchSource>,
): RouteDecision {
  const sources: string[] = [];
  const reasons: string[] = [];

  // 语义搜索始终激活
  if (hasReadySource(availableSources, 'codebase')) {
    sources.push('codebase');
    reasons.push('always-on');
  }

  // BM25 始终激活
  if (hasReadySource(availableSources, 'bm25')) {
    sources.push('bm25');
    reasons.push('always-on');
  }

  // 图索引：结构性查询时激活
  if (hasReadySource(availableSources, 'graph') && isStructuralQuery(query)) {
    sources.push('graph');
    reasons.push('structural-query');
  }

  // 知识库：文档/规范/说明类查询时激活
  if (hasReadySource(availableSources, 'knowledge') && isDocumentationQuery(query)) {
    sources.push('knowledge');
    reasons.push('documentation-query');
  }

  return { sources, reasons };
}

/** 检查搜索源是否就绪（存在且 size > 0） */
function hasReadySource(sources: Map<string, SearchSource>, name: string): boolean {
  const source = sources.get(name);
  return source !== undefined && source.size() > 0;
}

/**
 * 判断查询是否为结构性查询（适合激活图索引）
 *
 * 信号：
 *   - 包含 PascalCase/camelCase 标识符（函数名/类名）
 *   - 包含方法调用模式（xxx.yyy( 或 xxx( ）
 *   - 包含调用关系关键词（caller/callee/调用/依赖/引用）
 */
function isStructuralQuery(query: string): boolean {
  const q = query.trim();

  // 调用关系关键词
  const structuralKeywords = /caller|callee|调用|被调|依赖|引用|implement|interface|extends|import/i;
  if (structuralKeywords.test(q)) return true;

  // 方法调用模式：identifier.identifier( 或 identifier(
  if (/\b\w+\.\w+\s*\(/.test(q) || /\b\w+\s*\(/.test(q)) return true;

  // PascalCase 标识符（类名/接口名）
  if (/\b[A-Z][a-z]+[A-Z]\w*\b/.test(q)) return true;

  // snake_case 标识符（工具名/测试名/常量习惯，如 read_file / handle_tool_call）
  if (/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/.test(q)) return true;

  return false;
}

/**
 * 判断查询是否为文档/规范类查询（适合激活知识库）
 *
 * 信号：
 *   - 包含文档/规范/说明/指南类关键词
 *   - 包含 how to / what is / 怎么 / 规范 等询问性表述
 */
function isDocumentationQuery(query: string): boolean {
  const q = query.trim().toLowerCase();

  // 文档/规范/说明类关键词
  const docKeywords = /规范|指南|说明|文档|手册|流程|约定|标准|readme|guide|spec|documentation|convention/i;
  if (docKeywords.test(q)) return true;

  // 询问性表述（怎么做/是什么/如何）
  const questionPatterns = /怎么做|是什么|如何|怎么配置|怎么用|what is|how to|how do/i;
  if (questionPatterns.test(q)) return true;

  return false;
}

// ─────────── FusionSearcher 主类 ───────────

export class FusionSearcher {
  private readonly sources = new Map<string, SearchSource>();
  private readonly rrfK: number;
  private readonly perSourceMultiplier: number;
  private readonly rerank: boolean;
  private readonly queryExpander?: QueryExpander;
  private readonly reranker?: FusionReranker;
  private readonly hydrateText?: FusionTextHydrator;

  constructor(options: FusionSearcherOptions = {}) {
    this.rrfK = options.rrfK ?? 60;
    this.perSourceMultiplier = options.perSourceMultiplier ?? 2;
    this.rerank = options.rerank ?? true;
    this.queryExpander = options.queryExpander;
    this.reranker = options.reranker;
    this.hydrateText = options.hydrateText;
  }

  /** 注册搜索源 */
  registerSource(source: SearchSource): void {
    this.sources.set(source.name, source);
  }

  /** 移除搜索源 */
  removeSource(name: string): void {
    this.sources.delete(name);
  }

  /** 获取当前所有搜索源名称 */
  getSourceNames(): string[] {
    return Array.from(this.sources.keys());
  }

  /** 获取就绪的搜索源数量 */
  getReadySourceCount(): number {
    let count = 0;
    for (const source of this.sources.values()) {
      if (source.size() > 0) count++;
    }
    return count;
  }

  /**
   * WP-07 · 解析查询变体：原查询始终首位；扩展器异常时静默退回原查询。
   */
  private async resolveQueryVariants(query: string): Promise<string[]> {
    const base = query.trim();
    if (!base) return [];
    if (!this.queryExpander) return [base];
    try {
      const extra = await this.queryExpander(base);
      const out = [base];
      for (const candidate of extra) {
        const q = String(candidate ?? '').trim();
        if (q && !out.some((x) => x.toLowerCase() === q.toLowerCase())) out.push(q);
        if (out.length >= MAX_QUERY_VARIANTS) break;
      }
      return out;
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'queryExpander failed; fallback to original query');
      return [base];
    }
  }

  /**
   * 融合搜索
   *
   * @param query  搜索查询
   * @param topK   最终返回结果数
   * @returns 融合搜索结果
   */
  async search(query: string, topK: number = 10): Promise<FusionSearchResult> {
    if (!query.trim()) {
      return { hits: [], activeSources: [], sourceCounts: {} };
    }

    const variants = await this.resolveQueryVariants(query);
    const multiVariant = variants.length > 1;

    // 1. 每个查询变体独立路由 + 各路并行搜索
    const perSourceK = Math.max(topK, Math.ceil(topK * this.perSourceMultiplier));
    const tasks: Array<{
      sourceName: string;
      variantIndex: number;
      source: SearchSource;
      variant: string;
    }> = [];
    const activeSourceSet = new Set<string>();
    const activeSourceOrder: string[] = [];
    for (let vi = 0; vi < variants.length; vi++) {
      const variant = variants[vi]!;
      const route = routeQuery(variant, this.sources);
      for (const sourceName of route.sources) {
        const source = this.sources.get(sourceName);
        if (!source || source.size() === 0) continue;
        if (!activeSourceSet.has(sourceName)) {
          activeSourceSet.add(sourceName);
          activeSourceOrder.push(sourceName);
        }
        tasks.push({ sourceName, variantIndex: vi, source, variant });
      }
    }

    if (tasks.length === 0) {
      return { hits: [], activeSources: [], sourceCounts: {} };
    }

    const settled = await Promise.all(
      tasks.map(async (t) => {
        try {
          const results = await t.source.search(t.variant, perSourceK);
          return { ...t, results };
        } catch (e) {
          log.warn({ source: t.sourceName, err: (e as Error).message }, 'search source failed');
          return { ...t, results: [] as SearchResult[] };
        }
      }),
    );

    // 2. 构建 RRF 输入：多变体时按 source#variant 独立计票，命中多个变体自然获得更高分
    const rrfInput = new Map<string, SearchResult[]>();
    const sourceCounts: Record<string, number> = {};
    for (const { sourceName, variantIndex, results } of settled) {
      const key = multiVariant ? `${sourceName}#${variantIndex}` : sourceName;
      rrfInput.set(key, results);
      sourceCounts[sourceName] = (sourceCounts[sourceName] ?? 0) + results.length;
    }

    // 3. RRF 融合
    const fusedRaw = reciprocalRankFusion(rrfInput, this.rrfK);
    const fused: FusionHit[] = multiVariant
      ? fusedRaw.map((h) => ({
          ...h,
          sources: Array.from(new Set(h.sources.map((s) => s.split('#')[0]!))),
        }))
      : fusedRaw;

    // 3.5 补全文本（向量/图源不持久化 text；补全后 rerank 才看得到内容）
    let hydrated: FusionHit[] = fused;
    if (this.hydrateText && fused.length > 0) {
      try {
        const filled = await this.hydrateText(fused);
        if (filled.length === fused.length) {
          hydrated = fused.map((h, i) => ({ ...h, ...filled[i]! }));
        }
      } catch (e) {
        log.warn({ err: (e as Error).message }, 'hydrateText failed; rerank without text');
      }
    }

    // RRF 是融合排序的主序：rerank 以 rrfScore 为基线（而不是把 cosine 0–1、
    // BM25 >1、graph 0.5 等不可比原始分数混在一起排序）。
    const rerankInput = hydrated.map((h) => ({ ...h, score: h.rrfScore }));

    // 4. 重排：自定义 reranker 优先；否则沿用本地关键词重排 / 纯 RRF
    let hits: FusionHit[];
    if (this.reranker) {
      try {
        hits = (await this.reranker(query, rerankInput, topK)).slice(0, topK);
      } catch (e) {
        log.warn({ err: (e as Error).message }, 'custom reranker failed; fallback to keyword rerank');
        hits = this.rerank ? keywordRerank(query, rerankInput, { topK }) : rerankInput.slice(0, topK);
      }
    } else {
      hits = this.rerank
        ? keywordRerank(query, rerankInput, { topK })
        : rerankInput.slice(0, topK);
    }

    return {
      hits,
      activeSources: activeSourceOrder,
      sourceCounts,
    };
  }
}
