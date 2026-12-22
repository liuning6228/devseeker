/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * B-P1-16 · SQLite 统一连接管理（DESIGN §M16.6）
 *
 * v1.8.3 · 从 sql.js 回退到 better-sqlite3（原生 C 模块）
 * ─────────────────────────────────────────────────────
 * 根因：sql.js（WASM SQLite）是纯内存数据库，DELETE 不归还 WASM 堆，
 *      导致 devseeker.sqlite 文件持续膨胀到几百 MB；搜索时全表反序列化
 *      BLOB→JS number[] 打爆 Extension Host 堆内存。
 *
 * better-sqlite3 是原生 C 模块，数据在 SQLite 页缓存中由 C 层管理，
 * 不会向 JS 堆膨胀。搜索时 cosine 距离在 C 层计算，只返回 top-K 结果。
 *
 * 回退策略：
 * - 优先加载 better-sqlite3（同步 API，磁盘原生）
 * - better-sqlite3 不可用（.node ABI 不匹配等）→ 宿主内置 node:sqlite（同 ABI，无需外部 binding）
 * - 两者都不可用 → sql.js（WASM）。仅当原生模块不可用或库文件确为损坏时才允许；
 *   锁/权限/未知错误不回写 sql.js，避免内存快照覆盖真实数据
 * - sql.js 也失败时，fallback 到 InMemoryDb（仅保证面板不崩溃）
 *
 * 核心差异（vs sql.js）：
 * - sync API（原生后端同步；openSqliteDatabase 接口仍为 async）
 * - 支持 WAL 模式
 * - 支持 PRAGMA key = value 语法
 * - lastInsertRowid 正确返回
 * - 不需要 export() 写盘——数据实时落盘
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import BetterSqlite3, { type Database as BSqliteDb, type Statement as BSqliteStmt } from 'better-sqlite3';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('sqlite.db');

// ─────────── 公共接口（与 better-sqlite3 时代完全兼容） ───────────

/** 兼容 SQLite 的最小接口（便于单测 stub） */
export interface SqliteDatabaseLike {
  /** 存储后端标识；用于判断跨进程/跨窗口能力。 */
  readonly backend?: 'better-sqlite3' | 'node:sqlite' | 'sql.js' | 'memory';
  /** 是否支持多进程安全并发（sql.js 会整库回写，不能跨进程）。 */
  readonly crossProcessSafe?: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStmtLike;
  /**
   * 关闭连接。sql.js 回退路径在有在途异步写盘时返回 Promise：
   * 调用方（deactivate / closeAll）应 await，确保最终快照落盘后再退出。
   */
  close(): void | Promise<void>;
  pragma(q: string): unknown;
}

export interface SqliteStmtLike {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
}

/** 当前最新 schema 版本；每次新增迁移递增。 */
export const CURRENT_SCHEMA_VERSION = 18;

// ─────────── better-sqlite3 包装层 ───────────

/**
 * better-sqlite3 的 Database 包装为 SqliteDatabaseLike。
 *
 * better-sqlite3 是原生 C 模块，数据直接落磁盘页缓存（由 SQLite 内核管理），
 * 不会像 sql.js WASM 那样在 JS 堆中持续膨胀。搜索时 cosine 计算也在 C 层完成。
 *
 * 关键差异：
 * - 同步 API（与 sql.js 的异步初始化不同，但 openSqliteDatabase 仍返回 async）
 * - WAL 模式支持（并发读不阻塞写）
 * - `lastInsertRowid` 在 `run()` 后正确返回
 * - `pragma()` 支持 `PRAGMA key = value` 语法
 */
class BSqlite3Db implements SqliteDatabaseLike {
  readonly backend = 'better-sqlite3' as const;
  readonly crossProcessSafe = true;
  private db: BSqliteDb;
  private readonly dbPath: string;
  private closed = false;

  constructor(db: BSqliteDb, dbPath: string) {
    this.db = db;
    this.dbPath = dbPath;
  }

  exec(sql: string): unknown {
    this.db.exec(sql);
    return undefined;
  }

  prepare(sql: string): SqliteStmtLike {
    const stmt = this.db.prepare(sql);
    return new BSqlite3Stmt(stmt);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  pragma(q: string): unknown {
    try {
      // better-sqlite3 支持 PRAGMA key = value 语法
      const result = this.db.pragma(q);
      return result;
    } catch (e) {
      log.warn({ err: String(e), pragma: q }, 'pragma failed');
      return [];
    }
  }
}

/** better-sqlite3 Statement → SqliteStmtLike 包装 */
class BSqlite3Stmt implements SqliteStmtLike {
  constructor(private readonly stmt: BSqliteStmt) {}

  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint } {
    const info = this.stmt.run(...params);
    return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
  }

  get(...params: unknown[]): unknown {
    return this.stmt.get(...params) ?? undefined;
  }

  all(...params: unknown[]): unknown[] {
    return this.stmt.all(...params);
  }

  iterate(...params: unknown[]): IterableIterator<unknown> {
    return this.stmt.iterate(...params) as unknown as IterableIterator<unknown>;
  }
}

// ─────────── node:sqlite 包装层（Node 22.5+ 内置，无原生 ABI 依赖） ───────────

/**
 * Node 自带的 `node:sqlite`（DatabaseSync）。
 *
 * 为什么需要：VS Code / Insiders 的 Electron Node ABI 与打包的 better-sqlite3
 * 预编译产物经常不一致（实测 NODE_MODULE_VERSION 137 vs 148），此时会一路退化到
 * sql.js：100MB+ 库整库驻留内存、每次写盘 export 全库并阻塞主线程。
 * `node:sqlite` 与扩展宿主同 ABI，无需外部 .node 文件，可直接替代这一档。
 */
interface NodeSqliteStatementLike {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): IterableIterator<unknown>;
}

interface NodeSqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatementLike;
  close(): void;
}

type NodeSqliteCtor = new (path: string) => NodeSqliteDatabaseLike;

let cachedNodeSqliteCtor: NodeSqliteCtor | null | undefined;

function loadNodeSqliteCtor(): NodeSqliteCtor | undefined {
  if (cachedNodeSqliteCtor !== undefined) return cachedNodeSqliteCtor ?? undefined;
  try {
    const req = (globalThis as unknown as { require?: NodeRequire }).require ?? eval('require');
    const mod = req('node:sqlite') as { DatabaseSync?: NodeSqliteCtor };
    cachedNodeSqliteCtor = mod?.DatabaseSync ?? null;
  } catch {
    // Node < 22.5 / 未开实验开关 / 打包裁剪：按不可用处理，继续降级
    cachedNodeSqliteCtor = null;
  }
  return cachedNodeSqliteCtor ?? undefined;
}

