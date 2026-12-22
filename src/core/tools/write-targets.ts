/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11 · 写工具目标路径解析（从 panel.ts 拆出）：
 * 把 args 中的编辑目标（单文件工具 file_path / 多文件 apply_patch）解析为
 * 工作区内相对/绝对路径对，供 diff pending / checkpoint 等消费。
 */

import * as path from 'node:path';
import { extractEditTargets } from './edit-tools.js';

export interface ResolvedWriteTarget {
  relPath: string;
  absPath: string;
}

export function resolveWriteTargets(
  toolName: string,
  args: unknown,
  workspaceRoot: string,
): ResolvedWriteTarget[] {
  if (!args || typeof args !== 'object') return [];
  const rec = args as Record<string, unknown>;
  const rawTargets = extractEditTargets(toolName, rec);
  const out: ResolvedWriteTarget[] = [];
  const seen = new Set<string>();
  for (const raw of rawTargets) {
    if (typeof raw !== 'string' || !raw) continue;
    const posix = raw.replace(/\\/g, '/');
    if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) continue; // 绝对路径
    if (posix.split('/').some((seg) => seg === '..')) continue; // 穿越
    if (seen.has(posix)) continue;
    seen.add(posix);
    out.push({ relPath: posix, absPath: path.join(workspaceRoot, posix) });
  }
  return out;
}
