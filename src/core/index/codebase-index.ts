/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * CodebaseIndex —— 代码库语义索引协调器（W3 批次 1）
 *
 * 职责：
 * - 串联 scanner → chunker → embedder → vector-store
 * - 提供 reindex / search / onDidChangeFile / load / save 接口
 * - 进度回调（files done / total）
 *
 * 边界：
 * - 不依赖 vscode API（便于测试）
 * - 切分使用 M4-tree-sitter AST 感知分块器（astChunkText），
 *   对 TS/JS/Py/Java/Go/Rust 做语法感知切分，其余语言回退到行滑窗
 */

import { promises as fs } from 'node:fs';
import { dirname, extname, isAbsolute, join as joinPath, relative, resolve } from 'node:path';
import {
  scanWorkspace,
  type ScannerOptions,
  type ScannedFile,
  type ScanResult,
  type FilterSample,
} from './scanner.js';
import { chunkText, chunkRecordId, type ChunkOptions, type TextChunk } from './chunker.js';
import { astChunkText } from './ast-chunker.js';
import type { Embedder } from './embedder.js';
import { SqliteVectorStore } from './sqlite-vector-store.js';
import type { VectorRecord, SearchHit } from './vector-store.js';
import { keywordRerank } from './reranker.js';
import type { Rankable } from './reranker.js';
import { AgentError, ErrorCodes } from '../errors/index.js';
import { openSqliteDatabase, defaultIndexSqlitePath } from '../storage/sqlite-db.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('index.codebase');

export interface IndexProgress {
  phase: 'scanning' | 'chunking' | 'embedding' | 'saving' | 'done';
  filesTotal: number;
  filesDone: number;
  chunksTotal: number;
  chunksDone: number;
  message?: string;
}

export interface CodebaseIndexOptions {
  workspaceRoot: string;
  embedder: Embedder;
  /** 旧 JSON 索引文件路径（用于自动迁移）；迁移完成后不再需要 */
  storePath: string;
  scanner?: ScannerOptions;
  chunker?: ChunkOptions;
  /** 进度回调 */
  onProgress?: (p: IndexProgress) => void;
  /** 重建时扫描结果快照（供 auto-indexer 用同一次扫描写 manifest，避免写完盘又变化） */
  onScan?: (scan: ScanResult) => void;
  /** 注入自定义 readFile（便于测试） */
  readFileImpl?: (absPath: string) => Promise<string>;
  /** AbortSignal 以便取消 */
  signal?: AbortSignal;
}

export interface SearchResult {
  filePath: string;
  startLine: number;
  endLine: number;
  text: string;
  score: number;
  /** 结构化元数据（AST 分块提供，可选） */
  symbol?: string;
  symbolKind?: string;
}

/**
 * W13.4-C-1 · 索引读端通用契约。
 *
 * 对 `search_codebase` 工具、后续 hybrid search / status 展示等上层抽象
 * 掩盖底层实现（向量 vs BM25）。同时：
 *   - `CodebaseIndex`（向量检索，e5-small / bge-m3-zh / DashScope）implements
 *   - `Bm25CodebaseIndex`（零模型 lexical 保底）implements
 *
 * 只暴露读端必需的三个方法；写端（reindex / updateFile / removeFile / save）
 * 见 `CodebaseIndexLike`（W13.4-C-2 新增）。
 */
export interface IndexReader {
  /** 当前索引的 chunk 数（> 0 表示索引就绪）。 */
  size(): number;
  /** 索引覆盖的文件相对路径列表（用于 UI 展示 / auto-indexer 跳过判定）。 */
  listIndexedFiles(): string[];
  /** 检索：空库必须抛 `AgentError(INDEX_NOT_READY)`。 */
  search(query: string, topK?: number, opts?: { rerank?: boolean }): Promise<SearchResult[]>;
}