function normalizeNodeSqliteParams(params: unknown[]): unknown[] {
  return params.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

/** 原生 sqlite 模块本身不可用（ABI / 缺依赖 / 平台不支持），此时 sql.js 兜底是安全的 */
function isNativeSqliteModuleUnavailableMessage(msg: string): boolean {
  return /NODE_MODULE_VERSION|compiled against a different Node\.js version|Could not locate the bindings file|Cannot find module|MODULE_NOT_FOUND|no such built-in module|ERR_UNKNOWN_BUILTIN_MODULE|not implemented/i
    .test(msg);
}

/** 文件确为损坏时才允许 sql.js 走 quarantine + 重建 */
function isSqliteCorruptionMessage(msg: string): boolean {
  return /SQLITE_NOTADB|file is not a database|database disk image is malformed|not a database|invalid file format/i
    .test(msg);
}

class NodeSqliteStmt implements SqliteStmtLike {
  constructor(private readonly stmt: NodeSqliteStatementLike) {}

  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint } {
    const info = this.stmt.run(...normalizeNodeSqliteParams(params));
    return { changes: Number(info.changes), lastInsertRowid: info.lastInsertRowid };
  }

  get(...params: unknown[]): unknown {
    return this.stmt.get(...normalizeNodeSqliteParams(params)) ?? undefined;
  }

  all(...params: unknown[]): unknown[] {
    return this.stmt.all(...normalizeNodeSqliteParams(params));
  }

  iterate(...params: unknown[]): IterableIterator<unknown> {
    const normalized = normalizeNodeSqliteParams(params);
    // 部分 Node 22.x 早期版本的 StatementSync 没有 iterate()；退回 all() 迭代器，
    // 保持 SqliteDatabaseLike 契约（调用方只依赖 Iterable）。
    if (typeof this.stmt.iterate === 'function') {
      return this.stmt.iterate(...normalized);
    }
    return this.stmt.all(...normalized)[Symbol.iterator]();
  }
}

class NodeSqliteDb implements SqliteDatabaseLike {
  readonly backend = 'node:sqlite' as const;
  readonly crossProcessSafe = true;
  private closed = false;

  constructor(private readonly db: NodeSqliteDatabaseLike) {}

  exec(sql: string): unknown {
    this.db.exec(sql);
    return undefined;
  }

  prepare(sql: string): SqliteStmtLike {
    return new NodeSqliteStmt(this.db.prepare(sql));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  pragma(q: string): unknown {
    const sql = `PRAGMA ${q}`;
    try {
      return this.db.prepare(sql).all();
    } catch (e) {
      // 赋值型 PRAGMA（user_version = N 等）没有结果集，走 exec
      log.debug({ err: String(e), pragma: q }, 'node:sqlite pragma prepare failed; retrying via exec');
      try { this.db.exec(sql); } catch { /* ignore */ }
      return [];
    }
  }
}

// ─────────── sql.js 包装层（保留为 fallback） ───────────

/**
 * sql.js 的 Database 包装为 SqliteDatabaseLike。
 *
 * sql.js 是纯内存的 SQLite，需要手动 export() 持久化到磁盘。
 * 每次写操作后 debounce 写盘（200ms），close() 时同步写盘。
 *
 * 注意：这是 fallback 路径。优先使用 better-sqlite3。
 */
class SqlJsDatabase implements SqliteDatabaseLike {
  readonly backend = 'sql.js' as const;
  readonly crossProcessSafe = false;
  /** 写盘 debounce：export 是全库序列化（100MB 库约 50ms），过于频繁会阻塞扩展宿主 */
  private static readonly SAVE_DEBOUNCE_MS = 1000;
  /** 连续写入时的最长延迟：避免 debounce 被无限重置导致长时间不落盘 */
  private static readonly SAVE_MAX_DELAY_MS = 10_000;
  /** 写盘失败退避（ms）：最多重试 3 次；新写入会重新触发正常 debounce */
  private static readonly SAVE_RETRY_DELAYS_MS = [1_000, 3_000, 10_000] as const;
  private readonly inner: SqlJsInnerDb;
  private readonly dbPath: string;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** 本轮首个未落盘写入的时间戳（0 = 无待落盘写入） */
  private dirtySince = 0;
  /** 是否有异步写盘正在进行 */
  private saveInFlight = false;
  /** 写盘进行中又有新写入 → 完成后补一次 */
  private savePending = false;
  /** 单调递增序号：close 时作废在途写盘，防止旧快照覆盖新数据 */
  private saveSeq = 0;
  /** 当前连续写盘失败次数（成功一次即清零） */
  private saveRetryCount = 0;
  /** 在途异步写盘（close 需要等待其收口，避免旧 rename 覆盖最终快照） */
  private inFlightSavePromise: Promise<void> | undefined;
  /** close 返回的收口 Promise（幂等多次 close） */
  private closePromise: Promise<void> | undefined;
  private closed = false;

  constructor(inner: SqlJsInnerDb, dbPath: string) {
    this.inner = inner;
    this.dbPath = dbPath;
  }

  exec(sql: string): unknown {
    // sql.js 的 exec() 可以执行多条 SQL，返回结果数组
    // 但对于 DDL/DML 我们用 run()，它不返回结果
    this.inner.run(sql);
    this.scheduleSave();
    return undefined;
  }

  prepare(sql: string): SqliteStmtLike {
    return new SqlJsStmt(this.inner, sql, () => this.scheduleSave());
  }

  close(): void | Promise<void> {
    if (this.closed) return this.closePromise;
    this.closed = true;
    // 取消 debounce
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }

    const finalize = (): void => {
      // 纯读连接（如启动期 checkpoint GC 只执行 SELECT/无删除）不要整库 export+写回；
      // 有脏数据（含在途快照被作废的变更）才做最终同步落盘。
      const dirty = this.dirtySince !== 0 || this.savePending;
      this.dirtySince = 0;
      this.savePending = false;
      this.saveSeq += 1;
      if (dirty) this.saveToDiskSync();
      this.inner.close();
    };

    const pending = this.inFlightSavePromise;
    if (!pending) {
      finalize();
      return;
    }

    // 有在途异步写盘：先让它在 finally 里收口（closed/seq 变化会丢弃它的 rename），
    // 再重新导出最终快照落盘。调用方 await 该 Promise 即可保证关库前数据完整。
    this.saveSeq += 1;
    // 在途快照已作废，但其内容可能尚未进磁盘 → 标记脏，finalize 必须重写一次
    this.dirtySince = this.dirtySince || Date.now();
    const p = pending
      .then(finalize, finalize)
      .catch((e) => {
        log.error({ err: String(e), path: this.dbPath }, 'SQLite close flush failed');
        try { this.inner.close(); } catch { /* ignore */ }
      });
    this.closePromise = p;
    return p;
  }

  pragma(q: string): unknown {
    // sql.js 不支持 PRAGMA 赋值语法（PRAGMA key=value），
    // 但支持 PRAGMA key 读取。赋值通过 exec(SQL) 方式。
    const pragmaSql = `PRAGMA ${q}`;
    try {
      const results = this.inner.exec(pragmaSql);
      if (results.length > 0 && results[0]) {
        // results[0] = { columns: string[], values: unknown[][] }
        const cols = results[0].columns;
        const vals = results[0].values;
        // 转换为 better-sqlite3 风格的 [{col: val, ...}]
        return vals.map(row => {
          const obj: Record<string, unknown> = {};
          for (let i = 0; i < cols.length; i++) {
            obj[cols[i]] = row[i];
          }
          return obj;
        });
      }
      return [];
    } catch {
      // PRAGMA 赋值（如 PRAGMA user_version = 1）会抛错，
      // 因为 sql.js exec 不支持无结果集的 PRAGMA 赋值
      // 改用 run() 执行
      try {
        this.inner.run(pragmaSql);
        this.scheduleSave();
        return [];
      } catch (e2) {
        log.warn({ err: String(e2), pragma: q }, 'pragma failed');
        return [];
      }
    }
  }

