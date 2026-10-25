/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-6 · 检索召回度量（hit@k / MRR）（治 C7）
 *
 * 纯函数、零依赖、可白盒测试。给定「每个查询的期望命中路径」与「检索器实际返回的
 * 排序路径」，计算业界标准的两个回归指标：
 *   - `hit@k`：前 k 条里至少命中一条期望路径的查询占比（召回覆盖）。
 *   - `MRR`  ：首个命中名次倒数的均值（排序质量，对"排得靠前"更敏感）。
 *
 * 设计边界（对齐方案 §M7-6）：
 *   - 不引入外部 rerank 模型 / 云端索引；本模块只做「给定排序 → 打分」，
 *     真正的排序来自本地向量档（e5-small / bge-small-zh / e5-base）或 BM25+graph 融合，
 *     由调用方（bench 脚本 / CI）产出后喂进来。
 *   - 路径匹配做分隔符归一（`\`→`/`）与大小写不敏感（Windows/仓库习惯），
 *     命中判定为「归一后相等」或「检索路径以期望路径为后缀」，避免因根目录前缀差异误判 miss。
 */

/** 单条召回查询夹具 */
export interface RecallQuery {
  /** 稳定 id（bench 结果按此对齐、diff 可读） */
  id: string;
  /** 自然语言查询（中文为主，验证 C7 中文召回） */
  query: string;
  /** 期望命中的一个或多个路径（任一命中即算该查询召回成功） */
  relevantPaths: string[];
}

/** 某查询的实际检索结果（排序路径列表，最优在前） */
export interface QueryRetrieval {
  /** 对应 RecallQuery.id */
  id: string;
  /** 返回路径，按相关性降序 */
  rankedPaths: string[];
}

/** 单查询打分明细 */
export interface PerQueryScore {
  id: string;
  /** 前 k 是否命中（0/1） */
  hit: 0 | 1;
  /** 首个命中名次（1-based）；全列表都没命中则 null */
  firstRank: number | null;
  /** 倒数排名 1/firstRank；没命中则 0 */
  reciprocalRank: number;
}

/** 汇总结果 */
export interface RecallSummary {
  /** 截断位次（默认 10） */
  k: number;
  /** 参与评测的查询条数 */
  n: number;
  /** hit@k（0..1，保留四位） */
  hitAtK: number;
  /** MRR（0..1，保留四位） */
  mrr: number;
  perQuery: PerQueryScore[];
}

/** 路径归一：反斜杠转正斜杠、去掉开头 ./ 与 /、统一小写 */
export function normalizePath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .toLowerCase();
}

/**
 * 命中判定：归一后相等，或检索路径以期望路径为「整段路径后缀」（`/` 边界），
 * 或期望路径以检索路径为后缀 —— 兼容「期望写到目录/文件粒度不同」的夹具。
 */
export function pathMatches(retrieved: string, relevant: string): boolean {
  const a = normalizePath(retrieved);
  const b = normalizePath(relevant);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith('/' + b) || b.endsWith('/' + a);
}

/** 首个命中名次（1-based），无命中返回 null。full=true 时不截断（用于 MRR） */
export function firstRelevantRank(
  rankedPaths: readonly string[],
  relevantPaths: readonly string[],
  limit?: number,
): number | null {
  const bound = limit === undefined ? rankedPaths.length : Math.min(limit, rankedPaths.length);
  for (let i = 0; i < bound; i++) {
    if (relevantPaths.some((r) => pathMatches(rankedPaths[i], r))) {
      return i + 1;
    }
  }
  return null;
}

function round4(x: number): number {
  return Math.round(x * 10_000) / 10_000;
}

/**
 * 评测一批查询。
 * @param queries 期望（含 relevantPaths）
 * @param retrievals 实际排序结果；按 id 关联，缺失的查询计为 0 命中
 * @param k 截断位次（默认 10）
 */
export function evaluateRecall(
  queries: readonly RecallQuery[],
  retrievals: readonly QueryRetrieval[],
  k = 10,
): RecallSummary {
  const byId = new Map(retrievals.map((r) => [r.id, r] as const));
  const perQuery: PerQueryScore[] = queries.map((q) => {
    const ranked = byId.get(q.id)?.rankedPaths ?? [];
    // hit@k：前 k 截断内是否命中
    const hitRank = firstRelevantRank(ranked, q.relevantPaths, k);
    // MRR 用全列表首个命中名次（业界口径不截断到 k；k 只影响 hit@k）
    const firstRank = firstRelevantRank(ranked, q.relevantPaths);
    return {
      id: q.id,
      hit: hitRank !== null ? 1 : 0,
      firstRank,
      reciprocalRank: firstRank === null ? 0 : 1 / firstRank,
    };
  });
  const n = perQuery.length;
  const hitAtK = n === 0 ? 0 : round4(perQuery.reduce((s, p) => s + p.hit, 0) / n);
  const mrr = n === 0 ? 0 : round4(perQuery.reduce((s, p) => s + p.reciprocalRank, 0) / n);
  return { k, n, hitAtK, mrr, perQuery };
}

/** markdown 片段（写进 docs/BENCH.md 的召回小节） */
export function formatRecallMarkdown(label: string, summary: RecallSummary): string {
  const lines = [
    `### 检索召回 · ${label}`,
    '',
    `- 查询数：${summary.n}（截断位次 k=${summary.k}）`,
    `- **hit@${summary.k}**：${(summary.hitAtK * 100).toFixed(1)}%`,
    `- **MRR**：${summary.mrr.toFixed(4)}`,
  ];
  const misses = summary.perQuery.filter((p) => p.hit === 0);
  if (misses.length > 0) {
    lines.push('', `未命中（${misses.length}）：${misses.map((m) => m.id).join(', ')}`);
  }
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────
// M8-4 · 基线 vs 候选的召回增益对比（度量 BM25+vector 相对纯语义的增益）
// ─────────────────────────────────────────────────────────────────────────

