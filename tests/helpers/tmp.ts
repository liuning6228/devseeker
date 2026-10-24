/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 测试临时目录工具
 *
 * 统一 `mkdtemp` 的创建与回收：`makeTempDir()` 建出的目录会在**本测试文件结束时
 * 自动删除**（模块加载时注册 `afterAll`），因此不需要每个用例手写清理。
 * 之前各文件各写一套 afterAll，漏写的文件每跑一次全量就在 temp 下留一堆
 * `graph-test-*` / `sst-*` / `svt-*` 空壳目录。
 *
 * 清理失败只吞掉错误：Windows 下进程句柄释放有延迟，删不掉不代表用例失败
 * （真正的进程泄漏由 terminal-pool 的整树终止用例守住）。
 */

import { promises as fs, mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll } from 'vitest';

const created: string[] = [];

/** 创建测试临时目录（本测试文件结束后自动删除） */
export async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/** 同步版（用于 `beforeAll` 之外的同步 setup） */
export function makeTempDirSync(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterAll(async () => {
  const dirs = created.splice(0, created.length);
  for (const dir of dirs) {
    try {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* ignore：临时目录由 OS 兜底清理 */
    }
  }
});