/**
 * W13.4-C-2 · 可 reindex 的完整索引契约（继承读端）。
 *
 * `CodebaseIndex`（向量）和 `Bm25CodebaseIndex`（lexical）都 implements 它。
 * panel.ts 的 `codebaseIndex` 字段、`auto-indexer.runAutoReindex` 创建返回值
 * 都用本接口；上层代码对底层 provider **完全透明**。
 */
export interface CodebaseIndexLike extends IndexReader {
  reindex(): Promise<ReindexStats>;
  save(): Promise<void>;
  updateFile(relPath: string): Promise<{ removed: number; added: number }>;
  removeFile(relPath: string): { removed: number; added: number };
}

export interface ReindexStats {
  filesScanned: number;
  filesSkippedLarge: number;
  filesSkippedExt: number;
  /** 是否因 maxFiles 上限截断（上层应提示，而不是静默按部分索引运行） */
  filesTruncated?: boolean;
  chunksEmbedded: number;
  tokensUsed: number;
  durationMs: number;
  /** B-1.0.1-C · 被过滤样本（供上层在 0 files 时打诊断日志） */
  filterSamples: FilterSample[];
}

export class CodebaseIndex implements CodebaseIndexLike {
  private store: SqliteVectorStore;
  private readonly opts: CodebaseIndexOptions;
  /** 索引专用库连接（与 sessions/usage 分库），在 create() 中打开，dispose 时关闭 */
  private indexDb: import('../storage/sqlite-db.js').SqliteDatabaseLike | undefined;

  private constructor(opts: CodebaseIndexOptions, store: SqliteVectorStore, indexDb?: import('../storage/sqlite-db.js').SqliteDatabaseLike) {
    this.opts = opts;
    this.store = store;
    this.indexDb = indexDb;
  }

  /** 关闭索引专用的 SQLite 连接，释放底层文件锁（Windows 上删除前必须先调用）。 */
  dispose(): void | Promise<void> {
    if (this.indexDb) {
      const db = this.indexDb;
      this.indexDb = undefined;
      // sql.js 回退时可能返回 Promise（等待在途写盘落盘），透传给调用方
      return db.close();
    }
  }

  /**
   * 工厂：打开索引专用 SQLite 库，从其中加载向量索引。
   * 若索引库中无数据则尝试从旧 JSON 迁移。
   * 若持久化 modelId 与 embedder.modelId 不匹配，需 reindex。
   */
  static async create(opts: CodebaseIndexOptions): Promise<CodebaseIndex> {
    const indexDb = await openSqliteDatabase({ dbPath: defaultIndexSqlitePath(opts.workspaceRoot) });
    const store = await SqliteVectorStore.create({
      db: indexDb,
      dimension: opts.embedder.dimension,
      modelId: opts.embedder.modelId,
      legacyJsonPath: opts.storePath,
    });
    return new CodebaseIndex(opts, store, indexDb);
  }

  size(): number {
    return this.store.size();
  }

  listIndexedFiles(): string[] {
    return this.store.listIndexedFiles();
  }