/** 两份同查询集召回结果的逐查询增益归并。 */
export interface RecallDelta {
  /** 截断位次（与两侧一致） */
  k: number;
  /** 查询数 */
  n: number;
  /** hit@k 差值（candidate - baseline，正=候选更好） */
  hitAtK: number;
  /** MRR 差值（candidate - baseline） */
  mrr: number;
  /** 首个命中名次改善的查询数（含 miss→hit） */
  improved: number;
  /** 排序退化的查询数（含 hit→miss、名次后移） */
  regressed: number;
  /** 名次不变的查询数 */
  unchanged: number;
  /** 由「前 k 未命中」变「命中」的 id */
  newlyHit: string[];
  /** 由「前 k 命中」变「未命中」的 id */
  newlyMissed: string[];
  /** 逐查询首个命中名次对比（供深挖） */
  perQuery: Array<{ id: string; baseline: number | null; candidate: number | null }>;
}

/** 首个命中名次的优劣：null（全 miss）视为最差（+∞）。返回 true 表示 b 优于 a。 */
function rankBetter(candidate: number | null, baseline: number | null): boolean {
  if (candidate === baseline) return false;
  if (candidate === null) return false; // 候选 miss，不可能优于任何
  if (baseline === null) return true; // 基线 miss、候选命中 → 改善
  return candidate < baseline; // 都命中，名次越靠前越好
}

/**
 * 对比两份召回结果（须来自同一查询集，按 id 对齐）。
 * 差值口径：hit@k / MRR 取「candidate - baseline」；逐查询按首个命中名次判改善/退化/不变。
 */
export function compareRecall(baseline: RecallSummary, candidate: RecallSummary): RecallDelta {
  const baseById = new Map(baseline.perQuery.map((p) => [p.id, p] as const));
  const candById = new Map(candidate.perQuery.map((p) => [p.id, p] as const));
  const ids = candidate.perQuery.map((p) => p.id); // 以候选集顺序为准（同源查询集）

  let improved = 0;
  let regressed = 0;
  let unchanged = 0;
  const newlyHit: string[] = [];
  const newlyMissed: string[] = [];
  const perQuery: RecallDelta['perQuery'] = [];

  for (const id of ids) {
    const b = baseById.get(id);
    const c = candById.get(id);
    const bRank = b?.firstRank ?? null;
    const cRank = c?.firstRank ?? null;
    perQuery.push({ id, baseline: bRank, candidate: cRank });
    if (bRank === cRank) unchanged++;
    else if (rankBetter(cRank, bRank)) improved++;
    else regressed++;
    const bHit = b?.hit ?? 0;
    const cHit = c?.hit ?? 0;
    if (bHit === 0 && cHit === 1) newlyHit.push(id);
    else if (bHit === 1 && cHit === 0) newlyMissed.push(id);
  }

  return {
    k: candidate.k,
    n: ids.length,
    hitAtK: round4(candidate.hitAtK - baseline.hitAtK),
    mrr: round4(candidate.mrr - baseline.mrr),
    improved,
    regressed,
    unchanged,
    newlyHit,
    newlyMissed,
    perQuery,
  };
}

/** 一步产出「基线 vs 候选」两份打分与增益对比（bench/CI 主入口）。 */
export function evaluateRecallComparison(
  queries: readonly RecallQuery[],
  baselineRetrievals: readonly QueryRetrieval[],
  candidateRetrievals: readonly QueryRetrieval[],
  k = 10,
): { baseline: RecallSummary; candidate: RecallSummary; delta: RecallDelta } {
  const baseline = evaluateRecall(queries, baselineRetrievals, k);
  const candidate = evaluateRecall(queries, candidateRetrievals, k);
  return { baseline, candidate, delta: compareRecall(baseline, candidate) };
}

function signed(x: number, digits: number): string {
  const s = x.toFixed(digits);
  return x > 0 ? `+${s}` : s;
}

/** 「基线 vs 候选」增益 markdown（写进 docs/BENCH.md，量化混合召回相对纯语义的增益）。 */
export function formatRecallComparisonMarkdown(
  baselineLabel: string,
  candidateLabel: string,
  delta: RecallDelta,
): string {
  const lines = [
    `### 检索召回增益 · 基线「${baselineLabel}」→ 候选「${candidateLabel}」`,
    '',
    `- 查询数：${delta.n}（k=${delta.k}）`,
    `- **Δhit@${delta.k}**：${signed(delta.hitAtK * 100, 1)}pp`,
    `- **ΔMRR**：${signed(delta.mrr, 4)}`,
    `- 逐查询首个命中名次：改善 ${delta.improved} / 退化 ${delta.regressed} / 不变 ${delta.unchanged}`,
  ];
  if (delta.newlyHit.length > 0) lines.push('', `新进入前 k（miss→hit，${delta.newlyHit.length}）：${delta.newlyHit.join(', ')}`);
  if (delta.newlyMissed.length > 0) lines.push('', `跌出前 k（hit→miss，${delta.newlyMissed.length}）：${delta.newlyMissed.join(', ')}`);
  return lines.join('\n');
}
