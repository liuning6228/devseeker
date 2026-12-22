/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 多根工作区入口（M7-4 · 治 C5）
 *
 * 背景：0.9.9 之前全库 25+ 处硬取 `workspaceFolders?.[0]`，多根工作区被塌成首根 ——
 * 检索、读文件、索引、.devseeker 数据面全部只看第一个根，其余根的文件既搜不到也读不了。
 *
 * 本模块是所有"工作区根"访问的**唯一入口**，把单根假设升级为多根：
 * - `getWorkspaceRoots()` 读出全部根（有序，[0] 为主根）；
 * - `getRootForPath(abs)` 按最长前缀命中某文件所属的根（支持根目录相互嵌套）；
 * - `isInsideAnyRoot(abs)` 取代旧的"只校验在首根内"的路径闸门；
 * - `toRootRelative` / `parseRootRelative` 用 `root:<name>/<rel>` 记法跨根无歧义地标文件。
 *
 * 设计约束：纯函数都以 `roots: readonly WorkspaceRoot[]` 为入参，不直接读 vscode，
 * 从而可在无 IDE 宿主下做白盒单测；`getWorkspaceRoots()` 是唯一触碰 vscode API 的薄封装。
 * 路径归一化在 win32 上不区分大小写（与 path-lock.ts 的 lockKey 口径一致）。
 */

import { isAbsolute, relative, resolve as resolvePath, sep } from 'node:path';
import * as vscode from 'vscode';

/** 一个工作区根：显示名 + 绝对路径（未 realpath，保持与 vscode folder.uri.fsPath 一致） */
export interface WorkspaceRoot {
  readonly name: string;
  readonly fsPath: string;
}

/** 归一化用于比较：绝对化 + 去掉尾部分隔符 + win32 小写 */
function normForCompare(p: string): string {
  let s = resolvePath(p);
  // 去尾部分隔符（根路径 "/opt/repo/" 与 "/opt/repo" 视为同一）
  while (s.length > 1 && (s.endsWith('/') || s.endsWith(sep))) {
    s = s.slice(0, -1);
  }
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

/** `abs` 是否落在 `root` 内（含等于根本身）。用 relative() 判定，避免 startsWith 前缀误命中（/foo 命中 /foobar） */
export function isInsideRoot(abs: string, rootFsPath: string): boolean {
  const rel = relative(normForCompare(rootFsPath), normForCompare(abs));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** `abs` 是否落在任意一个根内（多根路径闸门，取代旧的"仅首根"校验） */
export function isInsideAnyRoot(abs: string, roots: readonly WorkspaceRoot[]): boolean {
  return roots.some((r) => isInsideRoot(abs, r.fsPath));
}

/**
 * 命中 `abs` 所属的根；多个根前缀重叠时取"最深"（fsPath 最长）的那个，
 * 保证嵌套工作区里子根优先于父根。不在任何根内返回 undefined。
 */
export function getRootForPath(
  abs: string,
  roots: readonly WorkspaceRoot[],
): WorkspaceRoot | undefined {
  let best: WorkspaceRoot | undefined;
  let bestLen = -1;
  for (const r of roots) {
    if (!isInsideRoot(abs, r.fsPath)) continue;
    const len = normForCompare(r.fsPath).length;
    if (len > bestLen) {
      best = r;
      bestLen = len;
    }
  }
  return best;
}

/** 主根 = roots[0]（无根时 undefined）。数据面（SQLite/会话库）固定挂主根 */
export function primaryRoot(roots: readonly WorkspaceRoot[]): WorkspaceRoot | undefined {
  return roots[0];
}

/** 绝对路径 → 跨根无歧义记法 `root:<name>/<rel>`（rel 用正斜杠）。不在任何根内返回 undefined */
export function toRootRelative(abs: string, roots: readonly WorkspaceRoot[]): string | undefined {
  const root = getRootForPath(abs, roots);
  if (!root) return undefined;
  let rel = relative(normForCompare(root.fsPath), normForCompare(abs));
  rel = rel.split(sep).join('/');
  return rel === '' ? `root:${root.name}` : `root:${root.name}/${rel}`;
}

/** `root:<name>/<rel>` 记法 → 绝对路径。name 未知或记法不合法返回 undefined */
export function parseRootRelative(
  token: string,
  roots: readonly WorkspaceRoot[],
): string | undefined {
  if (!token.startsWith('root:')) return undefined;
  const rest = token.slice('root:'.length);
  const slash = rest.indexOf('/');
  const name = slash < 0 ? rest : rest.slice(0, slash);
  const tail = slash < 0 ? '' : rest.slice(slash + 1);
  const root = roots.find((r) => r.name === name);
  if (!root) return undefined;
  if (tail === '') return resolvePath(root.fsPath);
  return resolvePath(root.fsPath, tail.split('/').join(sep));
}

/**
 * 读取当前全部工作区根（唯一触碰 vscode API 处）。
 *
 * @param folders 可注入以脱离 vscode 单测；缺省读 `vscode.workspace.workspaceFolders`
 */
export function getWorkspaceRoots(
  folders?: readonly { name: string; uri: { fsPath: string } }[] | undefined,
): WorkspaceRoot[] {
  const src = folders ?? vscode.workspace.workspaceFolders ?? [];
  return src.map((f) => ({ name: f.name, fsPath: f.uri.fsPath }));
}

/** 便捷：主根的 fsPath（无工作区时 undefined）。旧代码 `workspaceFolders?.[0]?.uri.fsPath` 的统一替代 */
export function getPrimaryRootPath(
  folders?: readonly { name: string; uri: { fsPath: string } }[] | undefined,
): string | undefined {
  return primaryRoot(getWorkspaceRoots(folders))?.fsPath;
}
