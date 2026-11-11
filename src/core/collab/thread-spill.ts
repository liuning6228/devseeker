/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 线程缓冲落盘（v2.4.0；v2.4.2 加压缩、块读与回收）
 *
 * ## 为什么要落盘
 *
 * webview 侧为每个窗口维护固定容量缓冲（条数 + 字节双约束）。超过容量时从**头部**淘汰，
 * 淘汰部分不丢——它被追加到这个文件里。目的不是替代 SQLite（那里才是权威副本），
 * 而是让「重载后切到某个窗口」能**先秒开缓存再对齐 DB**，避免每次白屏等拉取。
 *
 * ## 为什么不能只 append
 *
 * 纯追加的文件会随时间无限增长，而读取若用 `readFileSync` 全量加载，
 * 内存与耗时都会随文件线性上升。所以这里有三条硬约束：
 *
 * 1. **块读**：`readTail()` 从文件尾部按固定块（64KB）倒着读，只解出最后一页；
 *    内存峰值 = 一页 + 一个块，与文件总大小无关。
 * 2. **阈值压缩**：`appendSpill()` 追加后检查 `stat.size`，超过阈值就把
 *    「尾部一页」重写到临时文件再 `rename` 原子替换，文件回落到一页以内。
 * 3. **回收**：`purgeSpill()` 删线程/会话/团队时带走缓存；`gcSpill()` 在启动时
 *    清临时残留并按总预算淘汰最久未用的文件。
 *
 * ## 并发与崩溃
 *
 * 同一文件的所有写操作（append / compact / purge）走 **per-file 串行队列**，
 * 避免「压缩时另一批 append 落到旧文件」；压缩写 `*.tmp.<pid>.<ts>` 后 rename，
 * 中途崩溃最多留下一个临时文件，由 `gcSpill()` 清掉，原文件保持可读。
 *
 * ## 路径
 *
 * `.devseeker/cache/thread-buffers/<sessionId>/<safeKey>.jsonl`
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

/** 缓冲落盘根目录（相对工作区） */
export const THREAD_SPILL_DIR = path.join('.devseeker', 'cache', 'thread-buffers');

export const SPILL_DEFAULTS = {
  /** 单文件保留的消息条数（与 FR-8.1 R2 的 200 对齐） */
  maxLines: 200,
  /** 单文件最多保留的字节（与缓冲的 perThreadBytes 对齐） */
  maxBytes: 512 * 1024,
  /** 超过它才触发压缩；≈ 3 倍一页，写放大 25% 左右 */
  compactMinBytes: 2 * 1024 * 1024,
  /** 倒着读的块大小 */
  readChunkBytes: 64 * 1024,
  /** 整个缓存目录的预算，超出按 mtime 最久优先删 */
  budgetBytes: 200 * 1024 * 1024,
  /** 压缩残留的临时文件多久后可以删 */
  tmpTtlMs: 60 * 60 * 1000,
} as const;

/** 文件名安全化：只保留 [A-Za-z0-9._-]，其余替换为 '_' */
export function safeThreadFileName(threadKey: string): string {
  const safe = String(threadKey ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
  return safe || 'thread';
}

/** 会话 + 线程 → 绝对路径 */
export function threadSpillPath(
  workspaceRoot: string,
  sessionId: string,
  threadKey: string,
): string {
  return path.join(
    workspaceRoot,
    THREAD_SPILL_DIR,
    safeThreadFileName(sessionId || 'default'),
    `${safeThreadFileName(threadKey)}.jsonl`,
  );
}

/** 单个会话的缓存目录 */
export function sessionSpillDir(workspaceRoot: string, sessionId: string): string {
  return path.join(workspaceRoot, THREAD_SPILL_DIR, safeThreadFileName(sessionId || 'default'));
}

/** 整个缓存根目录 */
export function spillRootDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, THREAD_SPILL_DIR);
}

/**
 * per-file 串行队列。
 *
 * 压缩和追加必须互斥：否则「读到一半时新 append 落进来」会在 rename 后丢失那批消息。
 * 队列本身在最后一个任务完成后自动清理，避免 Map 随文件数无限增长。
 */
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

/** 供测试等待某文件队列排空 */
export async function waitForSpillIdle(file: string): Promise<void> {
  await (queues.get(file) ?? Promise.resolve());
}