  /**
   * 全量重建索引。
   */
  async reindex(): Promise<ReindexStats> {
    const started = Date.now();
    const readFileImpl = this.opts.readFileImpl ?? ((p) => fs.readFile(p, 'utf-8'));

    this.emit({
      phase: 'scanning',
      filesTotal: 0,
      filesDone: 0,
      chunksTotal: 0,
      chunksDone: 0,
    });

    const scan = await scanWorkspace(this.opts.workspaceRoot, this.opts.scanner);
    this.opts.onScan?.(scan);
    this.assertNotAborted();

    // 分块
    this.emit({
      phase: 'chunking',
      filesTotal: scan.files.length,
      filesDone: 0,
      chunksTotal: 0,
      chunksDone: 0,
    });

    const fileChunks: Array<{ file: ScannedFile; chunks: TextChunk[] }> = [];
    for (let i = 0; i < scan.files.length; i++) {
      const f = scan.files[i];
      this.assertNotAborted();
      let content: string;
      try {
        content = await readFileImpl(f.absPath);
      } catch {
        continue;
      }
      const chunks = await astChunkText(f.relPath, content, this.opts.chunker);
      fileChunks.push({ file: f, chunks });
      if ((i + 1) % 20 === 0 || i === scan.files.length - 1) {
        this.emit({
          phase: 'chunking',
          filesTotal: scan.files.length,
          filesDone: i + 1,
          chunksTotal: fileChunks.reduce((sum, x) => sum + x.chunks.length, 0),
          chunksDone: 0,
        });
      }
    }

    const flatChunks: TextChunk[] = fileChunks.flatMap((f) => f.chunks);

    // Embedding
    this.emit({
      phase: 'embedding',
      filesTotal: scan.files.length,
      filesDone: scan.files.length,
      chunksTotal: flatChunks.length,
      chunksDone: 0,
    });

    // 全量重建先写入 staging 表；全部 embedding 成功后再原子替换旧索引，
    // 任何一批失败/中止都不会把原有索引清空。
    this.store.beginStaging();

    let chunksDone = 0;
    let tokensUsed = 0;
    const BATCH = 25;
    try {
      for (let i = 0; i < flatChunks.length; i += BATCH) {
        this.assertNotAborted();
        const batch = flatChunks.slice(i, i + BATCH);
        // 过滤空片段（DashScope 要求 input length ∈ [1, 8192] tokens，0 长度也会 400）
        const prepared = batch
          .map((c) => ({ chunk: c, input: truncateForEmbedding(c.text) }))
          .filter((p) => p.input.length > 0);
        if (prepared.length === 0) {
          chunksDone += batch.length;
          continue;
        }
        const inputs = prepared.map((p) => p.input);
        const { vectors, totalTokens } = await this.opts.embedder.embed(inputs);
        if (totalTokens) tokensUsed += totalTokens;

        const recs: VectorRecord[] = prepared.map((p, k) => ({
          id: chunkRecordId(p.chunk),
          filePath: p.chunk.filePath,
          startLine: p.chunk.startLine,
          endLine: p.chunk.endLine,
          ...(p.chunk.symbol ? { symbol: p.chunk.symbol, symbolKind: p.chunk.symbolKind } : {}),
          vector: vectors[k],
        }));
        this.store.stageUpsert(recs);
        chunksDone += batch.length;
        this.emit({
          phase: 'embedding',
          filesTotal: scan.files.length,
          filesDone: scan.files.length,
          chunksTotal: flatChunks.length,
          chunksDone,
        });
      }
      this.store.commitStaging();
    } catch (e) {
      this.store.abortStaging();
      throw e;
    }

    // 持久化
    this.emit({
      phase: 'saving',
      filesTotal: scan.files.length,
      filesDone: scan.files.length,
      chunksTotal: flatChunks.length,
      chunksDone,
    });
    // W3b3 · SQLite 自动持久化（WAL 模式），无需手动 save
    await this.store.save();

    const stats: ReindexStats = {
      filesScanned: scan.files.length,
      filesSkippedLarge: scan.skippedLarge,
      filesSkippedExt: scan.skippedExt,
      filesTruncated: scan.truncated,
      chunksEmbedded: flatChunks.length,
      tokensUsed,
      durationMs: Date.now() - started,
      filterSamples: scan.filterSamples,
    };
    if (scan.truncated) {
      log.warn(
        { filesScanned: scan.files.length },
        'codebase-index: file scan hit maxFiles limit; index covers only a subset of workspace',
      );
    }

    this.emit({
      phase: 'done',
      filesTotal: scan.files.length,
      filesDone: scan.files.length,
      chunksTotal: flatChunks.length,
      chunksDone,
      message: `索引完成：${flatChunks.length} chunks / ${scan.files.length} files`,
    });

    return stats;
  }

