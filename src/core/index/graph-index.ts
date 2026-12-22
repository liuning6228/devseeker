/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * GraphIndex —— 代码图索引（P2）
 *
 * 基于 tree-sitter AST 解析，构建函数/类/模块级别的调用关系图。
 * 数据持久化到 SQLite（与 CodebaseIndex 共用 devseeker-index.sqlite）。
 *
 * 能力：
 *   - findCallers：查询某符号被谁调用（跨文件）
 *   - findCallees：查询某函数调用了哪些符号
 *   - findRelatedModules：查询模块上下游依赖
 *   - getCallChain：获取符号的 N 层调用链
 *
 * 增量更新：
 *   - updateFile：文件变更后重新解析并更新该文件的符号和调用关系
 *   - removeFile：文件删除时清理相关数据
 *
 * 防爆限制：
 *   - 最多 50,000 符号
 *   - 最多 200,000 调用关系
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type { SearchResult } from './codebase-index.js';
import type { SearchSource } from './fusion-searcher.js';
import { posix } from 'node:path';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('index.graph-index');

/** 兜底把相对 import 目标规整为工作区相对路径（extractor 已做解析，这里防御直接调用方） */
function normalizeImportTarget(fromFile: string, target: string): string {
  const clean = target.trim().replace(/\\/g, '/');
  if (!clean.startsWith('.')) return clean;
  const from = fromFile.replace(/\\/g, '/');
  const normalized = posix.normalize(posix.join(posix.dirname(from), clean));
  if (!normalized || normalized === '..' || normalized.startsWith('../') || posix.isAbsolute(normalized)) {
    return clean;
  }
  return normalized.replace(/^\.\//, '');
}

// ─────────── 类型定义 ───────────

/** 符号类型 */
export type SymbolKind = 'function' | 'class' | 'method' | 'interface';

/**
 * 原生 API 成员名黑名单（Repo Map 热度用）。
 *
 * 这些名字在任意 JS/TS 代码中会被大量原生调用（数组 push、Object.keys、
 * JSON.parse 等），而 AST 提取无法区分「原生成员调用」与「自定义方法调用」——
 * 若源码中恰好只定义了一个同名成员，全部原生调用会被误归属到它
 * （真实验证：未加黑名单时 transport.ts 的唯一 push 方法吞掉全库 1023 次
 * 数组 push 调用而霸榜）。
 *
 * 列表保持保守：只收录 JS/TS 运行时内建 API 的成员名；自定义高频名
 * （emit/run/load/render/handle/...）不在列。
 */
export const NATIVE_MEMBER_NAMES: readonly string[] = [
  // Array / String 操作
  'push', 'pop', 'shift', 'unshift', 'splice', 'slice', 'concat', 'join', 'split',
  'trim', 'trimStart', 'trimEnd', 'replace', 'replaceAll', 'includes', 'indexOf', 'lastIndexOf',
  'startsWith', 'endsWith', 'repeat', 'padStart', 'padEnd',
  'toUpperCase', 'toLowerCase', 'toLocaleLowerCase', 'toLocaleUpperCase',
  'charAt', 'charCodeAt', 'codePointAt', 'substring', 'substr', 'normalize', 'localeCompare',
  'match', 'matchAll', 'search',
  'filter', 'map', 'forEach', 'reduce', 'reduceRight', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'some', 'every', 'sort', 'reverse', 'flat', 'flatMap', 'fill', 'copyWithin', 'at',
  // Object / Map / Set / 集合
  'get', 'set', 'has', 'delete', 'clear', 'add', 'size', 'keys', 'values', 'entries',
  'from', 'of', 'isArray', 'isInteger', 'isFinite', 'isNaN',
  'assign', 'freeze', 'defineProperty', 'getOwnPropertyNames', 'getPrototypeOf', 'setPrototypeOf',
  // JSON / Math / Date
  'parse', 'stringify', 'floor', 'ceil', 'round', 'abs', 'min', 'max', 'random', 'pow', 'sqrt',
  'now', 'getTime', 'getFullYear', 'getMonth', 'getDate', 'getHours', 'getMinutes', 'getSeconds',
  'getMilliseconds', 'toISOString', 'toJSON',
  // Promise / RegExp / 其他内建
  'then', 'catch', 'finally', 'resolve', 'reject', 'all', 'allSettled', 'race', 'any',
  'test', 'exec', 'toString', 'valueOf', 'hasOwnProperty',
  // 生命周期（Node/browser 原生遍布）
  'close', 'next',
];

/** 黑名单的 SQL IN 字面量（模块加载时构建一次；常量集合无注入风险） */
const NATIVE_SQL_LIST = NATIVE_MEMBER_NAMES.map((n) => `'${n}'`).join(', ');

/** 符号引用（查询结果） */
export interface SymbolRef {
  name: string;
  kind: SymbolKind;
  filePath: string;
  startLine: number;
  endLine: number;
  scope?: string;
}

/**
 * 热度聚合行（Repo Map 数据源）：符号定义 + 被调用次数。
 * heat 仅统计 callee_id 已解析到定义的调用点（排除外部 API 噪声）。
 */
export interface HotSymbolRow {
  name: string;
  kind: SymbolKind;
  filePath: string;
  startLine: number;
  endLine: number;
  heat: number;
}

/** 调用关系记录（提取器输出） */
export interface ExtractedCall {
  calleeName: string;
  callLine: number;
  /** receiver/member 调用（obj.foo / self.run / pkg.Func）：跨文件解析需更保守 */
  member?: boolean;
}

/** 符号定义记录（提取器输出） */
export interface ExtractedSymbol {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  calls: ExtractedCall[];
}

/** import 记录（提取器输出） */
export interface ExtractedImport {
  targetFile: string;
  symbols: string[];
}

/** 文件提取结果（graph-extractor 输出） */
export interface FileExtractionResult {
  filePath: string;
  symbols: ExtractedSymbol[];
  imports: ExtractedImport[];
}

/** 调用链节点 */
export interface CallChainNode {
  symbol: SymbolRef;
  callees: CallChainNode[];
}

/**
 * M3-I · 把一个 callee 名展开为候选符号名（从最具体到最宽泛）。
 *
 * 提取器对不同语言的返回值形态不一致：
 * - TS/JS：`extractMemberName` 已取末段（`a.b()` → `b`）
 * - Python `attribute`：`obj.method`
 * - Go `selector_expression`：`pkg.Func`
 * - Rust `field_expression`：`self.foo`
 * 而 `graph_symbols.name` 只存声明名（`method` / `Func` / `foo`），
 * “名字不匹配”就是旧版 `resolved=0` 的根因。
 */
export function normalizeCalleeCandidates(raw: string): string[] {
  const out: string[] = [];
  const push = (s: string): void => {
    const t = s.trim();
    if (t.length > 0 && !out.includes(t)) out.push(t);
  };
  push(raw);
  const lastDot = raw.lastIndexOf('.');
  if (lastDot >= 0) push(raw.slice(lastDot + 1));
  const lastColon = raw.lastIndexOf('::');
  if (lastColon >= 0) push(raw.slice(lastColon + 2));
  const lastHash = raw.lastIndexOf('#');
  if (lastHash >= 0) push(raw.slice(lastHash + 1));
  return out;
}

/** 单条未解析调用（含调用者所在文件，用于“同文件优先”） */
interface UnresolvedCallRow {
  rowid: number;
  callee_name: string;
  caller_file: string | null;
  is_member?: number;
}

// 测试路径过滤谓词（GLOB 大小写敏感，与仓库小写约定一致）：
// tests/ · test/ · 任意层级的 tests|test|__tests__ 目录 · *.test.* · *.spec.*
// 注：GLOB 中 _ 不是通配符（与 LIKE 的区别），无需转义。
function notTestFilePredicate(col: string): string {
  return [
    `${col} NOT GLOB 'tests/*'`,
    `${col} NOT GLOB 'test/*'`,
    `${col} NOT GLOB '*/tests/*'`,
    `${col} NOT GLOB '*/test/*'`,
    `${col} NOT GLOB '__tests__/*'`,
    `${col} NOT GLOB '*/__tests__/*'`,
    `${col} NOT GLOB '*.test.*'`,
    `${col} NOT GLOB '*.spec.*'`,
  ].join(' AND ');
}

/** 图索引配置 */
export interface GraphIndexOptions {
  /** 最大符号数 */
  maxSymbols?: number;
  /** 最大调用关系数 */
  maxCalls?: number;
}

// ─────────── Schema ───────────

const GRAPH_SCHEMA = /* sql */ `
CREATE TABLE IF NOT EXISTS graph_symbols (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  file_path  TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line   INTEGER NOT NULL,
  scope      TEXT,
  UNIQUE(file_path, name, start_line)
);

CREATE TABLE IF NOT EXISTS graph_calls (
  caller_id   INTEGER NOT NULL REFERENCES graph_symbols(id),
  callee_name TEXT NOT NULL,
  callee_id   INTEGER,
  call_line   INTEGER NOT NULL,
  is_member   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS graph_imports (
  source_file TEXT NOT NULL,
  target_file TEXT NOT NULL,
  symbols     TEXT
);

CREATE INDEX IF NOT EXISTS idx_graph_sym_name ON graph_symbols(name);
CREATE INDEX IF NOT EXISTS idx_graph_sym_file ON graph_symbols(file_path);
CREATE INDEX IF NOT EXISTS idx_graph_calls_caller ON graph_calls(caller_id);
CREATE INDEX IF NOT EXISTS idx_graph_calls_callee ON graph_calls(callee_id);
CREATE INDEX IF NOT EXISTS idx_graph_calls_callee_name ON graph_calls(callee_name);
CREATE INDEX IF NOT EXISTS idx_graph_imports_source ON graph_imports(source_file);
`;

// ─────────── 常量 ───────────

const DEFAULT_MAX_SYMBOLS = 50_000;
const DEFAULT_MAX_CALLS = 200_000;

// ─────────── GraphIndex ───────────

export class GraphIndex {
  private readonly db: SqliteDatabaseLike;
  private readonly maxSymbols: number;
  private readonly maxCalls: number;
  private _size = -1;

  private constructor(db: SqliteDatabaseLike, opts: GraphIndexOptions = {}) {
    this.db = db;
    this.maxSymbols = opts.maxSymbols ?? DEFAULT_MAX_SYMBOLS;
    this.maxCalls = opts.maxCalls ?? DEFAULT_MAX_CALLS;
  }

  /**
   * 工厂：初始化 schema 并加载统计信息
   */
  static create(db: SqliteDatabaseLike, opts: GraphIndexOptions = {}): GraphIndex {
    db.exec(GRAPH_SCHEMA);
    // 老图库迁移：补 is_member 列（失败代表已存在）。
    try {
      db.exec('ALTER TABLE graph_calls ADD COLUMN is_member INTEGER NOT NULL DEFAULT 0');
    } catch {
      /* column already exists */
    }
    const idx = new GraphIndex(db, opts);
    idx.refreshSize();
    return idx;
  }

  /** 当前符号数（> 0 表示索引就绪） */
  size(): number {
    return Math.max(0, this._size);
  }

  /** 从数据库刷新统计 */
  private refreshSize(): void {
    try {
      const row = this.db.prepare('SELECT COUNT(*) as cnt FROM graph_symbols').get() as
        | { cnt: number }
        | undefined;
      this._size = row?.cnt ?? 0;
    } catch {
      this._size = 0;
    }
  }

  // ─────────── 写入 ───────────

  /**
   * 更新单个文件的图数据（增量）
   *
   * 1. 删除该文件的旧符号和调用关系
   * 2. 插入新提取的符号和调用关系
   * 3. 刷新统计
   */
  updateFile(result: FileExtractionResult): void {
    const { filePath, symbols, imports } = result;

    // 防爆检查：替换文件应先扣除旧符号/旧调用，否则达到上限后更新会永远被跳过。
    const oldSymbolRow = this.db.prepare(
      'SELECT COUNT(*) AS cnt FROM graph_symbols WHERE file_path = ?',
    ).get(filePath) as { cnt: number } | undefined;
    const oldSymbolCount = oldSymbolRow?.cnt ?? 0;
    const oldCallRow = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM graph_calls c
       JOIN graph_symbols s ON s.id = c.caller_id
       WHERE s.file_path = ?`,
    ).get(filePath) as { cnt: number } | undefined;
    const oldCallCount = oldCallRow?.cnt ?? 0;
    const globalCallRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM graph_calls')
      .get() as { cnt: number } | undefined;
    const globalCallCount = globalCallRow?.cnt ?? 0;
    const newCallCount = symbols.reduce((sum, s) => sum + s.calls.length, 0);

    if (this._size - oldSymbolCount + symbols.length > this.maxSymbols) {
      log.warn(
        { filePath, count: symbols.length, oldCount: oldSymbolCount, max: this.maxSymbols },
        'symbol limit exceeded, skipping',
      );
      return;
    }
    if (globalCallCount - oldCallCount + newCallCount > this.maxCalls) {
      log.warn(
        { filePath, calls: newCallCount, max: this.maxCalls },
        'call limit exceeded, skipping',
      );
      return;
    }

    this.db.exec('BEGIN');
    try {
    // 删除旧数据
    this.removeFileData(filePath);

    // 插入新符号
    const insertSymbol = this.db.prepare(
      `INSERT INTO graph_symbols (name, kind, file_path, start_line, end_line, scope)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );

    const insertCall = this.db.prepare(
      `INSERT INTO graph_calls (caller_id, callee_name, callee_id, call_line, is_member)
       VALUES (?, ?, ?, ?, ?)`,
    );

    const insertImport = this.db.prepare(
      `INSERT INTO graph_imports (source_file, target_file, symbols)
       VALUES (?, ?, ?)`,
    );

    // 查询刚插入的符号 id（兼容 sql.js 不支持 lastInsertRowid）
    const findSymbolId = this.db.prepare(
      'SELECT id FROM graph_symbols WHERE file_path = ? AND name = ? AND start_line = ?',
    );

    // 名称 → 本文件内的定义 id 列表。先插入全部符号再插调用边，
    // 这样前向引用（定义在调用之后）也能连上；同名多定义保持 NULL（歧义），
    // 交给 resolveCrossFileCalls / findCallers 的保守策略，不按“最后一个插入”误连。
    const idsByName = new Map<string, number[]>();
    const inserted: Array<{ sym: ExtractedSymbol; id: number }> = [];

    for (const sym of symbols) {
      const scope = this.extractScope(filePath);
      insertSymbol.run(sym.name, sym.kind, filePath, sym.startLine, sym.endLine, scope);

      // 查询刚插入的 id
      const row = findSymbolId.get(filePath, sym.name, sym.startLine) as { id: number } | undefined;
      const symId = row?.id ?? 0;
      if (symId > 0) {
        const ids = idsByName.get(sym.name);
        if (ids) ids.push(symId);
        else idsByName.set(sym.name, [symId]);
        inserted.push({ sym, id: symId });
      }
    }

    // 仅当本文件内该名称唯一时才直接连；同名歧义保留 NULL
    for (const { sym, id } of inserted) {
      for (const call of sym.calls) {
        const ids = idsByName.get(call.calleeName);
        const calleeId = ids && ids.length === 1 ? ids[0]! : null;
        insertCall.run(id, call.calleeName, calleeId, call.callLine, call.member ? 1 : 0);
      }
    }

    // 插入 import 关系（即使文件没有符号，纯 import / re-export 也要有依赖边）
    for (const imp of imports) {
      insertImport.run(filePath, normalizeImportTarget(filePath, imp.targetFile), JSON.stringify(imp.symbols));
    }

    this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* best effort */ }
      this.refreshSize();
      throw e;
    }
    this.refreshSize();
  }

  /** 查询某文件当前定义的符号名（去重）；用于删除/替换后的定向重解析 */
  symbolNamesForFile(filePath: string): string[] {
    const rows = this.db.prepare(
      'SELECT DISTINCT name FROM graph_symbols WHERE file_path = ?',
    ).all(filePath) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /** 查询单个文件内定义的全部符号（按行号升序） */
  findSymbolsByFile(filePath: string, limit = 80): SymbolRef[] {
    const capped = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db.prepare(
      `SELECT name, kind, file_path, start_line, end_line, scope
       FROM graph_symbols WHERE file_path = ?
       ORDER BY start_line ASC LIMIT ?`,
    ).all(filePath, capped) as Array<{
      name: string; kind: string; file_path: string;
      start_line: number; end_line: number; scope: string | null;
    }>;
    return rows.map((r) => ({
      name: r.name,
      kind: r.kind as SymbolKind,
      filePath: r.file_path,
      startLine: r.start_line,
      endLine: r.end_line,
      scope: r.scope ?? undefined,
    }));
  }

  /** 删除单个文件的所有图数据，返回被删除的符号名（供调用方做定向重解析） */
  removeFileData(filePath: string): string[] {
    // 先查出该文件的所有符号 id 与名字
    const rows = this.db.prepare(
      'SELECT id, name FROM graph_symbols WHERE file_path = ?',
    ).all(filePath) as Array<{ id: number; name: string }>;

    if (rows.length > 0) {
      const ids = rows.map(r => r.id);
      const placeholders = ids.map(() => '?').join(',');

      // 删除相关调用关系
      this.db.prepare(
        `DELETE FROM graph_calls WHERE caller_id IN (${placeholders})`,
      ).run(...ids);

      // 清除其他文件中指向这些符号的 callee_id
      this.db.prepare(
        `UPDATE graph_calls SET callee_id = NULL WHERE callee_id IN (${placeholders})`,
      ).run(...ids);
    }

    // 删除符号
    this.db.prepare('DELETE FROM graph_symbols WHERE file_path = ?').run(filePath);

    // 删除 import
    this.db.prepare('DELETE FROM graph_imports WHERE source_file = ?').run(filePath);

    this.refreshSize();
    return [...new Set(rows.map((r) => r.name))];
  }

  /**
   * 跨文件解析：尝试将 callee_name 解析为 callee_id
   *
   * 解析策略（M3-I 重写，修正旧版 `unresolved=92, resolved=0`）：
   * 1. 名字归一化：按点/`::`/`#` 拆分，从最具体候选逐级回退；
   * 2. **同文件优先**：先在调用者自身文件里找，命中即连（跨模块同名方法不互污染）；
   * 3. 全库唯一才解析：`name` 命中 ≥ 2 个不同符号时视为歧义，保持 NULL——
   *    旧版 `LIMIT 1` 会把所有 `parse()` 之类调用全都连到同一个符号，
   *    使 `<repo_map>` 热度榜失真；宁缺勿错。
   *
   * 应在所有文件 updateFile 完成后调用一次（graph-sync 已保证）。
   *
   * `filter` 用于增量同步：只解析「本次文件内的未解析调用」+「callee 名命中本次新增符号
   * 的调用」。全量扫描在万级未解析行 × 每次文件变更下是 O(文件数 × 未解析数)，
   * 大仓初次索引时会把扩展宿主长时间钉死（实测单次 7k+ SQL 往返）。
   */
  resolveCrossFileCalls(filter?: {
    filePath?: string;
    symbolNames?: readonly string[];
  }): void {
    const baseSql =
      `SELECT c.rowid AS rowid, c.callee_name AS callee_name, c.is_member AS is_member,
              s.file_path AS caller_file
         FROM graph_calls c
         LEFT JOIN graph_symbols s ON s.id = c.caller_id
        WHERE c.callee_id IS NULL`;
    const hasFile = typeof filter?.filePath === 'string' && filter.filePath.length > 0;
    const names = filter?.symbolNames ?? [];

    // 名称集合变化（新增同名定义/删除/改名）时，旧的已解析边必须重新判定：
    // 仅查询 callee_id IS NULL 会让“曾经唯一、现在歧义”的调用继续指向旧定义。
    if (names.length > 0) {
      const resetCalls = this.db.prepare(
        'UPDATE graph_calls SET callee_id = NULL WHERE callee_name = ? AND callee_id IS NOT NULL',
      );
      for (const name of new Set(names)) resetCalls.run(name);
    }

    let unresolved: UnresolvedCallRow[];
    if (!hasFile && names.length === 0) {
      unresolved = this.db.prepare(baseSql).all() as UnresolvedCallRow[];
    } else {
      // rowid 去重：同一行可能同时命中「调用者文件」与「新增符号名」
      const dedup = new Map<number, UnresolvedCallRow>();
      if (hasFile) {
        const rows = this.db.prepare(`${baseSql} AND s.file_path = ?`)
          .all(filter!.filePath) as UnresolvedCallRow[];
        for (const r of rows) dedup.set(r.rowid, r);
      }
      // SQLite 变量上限约 999：按 400 分块
      for (let i = 0; i < names.length; i += 400) {
        const chunk = names.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = this.db.prepare(`${baseSql} AND c.callee_name IN (${placeholders})`)
          .all(...chunk) as UnresolvedCallRow[];
        for (const r of rows) dedup.set(r.rowid, r);
      }
      unresolved = [...dedup.values()];
    }

    if (unresolved.length === 0) return;

    const selSameFile = this.db.prepare(
      'SELECT id FROM graph_symbols WHERE name = ? AND file_path = ? LIMIT 2',
    );
    const selGlobalNonTest = this.db.prepare(
      `SELECT id FROM graph_symbols WHERE name = ? AND ${notTestFilePredicate('file_path')} LIMIT 2`,
    );
    const selGlobalAny = this.db.prepare(
      'SELECT id FROM graph_symbols WHERE name = ? LIMIT 2',
    );
    const updateCall = this.db.prepare(
      'UPDATE graph_calls SET callee_id = ? WHERE rowid = ?',
    );
    const selImports = this.db.prepare(
      'SELECT target_file, symbols FROM graph_imports WHERE source_file = ?',
    );

    // 候选名 → 符号 id（null = 歧义或不存在）。缓存避免上万条调用重复打 SQL。
    const sameFileCache = new Map<string, number | null>();
    const globalCache = new Map<string, number | null>();
    const importCache = new Map<string, Array<{ target: string; symbols: Set<string> }>>();
    const importsOf = (file: string): Array<{ target: string; symbols: Set<string> }> => {
      let list = importCache.get(file);
      if (!list) {
        const rows = selImports.all(file) as Array<{ target_file: string; symbols: string }>;
        list = rows.map((r) => {
          let symbols: string[] = [];
          try {
            const parsed = JSON.parse(r.symbols) as unknown;
            if (Array.isArray(parsed)) symbols = parsed.filter((s): s is string => typeof s === 'string');
          } catch {
            /* 坏 symbols 忽略 */
          }
          return { target: r.target_file, symbols: new Set(symbols) };
        });
        importCache.set(file, list);
      }
      return list;
    };
    const resolveImported = (
      callerFile: string,
      candidate: string,
    ): { id?: number; ambiguous?: boolean } => {
      const ids = new Set<number>();
      for (const imp of importsOf(callerFile)) {
        if (!imp.symbols.has(candidate)) continue;
        const rows = selSameFile.all(candidate, imp.target) as Array<{ id: number }>;
        if (rows.length > 1) return { ambiguous: true };
        if (rows.length === 1) ids.add(rows[0]!.id);
      }
      if (ids.size === 1) return { id: [...ids][0] };
      if (ids.size > 1) return { ambiguous: true };
      return {};
    };

    let resolved = 0;
    let resolvedSameFile = 0;
    let resolvedImported = 0;
    let ambiguous = 0;

    for (const row of unresolved) {
      const callerFile = row.caller_file ?? '';
      let hit: number | undefined;
      let importBlocked = false;

      for (const candidate of normalizeCalleeCandidates(row.callee_name)) {
        if (callerFile) {
          const key = `${callerFile}\u0000${candidate}`;
          let cached = sameFileCache.get(key);
          if (cached === undefined) {
            const rows = selSameFile.all(candidate, callerFile) as Array<{ id: number }>;
            cached = rows.length === 1 ? rows[0]!.id : null;
            sameFileCache.set(key, cached);
          }
          if (cached !== null) {
            hit = cached;
            resolvedSameFile++;
            break;
          }
        }

        // 显式 `import { name }` 可以消歧；member call（obj.foo）的 receiver 未知，
        // 不参与 import 推断，避免把 JSON.parse 之类误连到本地 import 的 parse。
        if (callerFile && !row.is_member) {
          const imported = resolveImported(callerFile, candidate);
          if (imported.id !== undefined) {
            hit = imported.id;
            resolvedImported++;
            break;
          }
          if (imported.ambiguous) {
            ambiguous++;
            importBlocked = true;
            break;
          }
        }

        let cachedGlobal = globalCache.get(candidate);
        if (cachedGlobal === undefined) {
          // 唯一性判定只统计**非测试**定义：测试文件里的同名 helper 不应把
          // 真实实现变成“歧义项”（否则 repo_map 直接丢掉这个符号）。
          const nonTestRows = selGlobalNonTest.all(candidate) as Array<{ id: number }>;
          if (nonTestRows.length > 1) {
            ambiguous++;
            cachedGlobal = null;
          } else if (nonTestRows.length === 1) {
            cachedGlobal = nonTestRows[0]!.id;
          } else {
            const anyRows = selGlobalAny.all(candidate) as Array<{ id: number }>;
            cachedGlobal = anyRows.length === 1 ? anyRows[0]!.id : null;
            if (anyRows.length > 1) ambiguous++;
          }
          globalCache.set(candidate, cachedGlobal);
        }
        if (cachedGlobal !== null) {
          hit = cachedGlobal;
          break;
        }
      }

      if (hit !== undefined) {
        updateCall.run(hit, row.rowid);
        resolved++;
      }
      if (importBlocked) continue;
    }

    log.info(
      { unresolved: unresolved.length, resolved, resolvedSameFile, resolvedImported, ambiguous },
      'cross-file resolution done',
    );
  }

  // ─────────── 查询 ───────────

  /** 按符号名查询定义（大小写不敏感，按行号升序） */
  findSymbolsByName(name: string, limit = 20): SymbolRef[] {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db.prepare(
      `SELECT name, kind, file_path, start_line, end_line, scope
       FROM graph_symbols
       WHERE LOWER(name) = LOWER(?)
       ORDER BY file_path ASC, start_line ASC
       LIMIT ?`,
    ).all(name, capped) as Array<{
      name: string; kind: string; file_path: string;
      start_line: number; end_line: number; scope: string | null;
    }>;
    return rows.map((r) => ({
      name: r.name,
      kind: r.kind as SymbolKind,
      filePath: r.file_path,
      startLine: r.start_line,
      endLine: r.end_line,
      scope: r.scope ?? undefined,
    }));
  }

  /**
   * 查询某符号被哪些函数调用（callers）。
   *
   * `filePath` 是**被调符号定义所在文件**（不是 caller 过滤）：
   * - 只返回解析到该文件内同名定义的调用（callee_id 命中）；
   * - 若该名称全库唯一，则未解析的调用（callee_id IS NULL）也可保守计入
   *   （通常是还没跑 resolveCrossFileCalls 的测试/增量中间态）；
   * - 同名多定义时未解析调用保持歧义，不猜目标（宁缺勿错）。
   */
  findCallers(symbolName: string, filePath?: string): SymbolRef[] {
    let sql: string;
    let params: unknown[];

    if (filePath) {
      const targetRows = this.db.prepare(
        'SELECT id FROM graph_symbols WHERE name = ? AND file_path = ?',
      ).all(symbolName, filePath) as Array<{ id: number }>;
      if (targetRows.length === 0) return [];

      const targetIds = targetRows.map((r) => r.id);
      const placeholders = targetIds.map(() => '?').join(',');
      const nameRows = this.db.prepare(
        'SELECT COUNT(*) AS cnt FROM graph_symbols WHERE name = ?',
      ).get(symbolName) as { cnt: number } | undefined;
      const uniqueName = (nameRows?.cnt ?? 0) === 1;

      sql = `
        SELECT DISTINCT s.name, s.kind, s.file_path, s.start_line, s.end_line, s.scope
        FROM graph_calls c
        JOIN graph_symbols s ON s.id = c.caller_id
        WHERE c.callee_id IN (${placeholders})${uniqueName ? ' OR (c.callee_id IS NULL AND c.callee_name = ?)' : ''}
        LIMIT 50
      `;
      params = uniqueName ? [...targetIds, symbolName] : targetIds;
    } else {
      sql = `
        SELECT DISTINCT s.name, s.kind, s.file_path, s.start_line, s.end_line, s.scope
        FROM graph_calls c
        JOIN graph_symbols s ON s.id = c.caller_id
        WHERE c.callee_name = ?
        LIMIT 50
      `;
      params = [symbolName];
    }

    const rows = this.db.prepare(sql).all(...params) as Array<{
      name: string; kind: string; file_path: string;
      start_line: number; end_line: number; scope: string | null;
    }>;

    return rows.map(r => ({
      name: r.name,
      kind: r.kind as SymbolKind,
      filePath: r.file_path,
      startLine: r.start_line,
      endLine: r.end_line,
      scope: r.scope ?? undefined,
    }));
  }

  /** 查询某函数调用了哪些符号（callees） */
  findCallees(symbolName: string, filePath?: string): SymbolRef[] {
    let sql: string;
    let params: unknown[];

    if (filePath) {
      sql = `
        SELECT c.callee_name, c.callee_id
        FROM graph_calls c
        JOIN graph_symbols s ON s.id = c.caller_id
        WHERE s.name = ? AND s.file_path = ?
      `;
      params = [symbolName, filePath];
    } else {
      sql = `
        SELECT c.callee_name, c.callee_id
        FROM graph_calls c
        JOIN graph_symbols s ON s.id = c.caller_id
        WHERE s.name = ?
      `;
      params = [symbolName];
    }

    const rows = this.db.prepare(sql).all(...params) as Array<{
      callee_name: string; callee_id: number | null;
    }>;

    // 去重：同一 callee_name 可能有多条记录
    const seen = new Set<string>();
    const results: SymbolRef[] = [];

    for (const row of rows) {
      if (seen.has(row.callee_name)) continue;
      seen.add(row.callee_name);

      if (row.callee_id) {
        const sym = this.db.prepare(
          'SELECT name, kind, file_path, start_line, end_line, scope FROM graph_symbols WHERE id = ?',
        ).get(row.callee_id) as {
          name: string; kind: string; file_path: string;
          start_line: number; end_line: number; scope: string | null;
        } | undefined;
        if (sym) {
          results.push({
            name: sym.name,
            kind: sym.kind as SymbolKind,
            filePath: sym.file_path,
            startLine: sym.start_line,
            endLine: sym.end_line,
            scope: sym.scope ?? undefined,
          });
          continue;
        }
      }

      // callee_id 为空或查不到 → 按名字保守查找：唯一名才返回定义；
      // 同名多定义视为歧义（与 resolveCrossFileCalls 同策略），不猜具体文件。
      type CalleeDefRow = {
        name: string; kind: string; file_path: string;
        start_line: number; end_line: number; scope: string | null;
      };
      let candidates = this.db.prepare(
        `SELECT name, kind, file_path, start_line, end_line, scope
         FROM graph_symbols
         WHERE name = ? AND ${notTestFilePredicate('file_path')}
         LIMIT 2`,
      ).all(row.callee_name) as CalleeDefRow[];
      if (candidates.length === 0) {
        candidates = this.db.prepare(
          'SELECT name, kind, file_path, start_line, end_line, scope FROM graph_symbols WHERE name = ? LIMIT 2',
        ).all(row.callee_name) as CalleeDefRow[];
      }
      const resolved = candidates.length === 1 ? candidates[0] : undefined;

      if (resolved) {
        results.push({
          name: resolved.name,
          kind: resolved.kind as SymbolKind,
          filePath: resolved.file_path,
          startLine: resolved.start_line,
          endLine: resolved.end_line,
          scope: resolved.scope ?? undefined,
        });
      } else {
        // 完全未解析 → 外部调用
        results.push({
          name: row.callee_name,
          kind: 'function',
          filePath: '<external>',
          startLine: 0,
          endLine: 0,
        });
      }
    }

    return results;
  }

  /** 查询某模块的上下游依赖 */
  findRelatedModules(dirPath: string): { upstream: string[]; downstream: string[] } {
    // 前缀必须带尾随 `/`：生产调用方传的是 `dirOf(...)`（不带斜杠，hit-expansion.ts:118-122），
    // 裸 `LIKE 'src/core/index%'` 会把 `src/core/index-any/` 一并吞掉。
    // 根目录（'' / '/'）保持空前缀，否则会把所有文件排除在外。
    const normalized = dirPath.replace(/\\/g, '/').replace(/\/+$/, '');
    const prefix = normalized === '' ? '' : `${normalized}/`;

    // downstream：该目录下的文件 import 了哪些外部文件
    const downRows = this.db.prepare(
      `SELECT DISTINCT target_file FROM graph_imports WHERE source_file LIKE ?`,
    ).all(`${prefix}%`) as Array<{ target_file: string }>;

    // upstream：哪些外部文件 import 了该目录下的文件
    const upRows = this.db.prepare(
      `SELECT DISTINCT source_file FROM graph_imports WHERE target_file LIKE ?`,
    ).all(`${prefix}%`) as Array<{ source_file: string }>;

    return {
      upstream: upRows.map(r => r.source_file),
      downstream: downRows.map(r => r.target_file),
    };
  }

  /**
   * 列出图中出现过的文件（相对路径，升序）。
   *
   * 用途：Repo Wiki 需要"文件 → 模块"的分组来源，而图里没有单独的文件表
   * （只有 graph_symbols / graph_calls / graph_imports）。取 `DISTINCT file_path`
   * 即可，不必也不该去扫磁盘。纯 import / re-export 文件虽然没有符号，
   * 但有依赖边，同样属于模块文件，需一并列出。
   *
   * 升序排序保证同数据多次生成的产物字节一致（Wiki 的增量依赖这一点）。
   * 异常时返回空数组（调用方软失败）。
   */
  listFiles(limit: number = 5000): string[] {
    const capped = Math.max(1, Math.min(50_000, Math.floor(limit) || 1));
    try {
      const rows = this.db.prepare(
        `SELECT file_path FROM (
           SELECT file_path FROM graph_symbols
           UNION
           SELECT source_file AS file_path FROM graph_imports
         )
         ORDER BY file_path ASC LIMIT ?`,
      ).all(capped) as Array<{ file_path: string }>;
      return rows.map((r) => r.file_path);
    } catch {
      return [];
    }
  }

  /**
   * 热度聚合（Repo Map 数据源）：按被调用次数返回符号定义行。
   *
   * 热度语义（真实验证后修正）：**代码内部复用度**——只统计
   * 「全库唯一名符号」被「非测试文件」调用的次数。三道闸门的原因：
   *   1. 唯一名约束：同名多定义符号（get/set/push/fail/execute 等常见名）
   *      的计数被跨文件合并后会膨胀成“名字出现频率”而非“符号重要性”
   *      （真实验证：未加约束时热度榜被 sqlite-db.get/push/fail 霸榜，
   *      真正核心文件全部落榜）；唯一名符号的调用归属无歧义，热度可信。
   *   2. 非测试过滤：tests/ 下的 mock （push/execute 等）与用例反复调用
   *      不反映程序主干，全部排除（caller 侧影响计数；定义侧也过滤，
   *      避免同名测试定义占榜；唯一性判定只看非测试定义）。
   *   3. 原生成员名黑名单（NATIVE_MEMBER_NAMES）：AST 无法区分原生成员调用
   *      与自定义同名方法，单定义时会吞掉全库原生调用（push 1023 验证）。
   *
   * 两段式查询（子查询限名额 + JOIN 定义表）避免同名 JOIN 行数爆炸；
   * 仅统计 callee_id 已解析到定义的调用——未解析的外部调用
   * （console.log / 库函数等）天然不出现在 graph_symbols 中，不会污染热度。
   *
   * 返回排序：heat desc → file_path asc → start_line asc（稳定输出，
   * 保证同数据多次渲染字节级恒等）。异常时返回空数组（调用方软失败）。
   */
  getHotSymbols(maxNames: number = 300): HotSymbolRow[] {
    const limit = Math.max(1, Math.min(1000, Math.floor(maxNames) || 1));
    const notTest = notTestFilePredicate;
    try {
      const rows = this.db.prepare(
        /* sql */ `
        SELECT h.name AS name, h.heat AS heat, s.kind AS kind,
               s.file_path AS file_path, s.start_line AS start_line, s.end_line AS end_line
        FROM (
          SELECT c.callee_name AS name, COUNT(*) AS heat
          FROM graph_calls c
          JOIN graph_symbols caller_s ON caller_s.id = c.caller_id
          WHERE c.callee_id IS NOT NULL
            AND ${notTest('caller_s.file_path')}
            AND c.callee_name NOT IN (${NATIVE_SQL_LIST})
            AND c.callee_name IN (
              SELECT s2.name FROM graph_symbols s2
              WHERE ${notTest('s2.file_path')}
              GROUP BY s2.name
              HAVING COUNT(*) = 1
            )
          GROUP BY c.callee_name
          ORDER BY heat DESC, c.callee_name ASC
          LIMIT ?
        ) h
        JOIN graph_symbols s ON s.name = h.name
        WHERE ${notTest('s.file_path')}
      `,
      ).all(limit) as Array<{
        name: string; heat: number; kind: string;
        file_path: string; start_line: number; end_line: number;
      }>;

      const out: HotSymbolRow[] = rows.map((r) => ({
        name: r.name,
        kind: r.kind as SymbolKind,
        filePath: r.file_path,
        startLine: r.start_line,
        endLine: r.end_line,
        heat: r.heat,
      }));
      out.sort(
        (a, b) =>
          b.heat - a.heat ||
          (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0) ||
          a.startLine - b.startLine,
      );
      // 防爆：定义行数上限（唯一名最多每名 1 行，此处为保险）
      return out.slice(0, 2000);
    } catch {
      return [];
    }
  }

  /** 无调用热度时的 Repo Map 兜底：列出非测试文件里的符号定义（heat=0）。 */
  getAllSymbols(limit: number = 1000): HotSymbolRow[] {
    const capped = Math.max(1, Math.min(5000, Math.floor(limit) || 1));
    try {
      const rows = this.db.prepare(
        `SELECT name, kind, file_path, start_line, end_line
         FROM graph_symbols
         WHERE ${notTestFilePredicate('file_path')}
         ORDER BY file_path ASC, start_line ASC
         LIMIT ?`,
      ).all(capped) as Array<{
        name: string; kind: string; file_path: string;
        start_line: number; end_line: number;
      }>;
      return rows.map((r) => ({
        name: r.name,
        kind: r.kind as SymbolKind,
        filePath: r.file_path,
        startLine: r.start_line,
        endLine: r.end_line,
        heat: 0,
      }));
    } catch {
      return [];
    }
  }

  /**
   * 按路径查询符号（Repo Map focus 路径模式用）。三种匹配语义（OR）：
   *   1. 前缀匹配：`prefix%`（"src/core/" → 该目录；"src/a.ts" → 该文件）
   *   2. 文件名段匹配：`%/prefix`（"panel.ts" → 任意目录下的该文件）
   *   3. 目录段匹配：`%/prefix/%`（"core" → 任意深度的该目录）
   * 覆盖 LLM 的多种输入形态（完整相对路径 / 裸文件名 / 裸目录名）。
   * prefix 中的 LIKE 通配符（% _ \）会被转义；空 prefix 返回空数组。
   */
  findSymbolsByPathPrefix(prefix: string, limit: number = 200): SymbolRef[] {
    const clean = prefix.trim();
    if (!clean) return [];
    const capped = Math.max(1, Math.min(500, Math.floor(limit) || 1));
    const escaped = clean.replace(/[\\%_]/g, (m) => `\\${m}`);
    try {
      const rows = this.db.prepare(
        `SELECT name, kind, file_path, start_line, end_line, scope
         FROM graph_symbols
         WHERE file_path LIKE ? ESCAPE '\\'
            OR file_path LIKE ? ESCAPE '\\'
            OR file_path LIKE ? ESCAPE '\\'
         ORDER BY file_path ASC, start_line ASC
         LIMIT ?`,
      ).all(`${escaped}%`, `%/${escaped}`, `%/${escaped}/%`, capped) as Array<{
        name: string; kind: string; file_path: string;
        start_line: number; end_line: number; scope: string | null;
      }>;

      return rows.map((r) => ({
        name: r.name,
        kind: r.kind as SymbolKind,
        filePath: r.file_path,
        startLine: r.start_line,
        endLine: r.end_line,
        scope: r.scope ?? undefined,
      }));
    } catch {
      return [];
    }
  }

  /** 获取符号的 N 层调用链（递归） */
  getCallChain(symbolName: string, depth: number = 2): CallChainNode[] {
    const visited = new Set<string>();
    return this.buildCallChain(symbolName, depth, visited);
  }

  private buildCallChain(symbolName: string, depth: number, visited: Set<string>): CallChainNode[] {
    if (depth <= 0 || visited.has(symbolName)) return [];
    visited.add(symbolName);

    // 查找该符号的定义
    const symbols = this.db.prepare(
      'SELECT id, name, kind, file_path, start_line, end_line, scope FROM graph_symbols WHERE name = ? LIMIT 5',
    ).all(symbolName) as Array<{
      id: number; name: string; kind: string; file_path: string;
      start_line: number; end_line: number; scope: string | null;
    }>;

    const results: CallChainNode[] = [];
    for (const sym of symbols) {
      const callees = this.findCallees(sym.name, sym.file_path);
      const calleeNodes: CallChainNode[] = [];
      for (const callee of callees) {
        if (callee.filePath === '<external>') continue;
        const subChain = this.buildCallChain(callee.name, depth - 1, visited);
        calleeNodes.push(...subChain);
      }

      results.push({
        symbol: {
          name: sym.name,
          kind: sym.kind as SymbolKind,
          filePath: sym.file_path,
          startLine: sym.start_line,
          endLine: sym.end_line,
          scope: sym.scope ?? undefined,
        },
        callees: calleeNodes,
      });
    }

    visited.delete(symbolName);
    return results;
  }

  // ─────────── 辅助 ───────────

  /** 从文件路径提取模块 scope（目录部分） */
  private extractScope(filePath: string): string {
    const lastSlash = filePath.lastIndexOf('/');
    return lastSlash > 0 ? filePath.substring(0, lastSlash) : '';
  }
}

