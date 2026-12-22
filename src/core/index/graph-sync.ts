/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * GraphIndex 同步适配（P3 接线补全）
 *
 * 背景：`GraphIndex.updateFile` 需要 `FileExtractionResult`（AST 提取产物），而
 * `IndexFileWatcher` 只认 `(relPath) => updateFile`。本模块把「读文件 → 提取 →
 * 写图」包装成 watcher 可消费的形状，并补全全量构建入口：
 *
 *   - `GraphFileSync`：增量适配。updateFile(relPath) 内部读文件 + `extractGraphData`
 *     + `GraphIndex.updateFile`，并在每次增量后做一次跨文件解析（幂等，自动补连
 *     其他文件已存在的同名符号）；文件不可读时等价删除。
 *   - `buildGraphIndex`：全量构建。按文件清单逐个提取写入，最后调用一次
 *     `resolveCrossFileCalls` 完成跨文件 callee_id 解析。
 */

import { existsSync, promises as fs, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { extractGraphData } from './graph-extractor.js';
import type { GraphIndex } from './graph-index.js';

/** 默认读文件实现（可注入便于单测） */
const defaultRead = (absPath: string): Promise<string> => fs.readFile(absPath, 'utf-8');

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !/^[a-zA-Z]:/.test(rel));
}

/**
 * 把相对 import specifier 解析为真实存在的工作区文件（含 TS/JS 的 .js→.ts /
 * 无扩展名 / index / Python .py / `__init__.py` 候选）。解析不到返回 undefined，
 * 交由 extractor 的纯路径归一兜底。
 */
export function createImportResolver(
  workspaceRoot: string,
): (fromFile: string, specifier: string) => string | undefined {
  const rootAbs = resolve(workspaceRoot);

  return (fromFile, specifier) => {
    if (!specifier.startsWith('.')) return undefined;
    const fromAbs = resolve(rootAbs, fromFile);
    const baseAbs = resolve(dirname(fromAbs), specifier);
    if (!isInside(rootAbs, baseAbs)) return undefined;

    const fromExt = extname(fromFile).toLowerCase();
    const baseExt = extname(baseAbs).toLowerCase();
    const candidates: string[] = [];
    const add = (p: string): void => {
      if (!candidates.includes(p)) candidates.push(p);
    };

    if (fromExt === '.py') {
      add(baseAbs);
      if (!baseExt) {
        add(`${baseAbs}.py`);
        add(join(baseAbs, '__init__.py'));
      }
    } else {
      // TS/JS/未知语言：精确文件 → 扩展名候选 → index 文件
      add(baseAbs);
      if (!baseExt) {
        for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '.json']) {
          add(`${baseAbs}${ext}`);
        }
        for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
          add(join(baseAbs, `index${ext}`));
        }
      } else if (['.js', '.jsx', '.mjs', '.cjs'].includes(baseExt)) {
        const stem = baseAbs.slice(0, -baseExt.length);
        for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.jsx']) add(`${stem}${ext}`);
      }
    }

    for (const candidate of candidates) {
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return toPosix(relative(rootAbs, candidate));
        }
      } catch {
        /* 单候选探测失败不影响其余候选 */
      }
    }
    return undefined;
  };
}

/**
 * 增量同步器：与 IndexFileWatcher 的 getIndex 契约对齐
 * （{ size / updateFile(relPath) / removeFile(relPath) }）。
 */
export class GraphFileSync {
  private readonly resolveImport: (fromFile: string, specifier: string) => string | undefined;

  constructor(
    private readonly graph: GraphIndex,
    private readonly workspaceRoot: string,
    private readonly readImpl: (absPath: string) => Promise<string> = defaultRead,
  ) {
    this.resolveImport = createImportResolver(workspaceRoot);
  }

  size(): number {
    return this.graph.size();
  }