  /**
   * 语义搜索。
   *
   * W11.7 · 返回前默认过一遍关键词/路径 rerank，拼高能被查询关键词
   * 直接命中的候选，缓解纯向量命中的假阳性。可通过 `rerank=false` 关闭。
   */
  async search(
    query: string,
    topK = 10,
    opts: { rerank?: boolean } = {},
  ): Promise<SearchResult[]> {
    if (this.store.size() === 0) {
      throw new AgentError({
        code: ErrorCodes.INDEX_NOT_READY,
        message: '代码库尚未建立索引，请先运行 DevSeeker: Reindex Codebase',
      });
    }
    const trimmed = query.trim();
    if (!trimmed) return [];

    const qInput = truncateForEmbedding(trimmed);
    if (!qInput) return [];
    // v1.2.0 W13.4：e5 系列模型需要对 query 加 `query: ` 前缀；其他实现（如 DashScope）忽略。
    const { vectors } = await this.opts.embedder.embed([qInput], { kind: 'query' });
    const qv = vectors[0];
    // 先取 topK*2 送入 rerank，给重排留批注空间
    const recallK = (opts.rerank ?? true) ? Math.max(topK * 2, topK) : topK;
    const hits: SearchHit[] = this.store.search(qv, recallK);
    const base: SearchResult[] = hits.map((h) => ({
      filePath: h.record.filePath,
      startLine: h.record.startLine,
      endLine: h.record.endLine,
      text: h.record.text ?? '',
      score: h.score,
      ...(h.record.symbol ? { symbol: h.record.symbol, symbolKind: h.record.symbolKind } : {}),
    }));
    // 向量库不持久化 text：检索命中后从磁盘补全，保证内部 rerank 与融合层
    // 看到的是真实代码片段而不是空字符串（否则排序只能看路径）。
    if (base.some((h) => !h.text)) {
      const readImpl = this.opts.readFileImpl ?? ((p: string) => fs.readFile(p, 'utf-8'));
      await Promise.all(base.map(async (h) => {
        if (h.text) return;
        try {
          const content = await readImpl(joinPath(this.opts.workspaceRoot, h.filePath));
          const lines = content.split(/\r?\n/);
          const start = Math.max(0, h.startLine - 1);
          const end = Math.max(start + 1, h.endLine);
          h.text = lines.slice(start, end).join('\n');
        } catch {
          /* 读盘失败保留空文本，不影响其他命中 */
        }
      }));
    }
    if (opts.rerank === false) return base.slice(0, topK);
    return keywordRerank(trimmed, base as Rankable[], { topK }) as SearchResult[];
  }

  /** SQLite 自动持久化，此方法保留为 no-op 以兼容 CodebaseIndexLike 接口 */
  async save(): Promise<void> {
    await this.store.save();
  }

  /**
   * 增量更新：单文件变更后重新索引该文件。
   * - 先删除该文件旧 chunks
   * - 重新读取、切分、嵌入、存储
   * - 最后落盘
   */
  async updateFile(relPath: string): Promise<{ removed: number; added: number }> {
    const readFileImpl = this.opts.readFileImpl ?? ((p) => fs.readFile(p, 'utf-8'));
    const absPath = joinPath(this.opts.workspaceRoot, relPath);

    let content: string;
    try {
      content = await readFileImpl(absPath);
    } catch {
      // 文件已不可读 → 当作删除处理
      return this.removeFile(relPath);
    }

    const chunks = await astChunkText(relPath, content, this.opts.chunker);
    let recs: VectorRecord[] = [];
    if (chunks.length > 0) {
      // 同批量构建逻辑：过滤空片段，避免 400
      const prepared = chunks
        .map((c) => ({ chunk: c, input: truncateForEmbedding(c.text) }))
        .filter((p) => p.input.length > 0);
      if (prepared.length > 0) {
        const inputs = prepared.map((p) => p.input);
        const { vectors } = await this.opts.embedder.embed(inputs);
        recs = prepared.map((p, k) => ({
          id: chunkRecordId(p.chunk),
          filePath: p.chunk.filePath,
          startLine: p.chunk.startLine,
          endLine: p.chunk.endLine,
          text: p.chunk.text,
          ...(p.chunk.symbol ? { symbol: p.chunk.symbol, symbolKind: p.chunk.symbolKind } : {}),
          vector: vectors[k],
        }));
      }
    }
    // embedding 成功后才替换该文件的旧 chunk；失败时旧内容仍在。
    const removed = this.store.replaceFile(relPath, recs);
    await this.save();
    return { removed, added: chunks.length };
  }