// ─────────── 搜索源适配器 ───────────

/**
 * 将 GraphIndex 适配为 FusionSearcher 的 SearchSource 接口。
 *
 * 搜索策略：从查询中提取标识符（驼峰/PascalCase/点分调用），
 * 对每个标识符查询 findCallers + findCallees，合并为 SearchResult。
 */
export class GraphSearchSource implements SearchSource {
  readonly name = 'graph';

  constructor(private readonly graph: GraphIndex) {}

  size(): number {
    return this.graph.size();
  }

  async search(query: string, topK: number): Promise<SearchResult[]> {
    if (this.graph.size() === 0) return [];

    // 从查询中提取标识符
    const identifiers = extractIdentifiers(query);
    if (identifiers.length === 0) return [];

    const seen = new Set<string>();
    const results: SearchResult[] = [];

    for (const id of identifiers) {
      // 查找定义 + callers + callees（定义命中让"这个函数在哪"类查询也能命中图源）
      const defs = this.graph.findSymbolsByName(id, topK);
      // filePath 参数现在表示“被调符号定义所在文件”：有定义时按定义文件收窄，
      // 避免同名符号跨文件把 callers/callees 混在一起；无定义时退回全库名称查询。
      const callers = defs.length > 0
        ? defs.flatMap((def) => this.graph.findCallers(id, def.filePath))
        : this.graph.findCallers(id);
      const callees = defs.length > 0
        ? defs.flatMap((def) => this.graph.findCallees(id, def.filePath))
        : this.graph.findCallees(id);

      for (const ref of [...defs, ...callers, ...callees]) {
        if (ref.filePath === '<external>') continue;
        const key = `${ref.filePath}:${ref.startLine}`;
        if (seen.has(key)) continue;
        seen.add(key);

        results.push({
          filePath: ref.filePath,
          startLine: ref.startLine,
          endLine: ref.endLine,
          text: '', // 由 search_codebase 工具填充原文
          score: 0.5, // 图索引的分数固定为中间值，由 RRF 融合决定最终排序
        });

        if (results.length >= topK) break;
      }
      if (results.length >= topK) break;
    }

    return results;
  }
}

