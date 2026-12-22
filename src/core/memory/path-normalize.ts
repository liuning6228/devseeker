/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 工作区路径归一化。
 *
 * 场景：工作区从 `/home/liuning/workplace/DraftPort` 迁到
 * `/home/liuning/workspace/DraftPort` 后，记忆/断点里仍保留旧绝对路径。
 * 模型被注入旧路径后会反复执行 `pwd; ls -d 旧路径` 去验证，
 * `ls -d` 对不存在路径返回非 0 → 被记为工具失败 → 换一种写法继续试 → 死循环。
 *
 * 这里只在「路径 basename 与当前工作区相同，且该路径不存在」时替换为当前根，
 * 已存在的路径与工作区外路径保持不变。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

// 至少两段路径（`/a/b`），且前后不是路径字符：避免把 `/DraftPort` 或 URL 片段误判。
const ABS_PATH_TOKEN_RE = /(?<![\w./-])((?:\/[A-Za-z0-9._-]+){2,})(?![\w./-])/g;

export function normalizeStaleWorkspacePaths(text: string, workspaceRoot?: string): string {
  if (!text || !workspaceRoot) return text;
  const root = workspaceRoot.replace(/[\\/]+$/, '');
  if (!path.isAbsolute(root)) return text;
  const base = path.basename(root);
  if (!base) return text;

  return text.replace(ABS_PATH_TOKEN_RE, (match, candidate: string) => {
    const marker = `/${base}`;
    const idx = candidate.indexOf(marker);
    if (idx < 0) return match;
    const after = idx + marker.length;
    // 必须是完整路径段：/.../DraftPort 或 /.../DraftPort/...
    if (candidate.length !== after && candidate[after] !== '/') return match;
    const candidateRoot = candidate.slice(0, after);
    if (candidateRoot === root) return match;
    try {
      if (fs.existsSync(candidateRoot)) return match;
    } catch {
      return match;
    }
    return `${root}${candidate.slice(after)}`;
  });
}

export function normalizeMemoryRecordPaths<
  T extends { title: string; content: string; keywords?: readonly string[] },
>(record: T, workspaceRoot?: string): T {
  if (!workspaceRoot) return record;
  const title = normalizeStaleWorkspacePaths(record.title, workspaceRoot);
  const content = normalizeStaleWorkspacePaths(record.content, workspaceRoot);
  const keywords = record.keywords
    ? record.keywords.map((k) => normalizeStaleWorkspacePaths(k, workspaceRoot))
    : record.keywords;
  if (title === record.title && content === record.content && keywords === record.keywords) {
    return record;
  }
  return {
    ...record,
    title,
    content,
    ...(keywords ? { keywords } : {}),
  };
}