  /**
   * 删除某文件的所有 chunks 并立即落盘。
   */
  removeFile(relPath: string): { removed: number; added: number } {
    const removed = this.store.deleteByFile(relPath);
    if (removed > 0) {
      void this.save().catch(() => {
        /* swallow */
      });
    }
    return { removed, added: 0 };
  }

  private emit(p: IndexProgress): void {
    try {
      this.opts.onProgress?.(p);
    } catch {
      /* ignore */
    }
  }

  private assertNotAborted(): void {
    if (this.opts.signal?.aborted) {
      throw new AgentError({
        code: ErrorCodes.TASK_LOOP_ABORTED,
        message: '索引任务已取消',
      });
    }
  }
}

// ─────────── helpers ───────────

/**
 * DashScope text-embedding-v3：服务端要求 input length ∈ [1, 8192] tokens。
 * 经验值：
 *   - 纯英文 1 token ≈ 4 chars
 *   - 中英混合 / 中文密集 1 token ≈ 1.5–2 chars（最差情况）
 * 按最差情况反算：8192 tokens × 1.5 chars/token ≈ 12300 chars。
 * 为保留 10% 安全系数，取 8000 chars（约 4000–5500 tokens）。
 */
const MAX_EMBED_INPUT_CHARS = 8_000;

function truncateForEmbedding(s: string): string {
  // 去除前后空白；trim 后为空则返回空串，调用方用 length > 0 过滤
  const t = s.trim();
  if (!t) return '';
  if (t.length <= MAX_EMBED_INPUT_CHARS) return t;
  return t.slice(0, MAX_EMBED_INPUT_CHARS);
}

/** 导出默认索引文件相对路径（供 panel / extension 使用） */
export function defaultIndexStorePath(workspaceRoot: string): string {
  return joinPath(workspaceRoot, '.devseeker', 'codebase-index.json');
}

// ─────────── §8.15.2 · 编辑后符号引用验证 ───────────

export interface ReferenceIssue {
  /** 引用符号名 */
  symbolName: string;
  /** 引用所在的源文件 */
  sourceFile: string;
  /** 引用所在的代码行（1-based） */
  lineNumber: number;
  /** 引用类型 */
  referenceType: 'import' | 'require' | 'dynamic-import';
  /** 建议的修复候选 */
  candidates?: string[];
}

interface ImportSymbolRef {
  symbolName: string;
  lineNumber: number;
  kind: 'named' | 'default';
  modulePath: string;
}

/**
 * 从文件内容中提取静态 ES import 的命名/default 引用。
 *
 * 只处理能够确定语义的静态 import；`require` / 动态 `import()` / `import * as`
 * 不验证具体导出（避免把 CommonJS/命名空间误报成“缺导出”）。
 * 多行 import 会合并到起始行；纯副作用 import 跳过。
 */
