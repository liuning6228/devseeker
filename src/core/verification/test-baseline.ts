/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-04 · 任务开始时的测试文件基线快照。
 *
 * 旧实现只在「主 loop 编辑工具即将执行前」记录目标测试文件基线，
 * 因此 bash / 子代理 / 取消后恢复等路径修改测试时完全看不到基线。
 * 本模块在任务开始时扫描工作区内测试文件，供验证门对比任何来源的修改。
 */

import { promises as fs } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isTestPath } from './test-targeting.js';
import { DEFAULT_IGNORE_DIRS } from '../index/scanner.js';

export interface TestFileSnapshot {
  /** relPath(POSIX) → 内容 */
  files: Map<string, string>;
  /** relPath(POSIX) → stat（验证门用于跳过未变化文件） */
  stats: Map<string, { size: number; mtimeMs: number }>;
  /** 超大/超量仓库是否被截断（仍使用已采集部分） */
  complete: boolean;
}

/** 防爆上限：单任务基线不读取过多测试文件（截断时标记 complete=false） */
const MAX_TEST_FILES = 3000;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

export async function snapshotTestFiles(workspaceRoot: string): Promise<TestFileSnapshot> {
  const files = new Map<string, string>();
  const stats = new Map<string, { size: number; mtimeMs: number }>();
  let complete = true;
  let totalBytes = 0;

  async function walk(dir: string): Promise<void> {
    if (!complete) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!complete) return;
      if (entry.isSymbolicLink?.()) continue; // 不跟随软链，避免越界/循环
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(entry.name)) continue;
        await walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = toPosix(relative(workspaceRoot, abs));
      if (!isTestPath(rel)) continue;
      if (files.size >= MAX_TEST_FILES || totalBytes >= MAX_TOTAL_BYTES) {
        complete = false;
        return;
      }
      try {
        const st = await fs.stat(abs);
        if (st.size > MAX_FILE_BYTES) {
          complete = false;
          continue;
        }
        const content = await fs.readFile(abs, 'utf-8');
        files.set(rel, content);
        stats.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += content.length;
      } catch {
        /* 读不到的文件跳过（权限/瞬态） */
      }
    }
  }

  await walk(workspaceRoot);
  return { files, stats, complete };
}
