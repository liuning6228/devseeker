/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * Apply-Patch 格式解析与纯内存应用（WP-06）。
 *
 * 支持的补丁格式（对齐 Codex apply_patch 风格）：
 *
 *   *** Begin Patch
 *   *** Add File: src/new.ts
 *   +export const x = 1;
 *   *** Update File: src/a.ts
 *   @@ optional context
 *    unchanged line
 *   -old line
 *   +new line
 *   *** Delete File: src/old.ts
 *   *** End Patch
 *
 * Update File 的每个 hunk 以 @@ 分隔；行首 ' ' 为上下文、'-' 删除、'+' 新增。
 * 本模块不做文件系统 I/O（便于单测与跨工具复用）。
 */

export interface PatchHunk {
  /** @@ 后的可选说明文本 */
  header?: string;
  oldLines: string[];
  newLines: string[];
}

export type PatchOperation =
  | { kind: 'add'; path: string; lines: string[] }
  | { kind: 'update'; path: string; hunks: PatchHunk[] }
  | { kind: 'delete'; path: string };

export interface ParsedPatch {
  operations: PatchOperation[];
}

export interface PatchFileChange {
  path: string;
  kind: 'add' | 'update' | 'delete';
  before: string | null;
  after: string | null;
}

export class PatchFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchFormatError';
  }
}

export class PatchApplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchApplyError';
  }
}

const FILE_HEADER_RE = /^\*\*\*\s+(Add File|Update File|Delete File):\s*(.+?)\s*$/;

function normalizePatchText(patch: string): string[] {
  return patch.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

function parseUpdateHunks(path: string, lines: readonly string[]): PatchHunk[] {
  const hunks: PatchHunk[] = [];
  let current: PatchHunk | null = null;
  let sawContent = false;

  const finish = () => {
    if (!current) return;
    if (current.oldLines.length === 0) {
      throw new PatchFormatError(`Update File ${path}: hunk 缺少上下文/删除行（无法定位插入点）`);
    }
    if (current.oldLines.join('\n') === current.newLines.join('\n')) {
      throw new PatchFormatError(`Update File ${path}: hunk 没有任何变化`);
    }
    hunks.push(current);
    current = null;
  };

  for (const line of lines) {
    if (line.startsWith('@@')) {
      finish();
      current = {
        ...(line.slice(2).trim() ? { header: line.slice(2).trim() } : {}),
        oldLines: [],
        newLines: [],
      };
      sawContent = true;
      continue;
    }
    if (line.startsWith('\\')) continue; // "\ No newline at end of file" 等标记忽略
    if (line === '') {
      if (!current) continue;
      current.oldLines.push('');
      current.newLines.push('');
      sawContent = true;
      continue;
    }
    const prefix = line[0];
    const rest = line.slice(1);
    if (prefix === ' ') {
      if (!current) current = { oldLines: [], newLines: [] };
      current.oldLines.push(rest);
      current.newLines.push(rest);
      sawContent = true;
    } else if (prefix === '-') {
      if (!current) current = { oldLines: [], newLines: [] };
      current.oldLines.push(rest);
      sawContent = true;
    } else if (prefix === '+') {
      if (!current) current = { oldLines: [], newLines: [] };
      current.newLines.push(rest);
      sawContent = true;
    } else {
      throw new PatchFormatError(
        `Update File ${path}: 无法识别的 hunk 行前缀（应为空格/+/-/@）：${line.slice(0, 80)}`,
      );
    }
  }
  finish();
  if (!sawContent || hunks.length === 0) {
    throw new PatchFormatError(`Update File ${path}: 缺少 hunk`);
  }
  return hunks;
}

/** 解析 apply_patch 文本；格式非法抛出 PatchFormatError */
export function parseApplyPatch(patch: string): ParsedPatch {
  if (typeof patch !== 'string' || patch.trim().length === 0) {
    throw new PatchFormatError('patch 不能为空');
  }
  const rawLines = normalizePatchText(patch);
  const beginIdx = rawLines.findIndex((l) => l.trim() === '*** Begin Patch');
  const endIdx = rawLines.map((l) => l.trim()).lastIndexOf('*** End Patch');
  if (beginIdx < 0) throw new PatchFormatError('缺少 *** Begin Patch 起始标记');
  if (endIdx < 0) throw new PatchFormatError('缺少 *** End Patch 结束标记');
  if (endIdx <= beginIdx) throw new PatchFormatError('*** End Patch 必须位于 *** Begin Patch 之后');

  const body = rawLines.slice(beginIdx + 1, endIdx);
  const operations: PatchOperation[] = [];
  const seenPaths = new Set<string>();

  let i = 0;
  while (i < body.length) {
    const line = body[i]!;
    if (line.trim() === '') {
      i++;
      continue;
    }
    const m = FILE_HEADER_RE.exec(line);
    if (!m) {
      throw new PatchFormatError(`无法识别的补丁指令：${line.slice(0, 100)}`);
    }
    const action = m[1]!;
    const path = m[2]!.trim();
    if (!path) throw new PatchFormatError(`${action}: 路径不能为空`);
    if (seenPaths.has(path)) {
      throw new PatchFormatError(`同一路径在 patch 中出现多次：${path}`);
    }
    seenPaths.add(path);
    i++;

    const section: string[] = [];
    while (i < body.length && !FILE_HEADER_RE.test(body[i]!)) {
      section.push(body[i]!);
      i++;
    }
    // 去掉尾部空行（多为排版空白）
    while (section.length > 0 && section[section.length - 1]!.trim() === '') section.pop();

    if (action === 'Add File') {
      const contentLines: string[] = [];
      for (const l of section) {
        if (!l.startsWith('+')) {
          throw new PatchFormatError(`Add File ${path}: 内容行必须以 '+' 开头：${l.slice(0, 80)}`);
        }
        contentLines.push(l.slice(1));
      }
      operations.push({ kind: 'add', path, lines: contentLines });
    } else if (action === 'Update File') {
      operations.push({ kind: 'update', path, hunks: parseUpdateHunks(path, section) });
    } else {
      if (section.length > 0) {
        throw new PatchFormatError(`Delete File ${path}: 不应包含内容行`);
      }
      operations.push({ kind: 'delete', path });
    }
  }

  if (operations.length === 0) {
    throw new PatchFormatError('patch 中没有任何文件操作');
  }
  return { operations };
}

/**
 * 从 patch 文本中提取涉及的所有路径（用于 scope guard / checkpoint / 锁）。
 * 解析失败时退回按文件头正则提取，保证安全边界不会因格式错误而漏判。
 */
export function extractPatchPaths(patch: string): string[] {
  if (typeof patch !== 'string' || !patch.trim()) return [];
  try {
    const parsed = parseApplyPatch(patch);
    return Array.from(new Set(parsed.operations.map((op) => op.path)));
  } catch {
    const out: string[] = [];
    for (const line of normalizePatchText(patch)) {
      const m = FILE_HEADER_RE.exec(line.trim());
      if (m && m[2]?.trim()) out.push(m[2].trim());
    }
    return Array.from(new Set(out));
  }
}

function splitLinesForEdit(text: string): { lines: string[]; eol: string; trailingNewline: boolean } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const normalized = text.replace(/\r\n/g, '\n');
  const trailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (trailingNewline) lines.pop();
  return { lines, eol, trailingNewline };
}