  /** Debounce 写盘：1s 内多次写只触发一次（合并全库序列化） */
  private scheduleSave(): void {
    if (this.closed) {
      // close 已开始但尚未完成最终落盘：仍标记为脏，让 finalize 的同步写包含这次写入
      this.dirtySince = this.dirtySince || Date.now();
      return;
    }
    const now = Date.now();
    if (this.dirtySince === 0) this.dirtySince = now;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    // 连续写入时 debounce 会被不断重置；用上限保证至少每 10s 落一次盘
    const due = Math.max(
      0,
      SqlJsDatabase.SAVE_MAX_DELAY_MS - (now - this.dirtySince),
    );
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveAsync();
    }, Math.min(SqlJsDatabase.SAVE_DEBOUNCE_MS, due));
  }

  /**
   * 异步写盘：export()（同步，全库序列化）之后改用 fs.promises 写临时文件 + rename。
   *
   * 旧实现 export + writeFileSync 全同步：100MB 级库单次约 130ms，索引/会话写入
   * 突发时每 200ms 触发一次，扩展宿主几乎持续被阻塞（UI 卡顿的直接来源）。
   */
  private saveAsync(): void {
    if (this.closed) return;
    if (this.saveInFlight) {
      this.savePending = true;
      return;
    }
    this.saveInFlight = true;
    const seq = ++this.saveSeq;
    const started = Date.now();
    let data: Uint8Array;
    try {
      data = this.inner.export();
      // 快照已包含当前全部写入；后续写入会重新置位 dirtySince
      this.dirtySince = 0;
    } catch (e) {
      this.saveInFlight = false;
      log.error({ err: String(e), path: this.dbPath }, 'failed to export SQLite');
      this.scheduleSaveRetry();
      return;
    }
    const buf = Buffer.from(data);
    const tmpPath = `${this.dbPath}.tmp-${process.pid}-${seq}`;
    let failed = false;
    const chain = fs.promises
      .writeFile(tmpPath, buf)
      .then(() => {
        if (this.closed || seq !== this.saveSeq) {
          // 已被更新/close 快照取代：丢弃旧临时文件
          return fs.promises.unlink(tmpPath).catch(() => undefined);
        }
        return fs.promises.rename(tmpPath, this.dbPath);
      })
      .catch((e) => {
        failed = true;
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        // export 已把 dirtySince 清零；写盘失败必须重新置脏，否则 close 的
        // “无脏数据跳过落盘”优化会让这次变更永久丢失。
        if (this.dirtySince === 0) this.dirtySince = Date.now();
        log.error({ err: String(e), path: this.dbPath }, 'failed to save SQLite to disk');
      })
      .finally(() => {
        this.saveInFlight = false;
        this.inFlightSavePromise = undefined;
        const dt = Date.now() - started;
        if (dt > 1000) {
          log.warn({ path: this.dbPath, sizeBytes: buf.length, dt }, 'SQLite save slow');
        }
        if (failed) {
          this.scheduleSaveRetry();
          return;
        }
        this.saveRetryCount = 0;
        if (this.savePending) {
          this.savePending = false;
          if (!this.closed) this.saveAsync();
        }
      });
    this.inFlightSavePromise = chain;
    void chain;
  }

  /** 写盘失败退避重试：1s/3s/10s，最多 3 次；下一次写入仍会正常触发保存 */
  private scheduleSaveRetry(): void {
    if (this.closed) return;
    const idx = this.saveRetryCount;
    if (idx >= SqlJsDatabase.SAVE_RETRY_DELAYS_MS.length) {
      log.error({ path: this.dbPath }, 'SQLite save retries exhausted; will retry on next write or close');
      return;
    }
    const delay = SqlJsDatabase.SAVE_RETRY_DELAYS_MS[idx]!;
    this.saveRetryCount += 1;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveAsync();
    }, delay);
    this.saveTimer.unref?.();
  }

  /** close() 专用同步写盘：确保宿主退出/面板关闭时数据一定落盘 */
  private saveToDiskSync(): void {
    const tmpPath = `${this.dbPath}.tmp-${process.pid}-close`;
    try {
      const data = this.inner.export();
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // 原子写：先写临时文件再 rename（同盘 rename 原子）。
      // 2026-09-29 实证：旧实现直接 writeFileSync 覆写，进程在写盘中途被重启
      //（窗口重载/扩展宿主重启）会留下截断文件 → 下次打开报 database disk image is malformed。
      fs.writeFileSync(tmpPath, Buffer.from(data));
      fs.renameSync(tmpPath, this.dbPath);
    } catch (e) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      log.error({ err: String(e), path: this.dbPath }, 'failed to save SQLite to disk');
    }
  }
}

/**
 * sql.js 的 prepare().bind().step().getAsObject() 包装为
 * better-sqlite3 风格的 stmt.run() / stmt.get() / stmt.all()
 */
class SqlJsStmt implements SqliteStmtLike {
  private readonly db: SqlJsInnerDb;
  private readonly sql: string;
  private readonly onSave: () => void;

  constructor(db: SqlJsInnerDb, sql: string, onSave: () => void) {
    this.db = db;
    this.sql = sql;
    this.onSave = onSave;
  }

  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint } {
    // 判断 SQL 类型：SELECT 不应该通过此路径
    // 使用 sql.js 的 exec() 执行带参数的 SQL
    // sql.js 没有 prepare+bind+run 的同步 API，
    // 最简单的方式是用 db.exec() + 参数替换，但有 SQL 注入风险
    // 更安全：用 prepare + bind + step
    try {
      const stmt = this.db.prepare(this.sql);
      if (params.length > 0) {
        stmt.bind(params);
      }
      stmt.step();
      const changes = this.db.getRowsModified();
      const lastId = 0; // sql.js 不直接暴露 lastInsertRowid
      stmt.free();
      this.onSave();
      return { changes, lastInsertRowid: lastId };
    } catch (e) {
      log.error({ err: String(e), sql: this.sql }, 'SqlJsStmt.run failed');
      return { changes: 0, lastInsertRowid: 0 };
    }
  }

  get(...params: unknown[]): unknown {
    try {
      const stmt = this.db.prepare(this.sql);
      if (params.length > 0) {
        stmt.bind(params);
      }
      let result: unknown = undefined;
      if (stmt.step()) {
        result = stmt.getAsObject();
      }
      stmt.free();
      return result;
    } catch (e) {
      log.error({ err: String(e), sql: this.sql }, 'SqlJsStmt.get failed');
      return undefined;
    }
  }

  all(...params: unknown[]): unknown[] {
    try {
      const stmt = this.db.prepare(this.sql);
      if (params.length > 0) {
        stmt.bind(params);
      }
      const results: unknown[] = [];
      while (stmt.step()) {
        results.push(stmt.getAsObject());
      }
      stmt.free();
      return results;
    } catch (e) {
      log.error({ err: String(e), sql: this.sql }, 'SqlJsStmt.all failed');
      return [];
    }
  }

  *iterate(...params: unknown[]): IterableIterator<unknown> {
    try {
      const stmt = this.db.prepare(this.sql);
      if (params.length > 0) {
        stmt.bind(params);
      }
      while (stmt.step()) {
        yield stmt.getAsObject();
      }
      stmt.free();
    } catch (e) {
      log.error({ err: String(e), sql: this.sql }, 'SqlJsStmt.iterate failed');
    }
  }
}

