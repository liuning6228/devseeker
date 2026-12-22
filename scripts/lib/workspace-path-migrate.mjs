/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 工作区陈旧路径迁移（脚本库，可被 CLI 与单测复用）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

const ABS_PATH_TOKEN_RE = /(?<![\w./-])((?:\/[A-Za-z0-9._-]+){2,})(?![\w./-])/g;

/**
 * 只替换「basename 与当前工作区相同、且路径不存在」的旧绝对路径。
 * 与 src/core/memory/path-normalize.ts 保持同一口径。
 */
export function normalizeStaleWorkspacePaths(text, workspaceRoot) {
  if (typeof text !== 'string' || !text || !workspaceRoot) return text;
  const root = String(workspaceRoot).replace(/[\\/]+$/, '');
  if (!path.isAbsolute(root)) return text;
  const base = path.basename(root);
  if (!base) return text;

  return text.replace(ABS_PATH_TOKEN_RE, (match, candidate) => {
    const marker = `/${base}`;
    const idx = candidate.indexOf(marker);
    if (idx < 0) return match;
    const after = idx + marker.length;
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

function normalizeRecord(record, workspaceRoot) {
  // 只迁移 workspace 作用域；global 记忆可能引用其它同名项目，不能盲目改写。
  if (record && typeof record === 'object' && record.scope && record.scope !== 'workspace') {
    return { changed: false, record };
  }
  let changed = false;
  const next = { ...record };
  if (typeof next.title === 'string') {
    const v = normalizeStaleWorkspacePaths(next.title, workspaceRoot);
    if (v !== next.title) { next.title = v; changed = true; }
  }
  if (typeof next.content === 'string') {
    const v = normalizeStaleWorkspacePaths(next.content, workspaceRoot);
    if (v !== next.content) { next.content = v; changed = true; }
  }
  if (Array.isArray(next.keywords)) {
    const v = next.keywords.map((k) => normalizeStaleWorkspacePaths(k, workspaceRoot));
    if (v.some((x, i) => x !== next.keywords[i])) { next.keywords = v; changed = true; }
  }
  return { changed, record: next };
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function backupFile(file, stamp) {
  const backup = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, backup);
  return backup;
}

/**
 * 迁移 memories.jsonl。
 * @returns {{file:string, scanned:number, changed:number, invalid:number, backup?:string, dryRun:boolean}}
 */
export function migrateMemoryFile(file, workspaceRoot, opts = {}) {
  const dryRun = !!opts.dryRun;
  if (!fs.existsSync(file)) {
    return { file, scanned: 0, changed: 0, invalid: 0, dryRun };
  }
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split(/\r?\n/);
  const out = [];
  let scanned = 0;
  let changed = 0;
  let invalid = 0;

  for (const line of lines) {
    if (!line.trim()) { out.push(line); continue; }
    scanned++;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      invalid++;
      out.push(line);
      continue;
    }
    const normalized = normalizeRecord(record, workspaceRoot);
    if (normalized.changed) changed++;
    out.push(normalized.changed ? JSON.stringify(normalized.record) : line);
  }

  let backup;
  if (!dryRun && changed > 0) {
    const stamp = opts.stamp ?? timestamp();
    backup = backupFile(file, stamp);
    try {
      fs.writeFileSync(file, out.join('\n'), 'utf8');
    } catch (e) {
      // 写失败则从备份恢复，避免留下半截文件。
      try { fs.copyFileSync(backup, file); } catch { /* best effort */ }
      throw e;
    }
  }
  return { file, scanned, changed, invalid, ...(backup ? { backup } : {}), dryRun };
}

/** 迁移一组文本文件（如 .devseeker/specs 下的 md）。 */
export function migrateTextFiles(files, workspaceRoot, opts = {}) {
  const dryRun = !!opts.dryRun;
  const results = [];
  const stamp = opts.stamp ?? timestamp();
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const before = fs.readFileSync(file, 'utf8');
    const after = normalizeStaleWorkspacePaths(before, workspaceRoot);
    const changed = after !== before;
    let backup;
    if (changed && !dryRun) {
      backup = backupFile(file, stamp);
      try {
        fs.writeFileSync(file, after, 'utf8');
      } catch (e) {
        try { fs.copyFileSync(backup, file); } catch { /* best effort */ }
        throw e;
      }
    }
    results.push({ file, changed, ...(backup ? { backup } : {}), dryRun });
  }
  return results;
}

/** 递归收集目录下指定扩展名的文件。 */
export function collectFiles(root, exts = ['.md']) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (exts.some((ext) => entry.name.toLowerCase().endsWith(ext))) out.push(full);
    }
  };
  walk(root);
  return out;
}