/** 常见代码/配置文件扩展名：不能仅因点分命中就当作标识符（如 package.json → json） */
const FILE_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'json', 'jsonc', 'md', 'mdx', 'py', 'pyi', 'go', 'rs', 'java', 'kt', 'kts',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'swift', 'm', 'mm', 'rb', 'php',
  'scala', 'lua', 'dart', 'vue', 'svelte', 'html', 'htm', 'css', 'scss', 'sass',
  'less', 'yml', 'yaml', 'toml', 'xml', 'sql', 'sh', 'bash', 'zsh', 'ps1',
  'lock', 'txt', 'log', 'env', 'ini', 'cfg', 'conf',
]);

/**
 * 从查询文本中提取可能的标识符。
 *
 * 语义与 `fusion-searcher.extractQueryIdentifiers` 对齐（WP-07）：
 * - snake_case 保留整词，不拆成通用词；
 * - 点分成员只取末段（obj.method → method）；
 * - 文件名/路径里的扩展名（src/a.ts / package.json）不当作标识符；
 * - 反引号包裹的路径取 basename 并去扩展名；方法调用 identifier( 仍保留。
 */
export function extractIdentifiers(query: string): string[] {
  const q = String(query ?? '');
  const ids: string[] = [];
  const push = (raw: string | undefined): void => {
    if (!raw) return;
    const name = raw.trim();
    if (name.length <= 1) return;
    if (!ids.includes(name)) ids.push(name);
  };

  // 反引号包裹的标识符/路径（取末段并去扩展名）
  for (const m of q.matchAll(/`([^`\s]+)`/g)) {
    const token = m[1]!.split('/').pop()?.replace(/\.[A-Za-z0-9]+$/, '') ?? '';
    if (/^[A-Za-z_$][\w$]*$/.test(token)) push(token);
  }

  // 驼峰 / 下划线 / 点分成员
  for (const m of q.matchAll(/\b([A-Za-z_$][\w$]*(?:[._][A-Za-z_$][\w$]*)+)\b/g)) {
    const token = m[1]!;
    const end = (m.index ?? 0) + token.length;
    const followedByCall = /^\s*\(/.test(q.slice(end));
    if (token.includes('.')) {
      const parts = token.split('.').filter(Boolean);
      const last = parts[parts.length - 1] ?? token;
      // 文件名（package.json / src/a.ts）不是标识符；但 response.json() 是方法调用，保留末段
      if (FILE_EXTENSIONS.has(last.toLowerCase()) && !followedByCall) continue;
      push(last);
    } else {
      // snake_case 保留整词（与 fusion-searcher 的 WP-07 复核一致）
      push(token);
    }
  }

  // camelCase / PascalCase
  for (const m of q.matchAll(/\b([a-z]+[A-Z][a-zA-Z0-9]*|[A-Z][a-z]+[A-Z][a-zA-Z0-9]*)\b/g)) {
    push(m[1]!);
  }

  // 方法调用模式：identifier(
  for (const m of q.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) push(m[1]!);

  return ids.slice(0, 8); // 最多取 8 个标识符
}
