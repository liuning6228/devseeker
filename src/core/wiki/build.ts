/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Repo Wiki · 模型构建（纯函数，无 I/O）
 *
 * 输入是**图索引的最小接口**（`WikiGraphSource`），输出 `WikiModel`。
 * 之所以不直接吃 `GraphIndex`：单测要能喂假图（50 个文件、固定热度），
 * 而 `GraphIndex` 需要真 SQLite；结构类型让 `GraphIndex` 天然满足本接口。
 *
 * 排序口径（与 repo-map.ts 一致）：**heat desc → path asc**。
 * 这里是"字节级可复现"的关键：任何 `Object.keys` 顺序或数据库返回顺序
 * 都不可依赖，所有输出都必须经过显式比较器。
 */

import type { HotSymbolRow } from '../index/graph-index.js';
import type { WikiModel, WikiModule, WikiSymbol } from './types.js';

/** 构建所需的图能力（`GraphIndex` 结构兼容） */
export interface WikiGraphSource {
  /** 符号数；0 表示图未建（直接产出空模型，不抛错） */
  size(): number;
  /** 图中出现过的文件（相对路径）。注：只含"有符号"的文件——没符号的文件对 Wiki 没信息量 */
  listFiles(limit?: number): string[];
  getHotSymbols(maxNames: number): HotSymbolRow[];
  findRelatedModules(dirPath: string): { upstream: string[]; downstream: string[] };
}

export interface BuildWikiOptions {
  /** 模块数上限，默认 40（clamp [1, 500]） */
  maxModules?: number;
  /** 单模块文件数上限，默认 30（clamp [1, 500]） */
  maxFilesPerModule?: number;
  /** 单模块符号数上限，默认 20（clamp [1, 200]） */
  maxSymbolsPerModule?: number;
  /** 参与聚合的热点符号候选上限，默认 600（clamp [20, 2000]） */
  maxHotSymbols?: number;
  /** SYMBOLS.md 的 TOP N，默认 200（clamp [1, 1000]） */
  topSymbols?: number;
  /** 生成时刻（测试注入固定值） */
  generatedAt?: number;
  /** 仓库标识（basename；空串则 OVERVIEW 不显示仓库行） */
  root?: string;
  /** 模块 path → LLM 摘要（由调用方按 `devSeeker.general.wikiLlmSummary` 决定是否提供） */
  summaries?: Readonly<Record<string, string>>;
}

const DEFAULTS = {
  maxModules: 40,
  maxFilesPerModule: 30,
  maxSymbolsPerModule: 20,
  maxHotSymbols: 600,
  topSymbols: 200,
} as const;

/**
 * `GraphIndex.listFiles()` 的硬上限（与 `graph-index.ts` 默认值一致）。
 * 返回条数命中上限意味着“可能还有文件没被列出”，必须标成 `truncated`——
 * 否则大仓会得到一份“看起来完整、实际整块模块缺失”的 Wiki。
 */
const LIST_FILES_LIMIT = 5000;

function clampInt(v: number | undefined, lo: number, hi: number, dflt: number): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 文件 → 模块 key。
 *
 * 规则（方案 §C.3.1）：`src/` 下取**一级目录**；无 `src/` 时取**顶层目录**；
 * 直接躺在根上的文件归 `.`；`src/` 下的散文件（如 `src/extension.ts`）归 `src`。
 */
export function modulePathOf(filePath: string): string {
  const p = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const seg = p.split('/').filter((s) => s.length > 0);
  if (seg.length === 0) return '.';
  if (seg[0] === 'src') return seg.length >= 3 ? `src/${seg[1]}` : 'src';
  return seg.length >= 2 ? seg[0] : '.';
}

function toWikiSymbol(r: HotSymbolRow): WikiSymbol {
  return { name: r.name, kind: String(r.kind), file: r.filePath, line: r.startLine, heat: r.heat };
}

/** 符号稳定排序：heat desc → file asc → line asc */
export function compareSymbols(a: WikiSymbol, b: WikiSymbol): number {
  return b.heat - a.heat || cmpStr(a.file, b.file) || a.line - b.line;
}

/**
 * 图 → Wiki 模型。
 *
 * 空图（`size() === 0`）返回空模型且 `truncated=false`：这不算截断，是"没东西可写"。
 */
