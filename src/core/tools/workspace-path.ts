/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 工作区路径安全（单一事实源）
 *
 * 所有读写/删除/补丁工具共用同一套 realpath 语义，避免各工具各自实现
 * 导致「符号链接 + 新建多级目录」这类路径逃逸回归。
 */

import { promises as fs } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve as resolvePath } from 'node:path';

/**
 * 安全地获取路径的 realpath。若路径不存在，则向上层逐级查找已存在的父目录做 realpath，
 * 再把缺失的尾段拼回去，确保前缀与 workspaceRoot 的 realpath 一致
 * （同时解决 macOS /var → /private/var 等符号链接差异）。
 */
export async function safeRealpath(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    let dir = p;
    const tail: string[] = [];
    for (;;) {
      const parent = dirname(dir);
      if (parent === dir) break; // 到达根
      tail.unshift(basename(dir));
      dir = parent;
      try {
        const dirReal = await fs.realpath(dir);
        return resolvePath(dirReal, ...tail);
      } catch {
        continue;
      }
    }
    return resolvePath(p);
  }
}

/**
 * 目标 realpath 是否严格位于工作区 realpath 之内。
 * 旧实现大量使用 `startsWith`，会把 /ws 与 /ws2 误判为同源；这里统一用 relative 判断。
 */
export function isInsideWorkspace(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}
