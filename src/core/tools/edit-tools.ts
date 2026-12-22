/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 编辑工具名单（单一事实来源）
 *
 * 会真实改动工作区文件的工具集合。此前该集合在
 * `task/loop.ts`、`tools/debug-mode-gate.ts` 以及 loop 内多处硬编码
 * filter 中各自维护，导致 append_file / delete_file 在部分链路被漏判
 * （编辑后诊断不注入、验证门可被绕过）。
 *
 * 新增编辑类工具时**只改这里**（目标路径解析见 extractEditTargets）。
 */
import { extractPatchPaths } from './patch-format.js';

export const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'search_replace',
  'write_file',
  'append_file',
  'delete_file',
  'apply_patch',
]);

/** 是否为编辑工具 */
export function isEditTool(name: string): boolean {
  return EDIT_TOOL_NAMES.has(name);
}

/**
 * 统一提取一次编辑调用的目标路径（单文件工具 + 多文件 apply_patch）。
 * 解析不到返回空数组；调用方按各自安全语义保守处理（scope guard 拒绝、
 * checkpoint/诊断跳过等）。
 */
export function extractEditTargets(
  name: string,
  args: Record<string, unknown> | undefined,
): string[] {
  if (!args || typeof args !== 'object') return [];
  const toolName = String(name ?? '').toLowerCase();
  if (toolName === 'apply_patch') {
    const patch = typeof args.patch === 'string' ? args.patch : '';
    return extractPatchPaths(patch);
  }
  const out: string[] = [];
  for (const key of ['file_path', 'path', 'target_file'] as const) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  return Array.from(new Set(out));
}