export function buildWikiModel(graph: WikiGraphSource, opts: BuildWikiOptions = {}): WikiModel {
  const generatedAt = opts.generatedAt ?? 0;
  const root = opts.root ?? '';
  const maxModules = clampInt(opts.maxModules, 1, 500, DEFAULTS.maxModules);
  const maxFiles = clampInt(opts.maxFilesPerModule, 1, 500, DEFAULTS.maxFilesPerModule);
  const maxSymbolsPerModule = clampInt(opts.maxSymbolsPerModule, 1, 200, DEFAULTS.maxSymbolsPerModule);
  const maxHot = clampInt(opts.maxHotSymbols, 20, 2000, DEFAULTS.maxHotSymbols);
  const topN = clampInt(opts.topSymbols, 1, 1000, DEFAULTS.topSymbols);

  const empty: WikiModel = {
    generatedAt,
    root,
    modules: [],
    topSymbols: [],
    stats: { files: 0, symbols: 0, modules: 0, truncated: false },
  };
  if (!graph || graph.size() <= 0) return empty;

  // ① 文件清单：去重 + 升序（数据库返回顺序不可依赖）
  const rawFiles = graph.listFiles?.() ?? [];
  const fileListCapped = rawFiles.length >= LIST_FILES_LIMIT;
  const allFiles = Array.from(new Set(rawFiles.filter((f) => typeof f === 'string' && f.length > 0)))
    .slice()
    .sort(cmpStr);

  // ② 热点符号：图已排序，但比较器仍显式走一遍，避免上游改动影响本模块
  const hot = (graph.getHotSymbols(maxHot) ?? [])
    .filter((r) => r && typeof r.name === 'string' && typeof r.filePath === 'string')
    .map(toWikiSymbol)
    .sort(compareSymbols);

  // ③ 按模块聚合
  const filesByModule = new Map<string, string[]>();
  for (const f of allFiles) {
    const key = modulePathOf(f);
    const arr = filesByModule.get(key);
    if (arr) arr.push(f);
    else filesByModule.set(key, [f]);
  }
  const symbolsByModule = new Map<string, WikiSymbol[]>();
  for (const s of hot) {
    const key = modulePathOf(s.file);
    const arr = symbolsByModule.get(key);
    if (arr) arr.push(s);
    else symbolsByModule.set(key, [s]);
  }

  // 文件清单被 `listFiles` 的上限截断 → 一定有模块/文件没进模型，必须标注
  let truncated = fileListCapped;
  const built: WikiModule[] = [];
  for (const [path, files] of filesByModule) {
    const syms = symbolsByModule.get(path) ?? [];
    // 只有符号没有文件的模块理论不存在（符号的 file 也在 files 里），防御性跳过空模块
    if (files.length === 0 && syms.length === 0) continue;

    const filesTruncated = files.length > maxFiles;
    const symbolsTruncated = syms.length > maxSymbolsPerModule;
    if (filesTruncated || symbolsTruncated) truncated = true;

    const keptSymbols = syms.slice(0, maxSymbolsPerModule);
    const { upstream, downstream } = relateModules(graph, path);
    const mod: WikiModule = {
      path,
      files: files.slice(0, maxFiles),
      symbols: keptSymbols,
      upstream,
      downstream,
      heat: keptSymbols.reduce((n, s) => n + (Number.isFinite(s.heat) ? s.heat : 0), 0),
      filesTruncated,
      symbolsTruncated,
    };
    const summary = opts.summaries?.[path]?.trim();
    if (summary) mod.summary = summary;
    built.push(mod);
  }

  // ④ 模块排序：heat desc → path asc（稳定、可复现），再按上限裁剪
  built.sort((a, b) => b.heat - a.heat || cmpStr(a.path, b.path));
  if (built.length > maxModules) truncated = true;
  const modules = built.slice(0, maxModules);

  // ⑤ 全局 TOP 符号（SYMBOLS.md）：单模块截断留下的符号在这里仍然可见
  const topSymbols = hot.slice(0, topN);

  const fileCount = new Set(modules.flatMap((m) => m.files)).size;
  return {
    generatedAt,
    root,
    modules,
    topSymbols,
    stats: {
      files: fileCount,
      symbols: topSymbols.length,
      modules: modules.length,
      truncated,
    },
  };
}

/**
 * 某模块的上下游，上卷到模块粒度。
 *
 * 注意两点（都在方案 §C.3.3 里核实过）：
 * 1. `findRelatedModules` 返回的是**文件级**路径，这里映射成模块名并去掉自身；
 * 2. 对 `src` / `.` 这类**聚合模块**，目录前缀天然覆盖整个子树，因此其上下游是
 *    子树聚合口径（`src` 会列出几乎所有子模块）。这是已知取舍：图接口没有
 *    "只含该层文件"的查询，硬造一个会引入 N 次全表扫描。
 */
function relateModules(
  graph: WikiGraphSource,
  modulePath: string,
): { upstream: string[]; downstream: string[] } {
  // 根目录（'.'）没有可用的目录前缀语义：`findRelatedModules('')` 会把全仓都算进来
  if (modulePath === '.') return { upstream: [], downstream: [] };
  let raw: { upstream: string[]; downstream: string[] };
  try {
    raw = graph.findRelatedModules(modulePath);
  } catch {
    // 图查询失败不应拖垮整个 Wiki：该模块的上下游留空
    return { upstream: [], downstream: [] };
  }
  const toModules = (files: string[] | undefined): string[] => {
    const set = new Set<string>();
    for (const f of files ?? []) {
      if (typeof f !== 'string' || f.length === 0) continue;
      const m = modulePathOf(f);
      if (m !== modulePath) set.add(m);
    }
    return Array.from(set).sort(cmpStr);
  };
  return { upstream: toModules(raw.upstream), downstream: toModules(raw.downstream) };
}