  /**
   * 单文件增量更新：读文件 → AST 提取 → 写入图索引。
   * 文件已不可读（删除/移动）→ 等价 removeFile。
   */
  async updateFile(relPath: string): Promise<{ removed: number; added: number }> {
    let content: string;
    try {
      content = await this.readImpl(join(this.workspaceRoot, relPath));
    } catch {
      return this.removeFile(relPath);
    }

    const extracted = await extractGraphData(relPath, content, {
      resolveImport: this.resolveImport,
    });
    // 替换前记录旧符号名：被删/改名的符号会让其他文件的调用被置 NULL，
    // 这些调用可能因此变成“全局唯一”而可以重连，必须一并纳入定向解析。
    const previousNames = this.graph.symbolNamesForFile(relPath);
    this.graph.updateFile(extracted);
    // 增量后只解析「本文件的未解析调用」+「callee 名命中旧/新符号的调用」。
    // 旧实现每个文件都全库扫描所有 callee_id IS NULL 行，大仓初次索引是
    // O(文件数 × 未解析数)，实测把扩展宿主卡住数十秒。
    this.graph.resolveCrossFileCalls({
      filePath: relPath,
      symbolNames: [...new Set([...previousNames, ...extracted.symbols.map((s) => s.name)])],
    });
    return { removed: 0, added: extracted.symbols.length };
  }

  /** 删除某文件的所有图数据，并重解析那些原本指向其符号的调用 */
  removeFile(relPath: string): { removed: number; added: number } {
    const removedNames = this.graph.removeFileData(relPath);
    if (removedNames.length > 0) {
      // 文件删除后，其它文件中指向这些符号的调用可能重连到唯一同名定义
      this.graph.resolveCrossFileCalls({ symbolNames: removedNames });
    }
    return { removed: 0, added: 0 };
  }
}

// ─────────── 持久化图的启动对账 ───────────

const GRAPH_MANIFEST_VERSION = 1;
export interface GraphScanFile {
  relPath: string;
  mtimeMs: number;
  size: number;
}

function graphManifestPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.devseeker', 'data', 'graph-manifest.json');
}

/** 读取图 manifest；不存在/损坏/旧版本返回 null。 */
export async function readGraphManifest(
  workspaceRoot: string,
): Promise<Map<string, { mtimeMs: number; size: number }> | null> {
  try {
    const raw = await fs.readFile(graphManifestPath(workspaceRoot), 'utf-8');
    const parsed = JSON.parse(raw) as { version?: number; files?: Record<string, unknown> };
    if (parsed.version !== GRAPH_MANIFEST_VERSION || !parsed.files) return null;
    const out = new Map<string, { mtimeMs: number; size: number }>();
    for (const [rel, value] of Object.entries(parsed.files)) {
      if (!Array.isArray(value) || value.length < 2) continue;
      const [mtimeMs, size] = value as [unknown, unknown];
      if (typeof mtimeMs !== 'number' || typeof size !== 'number') continue;
      out.set(rel, { mtimeMs, size });
    }
    return out;
  } catch {
    return null;
  }
}