/**
 * 刚被删掉的文件墓碑（路径 → 过期时间）。
 *
 * 为什么需要：`purgeSpill` 只能保证“先于它入队的 append 被删”,而
 * 删会话后 webview 里**在途**的淘汰批次仍会到达，`mkdir -p + append`
 * 会把刚删的文件重建出来，变成永久孤儿缓存。墓碑让这些迟到写入直接丢弃。
 */
const TOMBSTONE_TTL_MS = 5 * 60_000;
const tombstones = new Map<string, number>();

function markDeleted(filePath: string): void {
  const now = Date.now();
  if (tombstones.size > 256) {
    for (const [k, exp] of tombstones) if (exp <= now) tombstones.delete(k);
  }
  tombstones.set(filePath, now + TOMBSTONE_TTL_MS);
}

function isRecentlyDeleted(filePath: string): boolean {
  const exp = tombstones.get(filePath);
  if (exp === undefined) return false;
  if (Date.now() > exp) {
    tombstones.delete(filePath);
    return false;
  }
  return true;
}

/** 仅供测试重置 */
export function __clearSpillTombstones(): void {
  tombstones.clear();
}

/**
 * 追加一批消息（JSONL）。
 *
 * 失败只返回 false，不抛：缓存是优化项，不能影响主链路。
 * 追加成功后会异步检查是否需要压缩——调用方无需等待。
 */
export async function appendSpill(
  filePath: string,
  messages: readonly unknown[],
  opts: { compact?: boolean } = {},
): Promise<boolean> {
  if (!messages || messages.length === 0) return true;

  const ok = await serialize(filePath, async () => {
    // v2.4.2 · 刚被删掉的缓存不接受迟到写入（否则会在 purge 之后重建）
    if (isRecentlyDeleted(filePath)) return false;
    try {
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      const payload = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
      await fsp.appendFile(filePath, payload, 'utf8');
      return true;
    } catch {
      return false;
    }
  });

  if (ok && opts.compact !== false) {
    // 不 await：压缩是维护动作，不能拖慢调用方（也不会抛，内部吞异常）
    void maybeCompact(filePath);
  }
  return ok;
}

/**
 * 从文件尾部倒着读到最多 `maxLines` 行 / `maxBytes` 字节。
 *
 * 按 **Buffer 字节**找换行，而不是先 toString：多字节字符被块边界切断时，
 * 先解码会产生 U+FFFD（“汉字变问号”）。
 */
async function readTailLines(
  filePath: string,
  maxLines: number,
  maxBytes: number,
  chunkBytes: number,
): Promise<string[]> {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
  } catch {
    return [];
  }

  try {
    const st = await fh.stat();
    if (st.size === 0) return [];

    const newestFirst: string[] = [];
    let pos = st.size;
    let consumed = 0;
    /** 上一块开头那段“没有换行”的字节，属于更早的一行 */
    let carry = Buffer.alloc(0);

    while (pos > 0 && newestFirst.length < maxLines && consumed < maxBytes) {
      const len = Math.min(chunkBytes, pos);
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      consumed += bytesRead;

      const head = buf.subarray(0, bytesRead);
      const combined = carry.length > 0 ? Buffer.concat([head, carry]) : head;
      let end = combined.length;

      for (let i = combined.length - 1; i >= 0; i--) {
        if (combined[i] !== 0x0a) continue; // '\n'
        const line = combined.subarray(i + 1, end).toString('utf8').trim();
        if (line) newestFirst.push(line);
        end = i;
        if (newestFirst.length >= maxLines) break;
      }
      carry = end > 0 ? combined.subarray(0, end) : Buffer.alloc(0);
    }

    // 文件最开头那一行（可能没有前导换行）
    if (pos === 0 && newestFirst.length < maxLines && carry.length > 0) {
      const line = carry.toString('utf8').trim();
      if (line) newestFirst.push(line);
    }

    return newestFirst.reverse();
  } catch {
    return [];
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 读取尾部最多 `maxLines` 条（按 seq 升序返回）。
 *
 * 坏行直接跳过；淘汰批次可能重复写入同一批消息，这里按 seq 去重。
 */
export async function readTail<T = unknown>(
  filePath: string,
  opts: { maxLines?: number; maxBytes?: number; chunkBytes?: number } = {},
): Promise<T[]> {
  const lines = await readTailLines(
    filePath,
    Math.max(1, opts.maxLines ?? SPILL_DEFAULTS.maxLines),
    Math.max(1, opts.maxBytes ?? SPILL_DEFAULTS.maxBytes),
    Math.max(1024, opts.chunkBytes ?? SPILL_DEFAULTS.readChunkBytes),
  );

  const bySeq = new Map<number, T>();
  const noSeq: T[] = [];
  for (const line of lines) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // 坏行跳过
    }
    if (!row || typeof row !== 'object') continue;
    const seq = (row as { seq?: unknown }).seq;
    if (typeof seq === 'number' && Number.isFinite(seq)) {
      bySeq.set(seq, row as T); // 同 seq 后者覆盖前者（文件里越靠后越新）
    } else {
      noSeq.push(row as T);
    }
  }

  const out = [...bySeq.values()].sort(
    (a, b) => ((a as { seq: number }).seq) - ((b as { seq: number }).seq),
  );
  return noSeq.length > 0 ? [...noSeq, ...out] : out;
}

