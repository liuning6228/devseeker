/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Webview 入站消息守卫（M6-4 · D-12）
 *
 * webview 是不可信边界：前端被 XSS / 恶意 markdown 注入后可以 postMessage 任意结构。
 * 此前入口直接 `m as WebviewInboundMessage`，diff 回滚的 `relPath` 也未做工作区边界检查
 * （`path.resolve(wsRoot, '../../x')` 可直达工作区外）。这里只做最小的结构与路径校验，
 * 不改消息协议。
 */

import * as path from 'node:path';

/** 入站消息最小结构：非空对象且带字符串 `type` */
export function isInboundMessage(m: unknown): m is { type: string } {
  return typeof m === 'object' && m !== null && typeof (m as { type?: unknown }).type === 'string';
}

/**
 * 把 webview 传来的相对路径解析为工作区内的绝对路径。
 *
 * 返回 null：无工作区 / relPath 非字符串或为空 / 解析结果不在工作区内（`..` 逃逸、绝对路径、跨盘符）。
 */
export function resolveInsideWorkspace(wsRoot: string | undefined, relPath: unknown): string | null {
  if (!wsRoot || typeof relPath !== 'string' || !relPath.trim()) return null;
  const absPath = path.resolve(wsRoot, relPath);
  const rel = path.relative(wsRoot, absPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return absPath;
}