function findBlock(
  lines: readonly string[],
  target: readonly string[],
  start: number,
  trimEnd: boolean,
): number {
  const n = target.length;
  if (n === 0) return -1;
  for (let i = start; i + n <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < n; j++) {
      const a = lines[i + j]!;
      const b = target[j]!;
      if (trimEnd ? a.trimEnd() !== b.trimEnd() : a !== b) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function applyHunksToText(original: string, hunks: readonly PatchHunk[], path: string): string {
  const { lines, eol, trailingNewline } = splitLinesForEdit(original);
  let cursor = 0;
  for (const hunk of hunks) {
    let found = findBlock(lines, hunk.oldLines, cursor, false);
    if (found < 0) found = findBlock(lines, hunk.oldLines, cursor, true);
    if (found < 0) {
      const preview = hunk.oldLines.slice(0, 3).join('\\n').slice(0, 160);
      throw new PatchApplyError(
        `Update File ${path}: hunk 无法匹配（自第 ${cursor + 1} 行起未找到上下文：${preview}）`,
      );
    }
    lines.splice(found, hunk.oldLines.length, ...hunk.newLines);
    cursor = found + hunk.newLines.length;
  }
  return lines.join(eol) + (trailingNewline ? eol : '');
}

/**
 * 在内存中对 patch 求值：返回每个文件变更前后的内容。
 * @param readFile 读取当前文件内容；不存在返回 null
 */
export function applyParsedPatch(
  parsed: ParsedPatch,
  readFile: (relPath: string) => string | null,
): PatchFileChange[] {
  const changes: PatchFileChange[] = [];
  for (const op of parsed.operations) {
    const before = readFile(op.path);
    if (op.kind === 'add') {
      if (before !== null) {
        throw new PatchApplyError(`Add File ${op.path}: 文件已存在`);
      }
      const after = op.lines.length > 0 ? `${op.lines.join('\n')}\n` : '';
      changes.push({ path: op.path, kind: 'add', before: null, after });
    } else if (op.kind === 'delete') {
      if (before === null) {
        throw new PatchApplyError(`Delete File ${op.path}: 文件不存在`);
      }
      changes.push({ path: op.path, kind: 'delete', before, after: null });
    } else {
      if (before === null) {
        throw new PatchApplyError(`Update File ${op.path}: 文件不存在`);
      }
      const after = applyHunksToText(before, op.hunks, op.path);
      if (after === before) {
        throw new PatchApplyError(`Update File ${op.path}: 应用后内容无变化`);
      }
      changes.push({ path: op.path, kind: 'update', before, after });
    }
  }
  return changes;
}
