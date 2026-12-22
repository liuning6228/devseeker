/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 跨进程文件锁（记忆 JSONL 的 read-modify-write 保护）。
 *
 * 不使用 flock：VS Code 扩展宿主在 Windows/macOS/Linux 上都需要可用，
 * 且 Node 标准库没有跨平台锁原语。这里用 `open(..., 'wx')` 原子创建锁文件，
 * 失败时等待并检查 stale lock；释放时校验随机 token，避免误删别人持有的锁。
 */

import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

const DEFAULT_STALE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const RETRY_MIN_MS = 5;
const RETRY_JITTER_MS = 20;

export interface FileLockOptions {
  /** 锁文件超过该时长未更新即视为 stale（默认 30s） */
  staleMs?: number;
  /** 获取锁的总超时（默认 10s） */
  timeoutMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 在跨进程互斥下执行 fn。锁文件路径为 `${file}.lock`。
 * 注意：调用方仍应使用进程内队列，减少同进程竞争与系统调用。
 */
export async function withFileLock<T>(
  file: string,
  fn: () => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  const resolved = path.resolve(file);
  const lockPath = `${resolved}.lock`;
  const staleMs = Math.max(1000, opts.staleMs ?? DEFAULT_STALE_MS);
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${Date.now()}:${randomUUID()}`;

  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx');
      try {
        await handle.writeFile(token, 'utf-8');
      } finally {
        await handle.close();
      }
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw e;

      // stale lock：持有者进程崩溃/被杀时留下的文件。检查 mtime 后再删除，
      // 避免两个等待者同时删除后又互相踩踏。
      try {
        const st = await fs.stat(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          await fs.unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // 锁刚被释放：直接重试
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`获取记忆文件锁超时：${lockPath}`);
      }
      await sleep(RETRY_MIN_MS + Math.random() * RETRY_JITTER_MS);
    }
  }

  try {
    return await fn();
  } finally {
    // 只有 token 匹配才删除：极端情况下（长写入超过 staleMs）锁可能已被别人接管，
    // 此时不能误删新的持锁者。
    try {
      const current = await fs.readFile(lockPath, 'utf-8');
      if (current === token) await fs.unlink(lockPath);
    } catch {
      /* 锁文件已被清理 */
    }
  }
}