function extractImportReferences(content: string): ImportSymbolRef[] {
  const results: ImportSymbolRef[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/^\s*import\b/.test(line)) continue;
    let statement = line;
    let j = i;
    while (
      !/\bfrom\s*['"]/.test(statement) &&
      !statement.includes(';') &&
      j < lines.length - 1 &&
      j - i < 30
    ) {
      j++;
      statement += ' ' + lines[j]!;
    }
    if (!/\bfrom\s*['"]/.test(statement)) continue;
    const match = /^\s*import\s+(?:type\s+)?([\s\S]*?)\s+from\s*['"]([^'"]+)['"]/.exec(statement);
    if (!match) continue;
    const clause = match[1]!.trim();
    const modulePath = match[2]!;
    if (!modulePath.startsWith('.')) {
      i = j;
      continue;
    }
    const lineNumber = i + 1;

    const named = /\{([\s\S]*?)\}/.exec(clause);
    if (named) {
      for (const rawPart of named[1]!.split(',')) {
        let part = rawPart.trim();
        if (!part) continue;
        part = part.replace(/^type\s+/, '');
        const [before] = part.split(/\s+as\s+/);
        const name = before?.trim() ?? '';
        if (/^[A-Za-z_$][\w$]*$/.test(name)) {
          results.push({ symbolName: name, lineNumber, kind: 'named', modulePath });
        }
      }
    }

    // default import：去掉 { ... } 与 namespace 后剩余的第一个标识符
    const defaultPart = clause
      .replace(/\{[\s\S]*?\}/g, '')
      .replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, '')
      .replace(/,/g, ' ')
      .trim();
    const first = defaultPart.split(/\s+/)[0] ?? '';
    if (/^[A-Za-z_$][\w$]*$/.test(first)) {
      results.push({ symbolName: first, lineNumber, kind: 'default', modulePath });
    }
    i = j;
  }
  return results;
}

interface TargetExports {
  names: Set<string>;
  hasDefault: boolean;
  /** 无法静态确定（CJS / export * / re-export barrel 等）→ 不做判断 */
  ambiguous: boolean;
  /** 目标文件是否存在任何可识别导出 */
  anyExport: boolean;
}

function analyzeExports(text: string): TargetExports {
  const names = new Set<string>();
  let hasDefault = /\bexport\s+default\b/.test(text);
  let anyExport = hasDefault;
  let ambiguous =
    /\bexport\s*\*\s*(?:as\s+[A-Za-z_$][\w$]*\s*)?from\b/.test(text) ||
    /\bmodule\.exports\b/.test(text) ||
    /(^|[\s;])exports\.[A-Za-z_$]/.test(text) ||
    /\bexport\s*=/.test(text);

  const declRe =
    /\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of text.matchAll(declRe)) {
    names.add(m[1]!);
    anyExport = true;
  }

  const listRe = /\bexport\s+(?:type\s+)?\{([\s\S]*?)\}(?:\s+from\s+['"][^'"]+['"])?/g;
  for (const m of text.matchAll(listRe)) {
    anyExport = true;
    for (const raw of m[1]!.split(',')) {
      let part = raw.trim();
      if (!part) continue;
      part = part.replace(/^type\s+/, '');
      const spec = /^([A-Za-z_$][\w$]*|default)(?:\s+as\s+([A-Za-z_$][\w$]*|default))?$/.exec(part);
      if (!spec) {
        ambiguous = true;
        continue;
      }
      const exported = spec[2] ?? spec[1]!;
      if (exported === 'default') hasDefault = true;
      else names.add(exported);
    }
  }

  // 出现了 export 关键字但没有任何形态被识别（如 export const { a } = ...）→ 保守跳过
  if (/\bexport\b/.test(text) && !anyExport) ambiguous = true;
  return { names, hasDefault, ambiguous, anyExport };
}

const RESOLVE_EXTS = [
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.vue', '.svelte', '.json',
];