/** 原子写入图 manifest（文件清单 = 本次图构建/对账的代码文件全集）。 */
export async function writeGraphManifest(
  workspaceRoot: string,
  files: readonly GraphScanFile[],
): Promise<void> {
  const target = graphManifestPath(workspaceRoot);
  const payload: Record<string, [number, number]> = {};
  for (const f of files) payload[f.relPath] = [f.mtimeMs, f.size];
  await fs.mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    await fs.writeFile(tmp, JSON.stringify({ version: GRAPH_MANIFEST_VERSION, files: payload }), 'utf-8');
    await fs.rename(tmp, target);
  } catch (e) {
    await fs.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

export interface GraphReconcileResult {
  updated: number;
  removed: number;
  skipped: boolean;
  manifestMissing: boolean;
}

/**
 * 持久化图与当前工作区扫描对账：
 * - 图里有、磁盘没有 → removeFileData；
 * - 新增 / mtime+size 变化 / manifest 缺失 → 重提取；
 * - 扫描截断时保守跳过（否则会把截断外的文件误当删除）；
 * - 对账结束后写回 manifest（包括无变化时清理陈旧条目）。
 */
export async function reconcileGraphFromScan(
  graph: GraphIndex,
  workspaceRoot: string,
  scan: { files: readonly GraphScanFile[]; truncated: boolean },
  opts: BuildGraphIndexOptions = {},
): Promise<GraphReconcileResult> {
  if (scan.truncated) {
    return { updated: 0, removed: 0, skipped: true, manifestMissing: false };
  }
  const manifest = await readGraphManifest(workspaceRoot);
  const manifestMissing = manifest === null;
  const graphFiles = new Set(graph.listFiles(50_000));
  const current = new Map(scan.files.map((f) => [f.relPath, f]));
  const removed = [...graphFiles].filter((rel) => !current.has(rel));
  const changed = new Set<string>();
  for (const file of scan.files) {
    if (!graphFiles.has(file.relPath) || manifestMissing) {
      changed.add(file.relPath);
      continue;
    }
    const prev = manifest?.get(file.relPath);
    if (!prev || prev.mtimeMs !== file.mtimeMs || prev.size !== file.size) {
      changed.add(file.relPath);
    }
  }

  const sync = new GraphFileSync(graph, workspaceRoot, opts.readImpl);
  for (const rel of removed) {
    try {
      sync.removeFile(rel);
    } catch {
      /* 删除失败留待下次对账 */
    }
  }
  let updated = 0;
  for (const rel of changed) {
    try {
      await sync.updateFile(rel);
      updated++;
    } catch {
      /* 单文件读失败/已删除：跳过，不阻断其它文件 */
    }
    opts.onProgress?.(updated, changed.size);
  }
  if (removed.length > 0 || updated > 0) {
    // 增量 updateFile 已按名称定向解析；多文件同时改动后再兜底一次，修正跨文件引用。
    graph.resolveCrossFileCalls();
  }
  await writeGraphManifest(workspaceRoot, scan.files);
  return {
    updated,
    removed: removed.length,
    skipped: false,
    manifestMissing,
  };
}

export interface BuildGraphIndexOptions {
  /** 读文件实现（默认 fs.readFile） */
  readImpl?: (absPath: string) => Promise<string>;
  /** 进度回调（已处理文件数 / 总数），供上层打日志 */
  onProgress?: (done: number, total: number) => void;
}

export interface BuildGraphIndexStats {
  /** 清单内文件总数 */
  filesProcessed: number;
  /** 提取出至少一个符号的文件数 */
  filesWithSymbols: number;
  /** 构建完成后的符号总量 */
  symbols: number;
}

/**
 * 全量构建：按文件清单逐个提取写入图索引，最后做一次跨文件解析。
 * 单个文件失败（读失败/提取异常）只跳过该文件，不阻断整体构建。
 */
export async function buildGraphIndex(
  graph: GraphIndex,
  workspaceRoot: string,
  files: string[],
  opts: BuildGraphIndexOptions = {},
): Promise<BuildGraphIndexStats> {
  const readImpl = opts.readImpl ?? defaultRead;
  const resolveImport = createImportResolver(workspaceRoot);
  let filesWithSymbols = 0;
  for (let i = 0; i < files.length; i++) {
    const rel = files[i];
    try {
      const content = await readImpl(join(workspaceRoot, rel));
      const extracted = await extractGraphData(rel, content, { resolveImport });
      graph.updateFile(extracted);
      if (extracted.symbols.length > 0) filesWithSymbols++;
    } catch {
      // 单文件失败跳过（文件可能已在构建间隙被删除），不阻断整体
    }
    opts.onProgress?.(i + 1, files.length);
  }
  graph.resolveCrossFileCalls();
  return { filesProcessed: files.length, filesWithSymbols, symbols: graph.size() };
}