/**
 * 文件超过阈值时压缩成「尾部一页」。
 *
 * 返回是否真的做了压缩；失败一律 false 且保留原文件（缓存坏了不能影响主链路）。
 */
export async function maybeCompact(
  filePath: string,
  opts: { maxLines?: number; maxBytes?: number; minBytes?: number } = {},
): Promise<boolean> {
  const minBytes = opts.minBytes ?? SPILL_DEFAULTS.compactMinBytes;
  const maxLines = opts.maxLines ?? SPILL_DEFAULTS.maxLines;
  const maxBytes = opts.maxBytes ?? SPILL_DEFAULTS.maxBytes;

  const before = await fsp.stat(filePath).catch(() => null);
  if (!before || before.size <= minBytes) return false;

  return serialize(filePath, async () => {
    // 排队期间可能已被别的任务压缩过，重新判一次
    const st = await fsp.stat(filePath).catch(() => null);
    if (!st || st.size <= minBytes) return false;

    // v2.4.2 · 多读几页再按 seq 取最新。
    // 文件按写入顺序（窗口滚动时淘汰的批次 seq 递增），正常情况尾部就是最新；
    // 多读几页是为了容忍“hydrate 后再淘汰”这类少量重写导致的乱序。
    // 极端乱序（更新行在文件头部且文件超读取上限）会退化为按位置，
    // 但 SQLite 仍是权威副本，丢的只是秒开厚度。
    const rows = await readTail(filePath, {
      maxLines: maxLines * 5,
      maxBytes: Math.max(maxBytes * 3, minBytes * 2),
    });
    // v2.4.2 · 保留集同时受条数与字节约束：只按条数裁的话，
    // 平均 >10KB/条 的线程压缩后仍超阈值（每次 append 都重写 2MB+），
    // 而且 readTail 默认只读 512KB，写进去的 200 条实际也读不回来。
    const keep = takeTailWithinBudget(rows, maxLines, maxBytes);
    // v2.4.2 · 读不到任何完整行（如尾部是 >4MB 的单条）时不要用空集合覆盖原文件，
    // 否则压缩会把整份缓存静默清空。
    if (keep.length === 0) return false;
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      const body = keep.length > 0
        ? keep.map((r) => JSON.stringify(r)).join('\n') + '\n'
        : '';
      await fsp.writeFile(tmp, body, 'utf8');
      await fsp.rename(tmp, filePath);
      return true;
    } catch {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return false;
    }
  });
}