/** 把相对 import specifier 解析到工作区内的真实文件（支持 TS 的 .js→.ts 写法与 index 文件） */
async function resolveRelativeImport(sourceAbs: string, specifier: string): Promise<string | null> {
  const clean = specifier.split(/[?#]/)[0] ?? '';
  if (!clean.startsWith('.')) return null;
  const base = resolve(dirname(sourceAbs), clean);
  const candidates: string[] = [];
  const ext = extname(base);
  if (ext) {
    candidates.push(base);
    if (['.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
      const stem = base.slice(0, -ext.length);
      for (const e of ['.ts', '.tsx', '.mts', '.cts']) candidates.push(stem + e);
    }
  } else {
    candidates.push(base);
    for (const e of RESOLVE_EXTS) candidates.push(base + e);
    for (const e of RESOLVE_EXTS) candidates.push(joinPath(base, `index${e}`));
  }
  for (const candidate of candidates) {
    try {
      const st = await fs.stat(candidate);
      if (st.isFile()) return candidate;
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * 编辑后符号引用验证（§8.15.2）。
 * 读取文件内容 → 提取静态 import → 解析相对模块目标文件 → 在目标文件中检查导出。
 *
 * 旧实现用索引搜索同名导出并要求命中文本非空：向量索引不持久化 text 时会
 * 对所有 import 系统性误报；它也不解析模块路径，无法处理 barrel/default/重定向等情况。
 * 现在改为文件系统精确解析；无法解析或目标形态不明确时跳过（宁可少报不误报）。
 *
 * @param filePath 被编辑文件的相对路径
 * @param workspaceRoot 工作区根路径
 * @param _indexReader 保留参数（兼容旧调用；当前不再使用索引文本）
 * @returns 引用问题列表（空 = 全部通过）
 */
export async function verifyReferences(
  filePath: string,
  workspaceRoot: string,
  _indexReader?: { search(query: string, topK?: number): Promise<{ filePath: string; text: string }[]> },
): Promise<ReferenceIssue[]> {
  const sourceAbs = isAbsolute(filePath) ? filePath : resolve(workspaceRoot, filePath);
  const rel = relative(workspaceRoot, sourceAbs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return [];

  let content: string;
  try {
    content = await fs.readFile(sourceAbs, 'utf-8');
  } catch {
    return []; // 文件不存在 → 跳过
  }

  const refs = extractImportReferences(content);
  if (refs.length === 0) return [];

  const issues: ReferenceIssue[] = [];
  const exportCache = new Map<string, TargetExports | null>();

  for (const ref of refs) {
    const targetAbs = await resolveRelativeImport(sourceAbs, ref.modulePath);
    if (!targetAbs) continue; // 无法解析（自定义加载器/路径别名等）→ 跳过
    if (extname(targetAbs) === '.json') continue;

    let targetExports = exportCache.get(targetAbs);
    if (targetExports === undefined) {
      try {
        const targetText = await fs.readFile(targetAbs, 'utf-8');
        targetExports = analyzeExports(targetText);
      } catch {
        targetExports = null;
      }
      exportCache.set(targetAbs, targetExports);
    }
    if (!targetExports || targetExports.ambiguous || !targetExports.anyExport) continue;

    const missing =
      ref.kind === 'default'
        ? !targetExports.hasDefault
        : !targetExports.names.has(ref.symbolName);
    if (missing) {
      issues.push({
        symbolName: ref.symbolName,
        sourceFile: rel,
        lineNumber: ref.lineNumber,
        referenceType: 'import',
      });
    }
  }

  // 去重：同一符号名只报一次
  const seen = new Set<string>();
  return issues.filter(i => {
    const key = `${i.symbolName}:${i.sourceFile}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 格式化验证结果为注入文本 */
export function formatReferenceIssues(issues: ReferenceIssue[]): string {
  const MAX_SHOW = 5;
  const lines = issues.slice(0, MAX_SHOW).map(i =>
    `Warning: \`${i.symbolName}\` is imported but no module exports it. (${i.sourceFile}:${i.lineNumber})`,
  );
  if (issues.length > MAX_SHOW) {
    lines.push(`…及 ${issues.length - MAX_SHOW} 个问题`);
  }
  return `\n\n[Edit Verification]\n${lines.join('\n')}`;
}
