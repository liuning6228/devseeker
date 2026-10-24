/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Per-path 异步互斥（M5-B3）。
 *
 * 背景：并行工具调用（同一轮的多个 tool_call，或并行可写子代理）可能同时编辑同一个文件。
 * `search_replace` 是「读盘 → 替换 → 写盘」，自己闭环；但 `write_file` 是**整文件覆盖**，
 * 两方都基于各自读到的旧内容写入时，后写者会静默覆盖前者的改动（lost update），
 * 而双方都返回成功——用户只看到一半改动。
 *
 * 方案：编辑类工具在执行前按目标路径排队（进程内、跨 TaskLoop 共享）。
 * 同一路径串行、不同路径并行，不牺牲并发度。
 *
 * 不变量：
 * - 锁只在进程内有效（Extension Host 单线程），不跨进程；
 * - 路径归一化：调用方先经 `resolveLockPath` 解析为绝对 realpath（M6-2 · D-07：
 *   相对路径 / 绝对路径 / 符号链接指向同一文件时必须命中同一把锁），
 *   `lockKey` 再做 resolve + Windows 统一小写；
 * - 释放是幂等的，且只在仍是队尾时清理 key（避免误删后来者的链）。
 */

import { promises as fs } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

const tails = new Map<string, Promise<void>>();

function lockKey(rawPath: string): string {
  const resolved = resolvePath(rawPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * M6-2 · D-07：把工具参数里的 file_path 归一为锁路径。
 *
 * - 相对路径按 workspaceRoot 解析（与工具自身的解析口径一致）；
 * - 文件存在 → realpath；不存在（新建）→ 父目录 realpath + 文件名；都失败 → 绝对路径兜底。
 */
export async function resolveLockPath(filePath: string, workspaceRoot?: string): Promise<string> {
  const abs = isAbsolute(filePath) ? filePath : resolvePath(workspaceRoot ?? process.cwd(), filePath);
  try {
    return await fs.realpath(abs);
  } catch {
    try {
      return join(await fs.realpath(dirname(abs)), basename(abs));
    } catch {
      return resolvePath(abs);
    }
  }
}

/**
 * 申请某路径的独占执行权，返回 release 函数。
 *
 * 调用方必须保证 release 一定被调用（建议 `try/finally`），否则同路径后续写入会永久排队。
 */
export async function acquirePathLock(rawPath: string): Promise<() => void> {
  const key = lockKey(rawPath);
  const prev = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // 队尾 = 等前一个释放 → 等自己释放
  const tail = prev.then(() => held);
  tails.set(key, tail);

  await prev;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (tails.get(key) === tail) tails.delete(key);
  };
}

/** 便捷封装：在指定路径的独占区内执行 `fn` */
export async function withPathLock<T>(rawPath: string, fn: () => Promise<T>): Promise<T> {
  const release = await acquirePathLock(rawPath);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** 测试用：清空所有排队链 */
export function resetPathLocks(): void {
  tails.clear();
}

/** 测试用：当前仍有排队链的路径数 */
export function pendingPathLockCount(): number {
  return tails.size;
}