/** 走同一 per-file 队列 + 墓碑的删除（GC 用） */
async function removeQueued(filePath: string): Promise<boolean> {
  return serialize(filePath, async () => {
    try {
      await fsp.rm(filePath, { force: true });
      markDeleted(filePath);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * 删除缓存：`target` 可以是单个文件，也可以是会话目录。
 *
 * 返回删除的文件数。不存在视为成功（幂等）。
 */
export async function purgeSpill(target: string): Promise<number> {
  let st;
  try {
    st = await fsp.stat(target);
  } catch {
    return 0;
  }

  if (!st.isDirectory()) {
    // v2.4.2 · 删除也走同一 per-file 队列：否则在途 append 会把刚删的文件重新建出来
    return serialize(target, async () => {
      try {
        await fsp.rm(target, { force: true });
        // 墓碑阻止 purge 之后到达的 append 重建文件
        markDeleted(target);
        return 1;
      } catch {
        return 0;
      }
    });
  }

  let removed = 0;
  const entries = await fsp.readdir(target, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    removed += await purgeSpill(path.join(target, e.name));
  }
  await fsp.rmdir(target).catch(() => {});
  return removed;
}

interface WalkedFile {
  readonly filePath: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/**
 * 从尾部往前取，直到同时满足条数与字节约束（至少保留 1 条）。
 *
 * 字节按 `JSON.stringify` 后的 UTF-8 长度估算，与写入文件的行长度一致。
 */
function takeTailWithinBudget<T>(
  rows: readonly T[],
  maxLines: number,
  maxBytes: number,
): T[] {
  const picked: T[] = [];
  let bytes = 0;
  for (let i = rows.length - 1; i >= 0 && picked.length < maxLines; i--) {
    const size = Buffer.byteLength(JSON.stringify(rows[i]) ?? '', 'utf8') + 1;
    if (picked.length > 0 && bytes + size > maxBytes) break;
    bytes += size;
    picked.push(rows[i]!);
  }
  return picked.reverse();
}

async function walkFiles(dir: string): Promise<WalkedFile[]> {
  const out: WalkedFile[] = [];
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...await walkFiles(p));
      continue;
    }
    const st = await fsp.stat(p).catch(() => null);
    if (st) out.push({ filePath: p, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

/**
 * 缓存目录 GC（宿主启动时调用一次，不注册定时器 —— 契约 C6）。
 *
 * 1. 删除超期的压缩残留（`*.tmp.<pid>.<ts>`）；
 * 2. 总大小超过预算时，按 mtime 最久优先删到预算以内。
 */
export async function gcSpill(
  workspaceRoot: string,
  opts: { budgetBytes?: number; tmpTtlMs?: number; now?: number } = {},
): Promise<{ deletedFiles: number; freedBytes: number; remainingBytes: number }> {
  const root = spillRootDir(workspaceRoot);
  const budgetBytes = Math.max(1, opts.budgetBytes ?? SPILL_DEFAULTS.budgetBytes);
  const tmpTtlMs = Math.max(0, opts.tmpTtlMs ?? SPILL_DEFAULTS.tmpTtlMs);
  const now = opts.now ?? Date.now();

  const files = await walkFiles(root);
  let deletedFiles = 0;
  let freedBytes = 0;
  const live: WalkedFile[] = [];

  for (const f of files) {
    const isTmp = /\.tmp\.\d+\.\d+$/.test(path.basename(f.filePath));
    if (isTmp && now - f.mtimeMs >= tmpTtlMs) {
      if (await removeQueued(f.filePath)) {
        deletedFiles++;
        freedBytes += f.size;
        continue;
      }
    }
    live.push(f);
  }

  let remainingBytes = live.reduce((s, f) => s + f.size, 0);
  if (remainingBytes > budgetBytes) {
    live.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of live) {
      if (remainingBytes <= budgetBytes) break;
      if (await removeQueued(f.filePath)) {
        deletedFiles++;
        freedBytes += f.size;
        remainingBytes -= f.size;
      }
    }
  }

  return { deletedFiles, freedBytes, remainingBytes };
}

/**
 * 把 `default/` 目录的缓存并入真实会话目录（v2.4.2）。
 *
 * 成因：webview 在无会话时用 `'default'` 兜底（`App.tsx` 的 sidebarSessionId），
 * 而首条消息会新建 `s-xxx`。不迁移的话，这批缓存永远读不到，还会留下孤儿目录。
 *
 * 目标目录已有同名文件时**跳过**（那是更新的缓存，不能被旧文件覆盖）。
 */
export async function migrateDefaultSpillDir(
  workspaceRoot: string,
  sessionId: string,
): Promise<number> {
  if (!sessionId || sessionId === 'default') return 0;

  const from = sessionSpillDir(workspaceRoot, 'default');
  const to = sessionSpillDir(workspaceRoot, sessionId);

  const entries = await fsp.readdir(from, { withFileTypes: true }).catch(() => []);
  if (entries.length === 0) {
    await fsp.rmdir(from).catch(() => {});
    return 0;
  }

  await fsp.mkdir(to, { recursive: true });
  let moved = 0;
  for (const e of entries) {
    if (!e.isFile()) continue;
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    const exists = await fsp.stat(dst).then(() => true, () => false);
    if (exists) continue; // 目标更新，保留目标
    try {
      await fsp.rename(src, dst);
      moved++;
    } catch {
      /* 跨设备/权限问题：留在 default，下次启动再试 */
    }
  }
  await fsp.rmdir(from).catch(() => {});
  return moved;
}