// ─────────── sql.js 类型声明（无 @types/sql.js，手动声明） ───────────

interface SqlJsInnerDb {
  run(sql: string): void;
  exec(sql: string): Array<{ columns: string[]; values: unknown[][] }>;
  prepare(sql: string): SqlJsInnerStmt;
  export(): Uint8Array;
  close(): void;
  getRowsModified(): number;
}

interface SqlJsInnerStmt {
  bind(params: unknown[]): boolean;
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): void;
}

type InitSqlJsModule = {
  Database: new (data?: ArrayLike<number> | Buffer | null) => SqlJsInnerDb;
};

// ─────────── sql.js 懒加载单例 ───────────

let sqlJsModulePromise: Promise<InitSqlJsModule> | null = null;

async function loadSqlJs(): Promise<InitSqlJsModule> {
  if (sqlJsModulePromise) return sqlJsModulePromise;

  sqlJsModulePromise = (async () => {
    const req = (globalThis as unknown as { require?: NodeRequire }).require ?? eval('require');

    // 确定 WASM 文件路径
    // 在 VSIX 中：sql-wasm.wasm 位于 node_modules/sql.js/dist/sql-wasm.wasm
    // 扩展根目录通过 __dirname 或 process.cwd() 获取
    let wasmPath: string | undefined;
    try {
      // 尝试从扩展根目录定位 WASM 文件
      const possibleRoots = [
        // 开发模式：从项目根目录
        path.resolve(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
        // 打包模式：从扩展安装目录（out/ 上一级）
        path.resolve(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
        // VSIX 安装模式：从 out/ 上两级
        path.resolve(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
      ];
      for (const p of possibleRoots) {
        if (fs.existsSync(p)) {
          wasmPath = p;
          break;
        }
      }
    } catch { /* ignore */ }

    const initSqlJs = req('sql.js') as (config?: { locateFile?: (file: string) => string }) => Promise<InitSqlJsModule>;

    const module = await initSqlJs({
      locateFile: (file: string) => {
        if (wasmPath && file.endsWith('.wasm')) {
          return wasmPath;
        }
        // 回退：让 sql.js 用默认路径解析
        return file;
      },
    });

    log.info({ wasmPath }, 'sql.js WASM module loaded');
    return module;
  })();

  return sqlJsModulePromise;
}

// ─────────── 内存 stub（sql.js 加载失败时的 fallback） ───────────

export class InMemoryStmt implements SqliteStmtLike {
  private rows: unknown[] = [];
  run(..._params: unknown[]): { changes: number; lastInsertRowid: number | bigint } {
    return { changes: 0, lastInsertRowid: 0 };
  }
  get(..._params: unknown[]): unknown { return undefined; }
  all(..._params: unknown[]): unknown[] { return this.rows; }
  iterate(..._params: unknown[]): IterableIterator<unknown> { return this.rows[Symbol.iterator](); }
}

export class InMemoryDb implements SqliteDatabaseLike {
  readonly backend = 'memory' as const;
  readonly crossProcessSafe = false;
  private data = new Map<string, unknown>();
  exec(_sql: string): unknown { return undefined; }
  prepare(_sql: string): SqliteStmtLike { return new InMemoryStmt(); }
  close(): void { this.data.clear(); }
  pragma(q: string): unknown {
    const m = q.match(/user_version\s*=\s*(\d+)/);
    if (m) { this.data.set('user_version', parseInt(m[1], 10)); return []; }
    if (q.includes('user_version')) {
      const v = (this.data.get('user_version') as number) ?? 0;
      return [{ user_version: v }];
    }
    return [];
  }
}

// ─────────── 进程内共享连接（按绝对路径引用计数） ───────────

interface SharedDbEntry {
  refs: number;
  /** 用 Promise 缓存创建过程：并发 open 同一路径只加载一次 */
  promise: Promise<SqliteDatabaseLike>;
  /** closeAll 已接管该 entry：旧 wrapper 再 close 必须变成 no-op */
  closed: boolean;
}

/** key = 真实路径（解析 symlink）+ 引用计数；仅用于默认工厂（测试注入 factory 不共享） */
const sharedDbEntries = new Map<string, SharedDbEntry>();
/** closeAll 执行期间拒绝新的 open，避免“刚关完又被后台任务打开” */
let closingSharedDbs = false;

/** 归一化缓存 key：同一文件经不同 symlink/相对路径访问时仍命中同一连接 */
function sharedDbCacheKey(dbPath: string): string {
  const abs = path.resolve(dbPath);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    try {
      const dir = path.dirname(abs);
      fs.mkdirSync(dir, { recursive: true });
      return path.join(fs.realpathSync.native(dir), path.basename(abs));
    } catch {
      return abs;
    }
  }
}

/**
 * 共享连接的引用计数外壳。
 *
 * 生产路径（sql.js 回退）下，同一 `devseeker-index.sqlite` 会被 CodebaseIndex、
 * GraphIndex 与 autoIndex 各打开一次 —— 每次都要 `readFileSync` 整个 100MB+ 库并
 * 生成一份 WASM 内存副本。启动期三次加载让面板就绪多等数秒，内存多出 ~200MB。
 *
 * 这里只做「同进程内按路径复用」：各消费者拿到的语句/事务仍走同一个底层连接；
 * `close()` 递减引用，最后一个消费者关闭时才真正落盘并释放。
 */
class SharedSqliteDb implements SqliteDatabaseLike {
  readonly backend: SqliteDatabaseLike['backend'];
  readonly crossProcessSafe: boolean | undefined;
  private closed = false;

  constructor(
    private readonly key: string,
    private readonly inner: SqliteDatabaseLike,
    private readonly entry: SharedDbEntry,
  ) {
    this.backend = inner.backend;
    this.crossProcessSafe = inner.crossProcessSafe;
  }

  exec(sql: string): unknown {
    return this.inner.exec(sql);
  }

  prepare(sql: string): SqliteStmtLike {
    return this.inner.prepare(sql);
  }

  pragma(q: string): unknown {
    return this.inner.pragma(q);
  }

  close(): void | Promise<void> {
    if (this.closed) return;
    this.closed = true;
    return releaseSharedDb(this.key, this.entry, this.inner);
  }
}

function releaseSharedDb(
  key: string,
  entry: SharedDbEntry,
  inner: SqliteDatabaseLike,
): void | Promise<void> {
  // closeAll 已关闭该 entry：旧 wrapper 的 close 是 no-op，不能去动同 key 的新 entry
  if (entry.closed) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  entry.closed = true;
  if (sharedDbEntries.get(key) === entry) sharedDbEntries.delete(key);
  try {
    return inner.close();
  } catch {
    /* ignore */
  }
}

/**
 * 关闭全部共享连接（宿主 deactivate 调用）。
 *
 * GraphIndex 等消费者没有显式 dispose 路径，若不在这里统一收口，sql.js 的最后一次
 * debounce 写盘可能来不及执行，造成索引/会话尾部数据丢失。
 */
export async function closeAllSharedSqliteDatabases(): Promise<void> {
  if (closingSharedDbs) return;
  closingSharedDbs = true;
  const entries = [...sharedDbEntries.values()];
  for (const e of entries) e.closed = true;
  sharedDbEntries.clear();
  try {
    await Promise.allSettled(
      entries.map(async (e) => {
        try {
          (await e.promise).close();
        } catch {
          /* 单个库关闭失败不影响其它库 */
        }
      }),
    );
  } finally {
    closingSharedDbs = false;
  }
}

// ─────────── 公共 API ───────────

export interface OpenSqliteOptions {
  /** 数据库文件绝对路径；调用方负责确保目录已创建 */
  dbPath: string;
  /** 工厂：测试可注入 in-memory 或 stub；默认 lazily load sql.js */
  factory?: (filePath: string) => SqliteDatabaseLike | Promise<SqliteDatabaseLike>;
}

/**
 * 打开 SQLite 连接并应用必要迁移。
 * v1.8.3 · better-sqlite3 主路径（同步），sql.js fallback（async）。
 * 默认按绝对路径共享连接（引用计数）；测试注入 `factory` 时不共享，保持隔离。
 */
/**
 * v2.3.3 · 降级原因（包缺依赖时 sql.js 加载不到）。
 *
 * 为什么必须往外暴露：降级成内存库后，所有历史会话/团队/线程看起来「一夜消失」，
 * 用户看到的就是“我的数据没了”。实际上磁盘上的库完好，只是没加载到。
 * 静默降级曾真实误导过排查（见 2.3.2 单文件包事故）。
 */
let storageFallbackReason: string | undefined;

/** 本次启动是否降级为内存库；undefined = 正常 */
export function getStorageFallbackReason(): string | undefined {
  return storageFallbackReason;
}

/** 仅供测试重置 */
export function __resetStorageFallbackReason(): void {
  storageFallbackReason = undefined;
}

/** 仅供测试：查询某路径当前共享连接引用数（0 = 未打开） */
export function __getSharedSqliteRefCount(dbPath: string): number {
  return sharedDbEntries.get(path.resolve(dbPath))?.refs ?? 0;
}

export async function openSqliteDatabase(opts: OpenSqliteOptions): Promise<SqliteDatabaseLike> {
  // 测试/自定义工厂：不做共享，避免跨用例互相污染
  if (opts.factory) {
    const db = await opts.factory(opts.dbPath);
    applyMigrations(db);
    if (db.backend !== 'memory') storageFallbackReason = undefined;
    return db;
  }

  if (closingSharedDbs) {
    throw new Error('SQLite shared connections are shutting down');
  }

  const key = sharedDbCacheKey(opts.dbPath);
  let entry = sharedDbEntries.get(key);
  if (!entry) {
    const promise = (async () => {
      const db = await defaultFactory(key);
      applyMigrations(db);
      return db;
    })();
    entry = { refs: 0, promise, closed: false };
    sharedDbEntries.set(key, entry);
    // 打开失败不缓存失败结果，后续调用可重试（例如修复了损坏库）
    void promise.catch(() => {
      if (sharedDbEntries.get(key) === entry) sharedDbEntries.delete(key);
    });
  }

  entry.refs += 1;
  const inner = await entry.promise;
  // 创建期间 closeAll 已执行并清表：底层可能已被关闭，不能把半死连接交给调用方
  if (inner.backend !== 'memory' && (entry.closed || sharedDbEntries.get(key) !== entry)) {
    try { inner.close(); } catch { /* ignore */ }
    throw new Error('SQLite database closed during shutdown');
  }
  // 内存降级库不共享：测试依赖 instanceof，且多消费者各自持有独立 stub 更安全
  if (inner.backend === 'memory') {
    entry.refs -= 1;
    if (entry.refs <= 0) {
      entry.closed = true;
      if (sharedDbEntries.get(key) === entry) sharedDbEntries.delete(key);
    }
    return inner;
  }
  // 成功拿到真实库 → 清除上一轮锁库/损坏留下的降级原因
  storageFallbackReason = undefined;
  return new SharedSqliteDb(key, inner, entry);
}

async function defaultFactory(filePath: string): Promise<SqliteDatabaseLike> {
  // 测试/排障开关：强制 sql.js 覆盖生产回退路径；强制/禁用 node:sqlite 用于单测与兼容排查
  const forceSqlJs = process.env.DEVSEEKER_SQLITE_FORCE_SQLJS === '1';
  const forceNodeSqlite = process.env.DEVSEEKER_SQLITE_FORCE_NODE_SQLITE === '1';
  const disableNodeSqlite = process.env.DEVSEEKER_SQLITE_DISABLE_NODE_SQLITE === '1';
  let betterOpenError: unknown;
  let nodeModuleAvailable = false;
  let nodeOpenError: unknown;
  // 1) 优先加载 better-sqlite3（原生 C 模块，数据实时落盘）
  let nativeDb: BSqliteDb | undefined;
  if (!forceSqlJs && !forceNodeSqlite) {
    try {
      ensureDirExists(path.dirname(filePath));
      nativeDb = new BetterSqlite3(filePath);
      // 启用 WAL 模式：并发读不阻塞写，且数据实时落盘
      nativeDb.pragma('journal_mode = WAL');
      // 多窗口共享同一工作区库时，写事务短暂冲突应等待而不是立刻 SQLITE_BUSY
      nativeDb.pragma('busy_timeout = 5000');
      nativeDb.pragma('foreign_keys = ON');
      log.info({ path: filePath }, 'SQLite database opened (better-sqlite3)');
      return new BSqlite3Db(nativeDb, filePath);
    } catch (err) {
      betterOpenError = err;
      // 打开成功但后续 pragma 失败（如损坏库 SQLITE_NOTADB）时，必须先关闭已持有的原生句柄，
      // 否则残留句柄会锁住磁盘文件，导致向下回退到 sql.js 后的 quarantine rename
      // 在 Windows 报 EPERM/EBUSY（损坏自愈链路失效）。
      try { nativeDb?.close(); } catch { /* ignore */ }
      // 预期降级路径（VSIX 未携带原生绑定 / ABI 不匹配）：用 debug 级避免刷屏
      log.debug({ err: String(err) }, 'better-sqlite3 unavailable or open failed, trying node:sqlite');
    }
  } else if (forceSqlJs) {
    log.info({ path: filePath }, 'SQLite forced sql.js backend (DEVSEEKER_SQLITE_FORCE_SQLJS=1)');
  }

  // 2) 扩展宿主 Node 自带 sqlite：与宿主同 ABI，直接读写磁盘，避免 sql.js 的整库内存/写盘开销
  if (!forceSqlJs && !disableNodeSqlite) {
    const Ctor = loadNodeSqliteCtor();
    nodeModuleAvailable = Ctor !== undefined;
    if (!Ctor) {
      log.debug('node:sqlite unavailable (Node < 22.5 or disabled), falling back to sql.js');
    } else {
      let nodeDb: NodeSqliteDatabaseLike | undefined;
      try {
        ensureDirExists(path.dirname(filePath));
        nodeDb = new Ctor(filePath);
        nodeDb.exec('PRAGMA journal_mode = WAL');
        nodeDb.exec('PRAGMA busy_timeout = 5000');
        nodeDb.exec('PRAGMA foreign_keys = ON');
        log.info(
          { path: filePath, node: process.versions.node, abi: process.versions.modules },
          'SQLite database opened (node:sqlite)',
        );
        return new NodeSqliteDb(nodeDb);
      } catch (err) {
        nodeOpenError = err;
        try { nodeDb?.close(); } catch { /* ignore */ }
        log.debug({ err: String(err) }, 'node:sqlite open failed, falling back to sql.js');
      }
    }
  }

  // 3) sql.js 兜底前做安全性判定：
  //    可写 sql.js 会把整库快照回写磁盘。若已有库文件是因为「被其它窗口锁住/权限/未知错误」
  //    而打不开，用它兜底会在后续写盘时覆盖真实数据。只有「原生模块不可用（ABI/缺依赖）」
  //    或「文件确为损坏（走 quarantine + 重建）」才允许进入可写 sql.js。
  if (fs.existsSync(filePath)) {
    let isRegularFile = false;
    try { isRegularFile = fs.statSync(filePath).isFile(); } catch { /* ignore */ }
    if (!isRegularFile) {
      storageFallbackReason = `SQLite path is not a regular file: ${filePath}`;
      log.error({ path: filePath }, 'SQLite path is not a regular file; using in-memory stub');
      return new InMemoryDb();
    }
    const authoritativeError = nodeModuleAvailable && nodeOpenError !== undefined
      ? nodeOpenError
      : betterOpenError;
    if (authoritativeError !== undefined) {
      const msg = authoritativeError instanceof Error ? authoritativeError.message : String(authoritativeError);
      const corruption = isSqliteCorruptionMessage(msg);
      const moduleUnavailable = isNativeSqliteModuleUnavailableMessage(msg);
      if (!corruption && !moduleUnavailable) {
        storageFallbackReason = `native sqlite open failed on existing database: ${msg}`;
        log.error(
          { err: msg, path: filePath },
          'native sqlite open failed on existing db; refusing writable sql.js fallback to avoid overwriting data',
        );
        return new InMemoryDb();
      }
      if (corruption) {
        log.warn({ err: msg, path: filePath }, 'existing SQLite file looks corrupt; sql.js will quarantine it');
      }
    }
  }

  // 4) 最后兜底：sql.js（WASM）
  try {
    const SQL = await loadSqlJs();

    let db: SqlJsInnerDb;
    if (fs.existsSync(filePath)) {
      try {
        const buffer = fs.readFileSync(filePath);
        db = new SQL.Database(buffer);
        // 立即验证可读性：malformed 文件（多为历史非原子写被中断导致）
        // 可能延迟到首次查询才报错，这里提前探测
        db.exec('PRAGMA user_version');
        log.info({ path: filePath, size: buffer.length }, 'SQLite database loaded from disk (sql.js)');
      } catch (e) {
        // 文件损坏 → 隔离备份 + 重建空库：避免此后每次操作都失败（2026-09-29 实证）
        const quarantine = `${filePath}.corrupt-${Date.now()}`;
        try { fs.renameSync(filePath, quarantine); } catch { /* ignore */ }
        log.warn({ err: String(e), quarantine }, 'corrupt SQLite quarantined; recreating fresh database');
        db = new SQL.Database();
      }
    } else {
      db = new SQL.Database();
      log.info({ path: filePath }, 'SQLite database created (sql.js)');
    }

    return new SqlJsDatabase(db, filePath);
  } catch (err) {
    log.error({ err: String(err) }, 'sql.js WASM module not available, using in-memory stub');
    // v2.3.3 · 记录降级原因：宿主会据此弹错，避免“数据没了”的误判
    storageFallbackReason = err instanceof Error ? err.message : String(err);
    // Graceful fallback: 返回一个内存 stub，保证面板不崩溃
    // 功能受限（无法持久化），但核心 UI 可用
    return new InMemoryDb();
  }
}

/** 确保目录存在 */
function ensureDirExists(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* noop */
  }
}

/**
 * 基于 `PRAGMA user_version` 做线性迁移：
 *   v0 (初始) → v1 (当前 schema)
 * 后续新增版本时：
 *   if (v < 2) { db.exec(migrations_for_v2); db.pragma('user_version = 2'); }
 */
/**
 * v3 schema：多智能体协作（threads / thread_messages / mailboxes / mention_obligations / work_events）。
 *
 * 全部 `IF NOT EXISTS` 保证幂等；只新增表，不改现有 4 表。
 * 主对话仍存 `sessions.messages`，本组表只承载「多 agent 通信」与「工作事件」。
 */
export const SCHEMA_V3 = /* sql */ `
CREATE TABLE IF NOT EXISTS threads (
  thread_key    TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  kind          TEXT NOT NULL,
  mode          TEXT NOT NULL,
  participants  TEXT NOT NULL,
  group_info    TEXT,
  seq           INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  archived      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_threads_session ON threads(session_id, archived, updated_at DESC);

CREATE TABLE IF NOT EXISTS thread_messages (
  thread_key  TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  message_id  TEXT NOT NULL,
  ts          INTEGER NOT NULL,
  sender_id   TEXT NOT NULL,
  payload     TEXT NOT NULL,
  PRIMARY KEY (thread_key, seq),
  UNIQUE (thread_key, message_id)
);
CREATE INDEX IF NOT EXISTS idx_tm_ts ON thread_messages(thread_key, ts);

CREATE TABLE IF NOT EXISTS mailboxes (
  entry_id     TEXT PRIMARY KEY,
  agent_id     TEXT NOT NULL,
  message_id   TEXT NOT NULL,
  thread_key   TEXT NOT NULL,
  priority     TEXT NOT NULL,
  state        TEXT NOT NULL,
  queued_at    INTEGER NOT NULL,
  delivered_at INTEGER,
  consumed_at  INTEGER,
  safe_point   TEXT,
  impact       TEXT,
  coalesced    INTEGER DEFAULT 1,
  UNIQUE (agent_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_mb_pending ON mailboxes(agent_id, state, priority, queued_at);

CREATE TABLE IF NOT EXISTS mention_obligations (
  obligation_id       TEXT PRIMARY KEY,
  thread_key          TEXT NOT NULL,
  message_id          TEXT NOT NULL,
  mentioned_agent_id  TEXT NOT NULL,
  issuer_id           TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  deadline_at         INTEGER NOT NULL,
  state               TEXT NOT NULL,
  answer_message_id   TEXT,
  escalated_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ob_pending ON mention_obligations(state, deadline_at);

CREATE TABLE IF NOT EXISTS work_events (
  event_id      TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  type          TEXT NOT NULL,
  ts            INTEGER NOT NULL,
  turn          INTEGER NOT NULL DEFAULT 0,
  payload       TEXT NOT NULL,
  trigger_msgs  TEXT
);
CREATE INDEX IF NOT EXISTS idx_we_session ON work_events(session_id, ts);
`;

/**
 * v4 schema：团队阶段与方案（FR-2 四阶段）。
 *
 * 为什么单独建表而不塞进 `threads.group_info`：
 * - `threads` 是「对话容器」，`teams` 是「组织结构」，生命周期不同；
 * - 团队需要在没有 Thread 时也存在（刚创建、还没聊过）；
 * - `phase` 与 `plan` 是团队级状态，不应跟着某个 Thread 走。
 */
export const SCHEMA_V4 = /* sql */ `
CREATE TABLE IF NOT EXISTS teams (
  team_id     TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  name        TEXT NOT NULL,
  phase       TEXT NOT NULL,
  leader_id   TEXT NOT NULL,
  member_ids  TEXT NOT NULL DEFAULT '[]',
  plan_json   TEXT,
  clarified   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_teams_session ON teams(session_id, updated_at DESC);
`;

/**
 * v5 schema：团队成员任务队列（v2.8.6）。
 *
 * 常驻成员的任务此前只存在内存里：扩展重载/崩溃后，已入队未执行的任务丢失、
 * 执行中的任务无法恢复。本表按成员记任务生命周期：
 * queued → running → done/failed/cancelled。
 * 重载时把 running 回退为 queued，由下一次 `assign_task` 唤醒成员时按序恢复。
 */
export const SCHEMA_V5 = /* sql */ `
CREATE TABLE IF NOT EXISTS member_tasks (
  task_id      TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  team_id      TEXT NOT NULL,
  agent_id     TEXT NOT NULL,
  member_name  TEXT NOT NULL,
  kind         TEXT NOT NULL,
  prompt       TEXT NOT NULL,
  state        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  started_at   INTEGER,
  finished_at  INTEGER,
  result_ok    INTEGER,
  result_summary TEXT,
  error        TEXT
);
CREATE INDEX IF NOT EXISTS idx_member_tasks_agent ON member_tasks(agent_id, state, created_at);
CREATE INDEX IF NOT EXISTS idx_member_tasks_session ON member_tasks(session_id, created_at DESC);
`;

/**
 * v6 schema：成员任务板（v2.10.0）。
 *
 * - `blocked_by`：依赖的 task_id JSON 数组；依赖未完成时任务保持 queued 但不执行；
 * - `revision`：乐观并发版本号，claim/reassign/finish 可带 expectedRevision 校验。
 */
export const SCHEMA_V6 = /* sql */ `
ALTER TABLE member_tasks ADD COLUMN blocked_by TEXT;
ALTER TABLE member_tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_member_tasks_team ON member_tasks(team_id, state, created_at);
`;

/** v7 schema：任务契约与交接元数据（v3.1.0）。 */
export const SCHEMA_V7 = /* sql */ `
ALTER TABLE member_tasks ADD COLUMN meta_json TEXT;
`;

/** v8 schema：评审任务结论（v3.1.0）。 */
export const SCHEMA_V8 = /* sql */ `
ALTER TABLE member_tasks ADD COLUMN review_json TEXT;
`;

/** v9 schema：团队群聊评审轮次（v3.5.0）。 */
export const SCHEMA_V9 = /* sql */ `
CREATE TABLE IF NOT EXISTS review_rounds (
  round_id         TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL,
  team_id          TEXT NOT NULL,
  thread_key       TEXT NOT NULL,
  initiator_id     TEXT NOT NULL,
  initiator_name   TEXT NOT NULL,
  initiator_role   TEXT NOT NULL,
  topic            TEXT NOT NULL,
  expected_outcome TEXT NOT NULL,
  status           TEXT NOT NULL,
  deadline_at      INTEGER NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  data_json        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_rounds_team_status
  ON review_rounds(team_id, status);
CREATE INDEX IF NOT EXISTS idx_review_rounds_thread_status
  ON review_rounds(thread_key, status);
`;

/** v10 schema：会话压缩检查点（v3.6.1）。 */
export const SCHEMA_V10 = /* sql */ `
CREATE TABLE IF NOT EXISTS compaction_checkpoints (
  id             TEXT PRIMARY KEY,
  scope          TEXT NOT NULL,
  owner_id       TEXT NOT NULL,
  task_id        TEXT,
  summary        TEXT NOT NULL,
  summary_bytes  INTEGER NOT NULL,
  removed_count  INTEGER NOT NULL,
  removed_json   TEXT NOT NULL,
  reason         TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compaction_checkpoints_owner
  ON compaction_checkpoints(scope, owner_id, created_at DESC);
`;

/** v11 schema：检查点审计元数据（范围、路由、用量、前后字节）。 */
export const SCHEMA_V11 = /* sql */ `
ALTER TABLE compaction_checkpoints ADD COLUMN session_id TEXT;
ALTER TABLE compaction_checkpoints ADD COLUMN range_start INTEGER;
ALTER TABLE compaction_checkpoints ADD COLUMN range_end INTEGER;
ALTER TABLE compaction_checkpoints ADD COLUMN provider_id TEXT;
ALTER TABLE compaction_checkpoints ADD COLUMN model TEXT;
ALTER TABLE compaction_checkpoints ADD COLUMN usage_json TEXT;
ALTER TABLE compaction_checkpoints ADD COLUMN before_bytes INTEGER;
ALTER TABLE compaction_checkpoints ADD COLUMN after_bytes INTEGER;
ALTER TABLE compaction_checkpoints ADD COLUMN marker TEXT;
`;

/** v12 schema：追加式压缩事件（可回放 before/after 快照）。 */
export const SCHEMA_V12 = /* sql */ `
CREATE TABLE IF NOT EXISTS compaction_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id     TEXT NOT NULL,
  scope          TEXT NOT NULL,
  owner_id       TEXT NOT NULL,
  task_id        TEXT,
  reason         TEXT NOT NULL,
  summary        TEXT NOT NULL,
  removed_json   TEXT NOT NULL,
  before_json    TEXT,
  after_json     TEXT,
  provider_id    TEXT,
  model          TEXT,
  usage_json     TEXT,
  before_bytes   INTEGER,
  after_bytes    INTEGER,
  marker         TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compaction_events_session
  ON compaction_events(session_id, created_at DESC);
`;

/** v13 schema：provider/model token 估算校准快照。 */
export const SCHEMA_V13 = /* sql */ `
CREATE TABLE IF NOT EXISTS token_calibration (
  provider_id TEXT NOT NULL,
  model       TEXT NOT NULL DEFAULT '',
  ratio       REAL NOT NULL,
  samples     INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model)
);
`;

/** v14 schema：会话 turn 事件，用于压缩后回放。 */
export const SCHEMA_V14 = /* sql */ `
ALTER TABLE compaction_events ADD COLUMN base_event_seq INTEGER;
CREATE TABLE IF NOT EXISTS session_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   TEXT NOT NULL,
  turn_id      TEXT,
  kind         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_events_session
  ON session_events(session_id, seq);
`;

/** v15 schema：session_events 按 scope/owner 分流的成员回放与保留策略。 */
export const SCHEMA_V15 = /* sql */ `
ALTER TABLE session_events ADD COLUMN scope TEXT NOT NULL DEFAULT 'main';
ALTER TABLE session_events ADD COLUMN owner_id TEXT;
UPDATE session_events SET owner_id = session_id WHERE owner_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_session_events_stream
  ON session_events(session_id, scope, owner_id, seq);
`;

/** v16 schema：任务级写作用域租约（跨 VS Code 窗口/扩展宿主协作）。 */
export const SCHEMA_V16 = /* sql */ `
CREATE TABLE IF NOT EXISTS write_reservations (
  team_id       TEXT NOT NULL,
  task_id       TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  scopes_json   TEXT NOT NULL,
  lease_until   INTEGER NOT NULL,
  heartbeat_at  INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (team_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_write_reservations_lease
  ON write_reservations(team_id, lease_until);
`;

/** v17 schema：会话消息归一化（增量追加，避免每轮整段重写 sessions.messages）。 */
export const SCHEMA_V17 = /* sql */ `
CREATE TABLE IF NOT EXISTS session_messages (
  session_id   TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
`;

/** v18 schema：会话消息写入指纹（跨窗口/进程检测同一会话被其它写入者修改，避免增量误判）。 */
export const SCHEMA_V18 = /* sql */ `
ALTER TABLE sessions ADD COLUMN messages_fingerprint TEXT;
`;

export function applyMigrations(db: SqliteDatabaseLike): void {
  const row = db.pragma('user_version') as Array<{ user_version: number }> | number;
  // better-sqlite3 pragma(string) 默认返回对象数组；加 `, { simple: true }` 返回数字。
  // 这里按数组形式容错读取，支持两种返回格式。
  let current = 0;
  if (Array.isArray(row)) {
    current = Number(row[0]?.user_version ?? 0);
  } else if (typeof row === 'number') {
    current = row;
  }
  if (current < 1) {
    db.exec(SCHEMA_V1);
    db.pragma('user_version = 1');
  }
  if (current < 2) {
    // 双库分离 v2：删除会话库中的旧索引表（索引已迁移到 devseeker-index.sqlite）
    db.exec(`
      DROP TABLE IF EXISTS vec_records;
      DROP TABLE IF EXISTS vec_meta;
    `);
    db.pragma('user_version = 2');
  }
  if (current < 3) {
    // 多智能体协作 v3：只新增 5 张表，与现有 sessions / total_cost / usage / meta 并存
    db.exec(SCHEMA_V3);
    db.pragma('user_version = 3');
  }
  if (current < 4) {
    // 团队阶段与方案（FR-2）
    db.exec(SCHEMA_V4);
    db.pragma('user_version = 4');
  }
  if (current < 5) {
    // v2.8.6 · 团队成员任务队列（常驻成员的任务可跨重载恢复）
    db.exec(SCHEMA_V5);
    db.pragma('user_version = 5');
  }
  if (current < 6) {
    // v2.10.0 · 任务板依赖与乐观并发版本
    db.exec(SCHEMA_V6);
    db.pragma('user_version = 6');
  }
  if (current < 7) {
    // v3.1.0 · 任务契约/交接元数据（acceptance/interfaces/workstream）
    db.exec(SCHEMA_V7);
    db.pragma('user_version = 7');
  }
  if (current < 8) {
    // v3.1.0 · 评审任务结论（reviewer verdict/findings）
    db.exec(SCHEMA_V8);
    db.pragma('user_version = 8');
  }
  if (current < 9) {
    // v3.5.0 · 团队群聊评审轮次（可跨重载恢复）
    db.exec(SCHEMA_V9);
    db.pragma('user_version = 9');
  }
  if (current < 10) {
    // v3.6.1 · 会话压缩检查点（summary + 原始被替换消息，支持审计/回放）
    db.exec(SCHEMA_V10);
    db.pragma('user_version = 10');
  }
  if (current < 11) {
    // v3.6.2 · 检查点补充范围/路由/用量/前后字节，支持审计与后续回放
    db.exec(SCHEMA_V11);
    db.pragma('user_version = 11');
  }
  if (current < 12) {
    // v3.6.2 · 追加式压缩事件，保存 before/after 快照用于真正回放
    db.exec(SCHEMA_V12);
    db.pragma('user_version = 12');
  }
  if (current < 13) {
    // v3.6.4 · provider/model token 估算校准快照
    db.exec(SCHEMA_V13);
    db.pragma('user_version = 13');
  }
  if (current < 14) {
    // v3.6.4 · 会话 turn 事件，支持压缩后回放
    db.exec(SCHEMA_V14);
    db.pragma('user_version = 14');
  }
  if (current < 15) {
    // v3.7.1 · session_events 增加 scope/owner，支持成员后续 turn 回放与分流转储
    db.exec(SCHEMA_V15);
    db.pragma('user_version = 15');
  }
  if (current < 16) {
    // v3.7.1 · 跨进程协作的写作用域租约
    db.exec(SCHEMA_V16);
    db.pragma('user_version = 16');
  }
  if (current < 17) {
    // v17 · 会话消息归一化表（旧 sessions.messages JSON 保留为只读兼容/惰性迁移）
    db.exec(SCHEMA_V17);
    db.pragma('user_version = 17');
  }
  if (current < 18) {
    // v18 · 会话消息写入指纹（跨实例增量保存安全校验）
    // sessions 表必然存在（v1 已建）；少数半库/测试库可能没有，故先探测表与列。
    const hasSessionsTable = (db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
      .get() as unknown) !== undefined;
    if (hasSessionsTable) {
      const columns = db.pragma('table_info(sessions)') as Array<{ name?: string }>;
      const hasFingerprintColumn = Array.isArray(columns)
        && columns.some((c) => c && c.name === 'messages_fingerprint');
      if (!hasFingerprintColumn) db.exec(SCHEMA_V18);
    }
    db.pragma('user_version = 18');
  }
}

/** 初始 schema（v1）。所有建表使用 IF NOT EXISTS 保证幂等。 */
export const SCHEMA_V1 = /* sql */ `
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  createdAt   INTEGER NOT NULL,
  updatedAt   INTEGER NOT NULL,
  title       TEXT NOT NULL,
  messages    TEXT NOT NULL,
  sessionCost TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_updatedAt ON sessions(updatedAt DESC);

CREATE TABLE IF NOT EXISTS total_cost (
  provider TEXT PRIMARY KEY,
  data     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                INTEGER NOT NULL,
  provider          TEXT NOT NULL,
  model             TEXT,
  operation         TEXT NOT NULL,
  promptTokens      INTEGER,
  completionTokens  INTEGER,
  cachedTokens      INTEGER,
  cost              REAL NOT NULL,
  currency          TEXT NOT NULL,
  sessionId         TEXT,
  turnId            TEXT
);
CREATE INDEX IF NOT EXISTS idx_usage_ts         ON usage(ts);
CREATE INDEX IF NOT EXISTS idx_usage_sessionId  ON usage(sessionId);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// ─────────── meta helpers ───────────

export function getMetaString(db: SqliteDatabaseLike, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setMetaString(db: SqliteDatabaseLike, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

/** 删除一条 meta 记录（键不存在时静默成功） */
export function deleteMetaString(db: SqliteDatabaseLike, key: string): void {
  db.prepare('DELETE FROM meta WHERE key = ?').run(key);
}

/** 决定 workspace 下 sqlite db 的默认路径：`<root>/.devseeker/data/devseeker.sqlite` */
export function defaultSqlitePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.devseeker', 'data', 'devseeker.sqlite');
}

/** 向量索引专用库路径（与会话/用量分库）：`<root>/.devseeker/data/devseeker-index.sqlite` */
export function defaultIndexSqlitePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.devseeker', 'data', 'devseeker-index.sqlite');
}
