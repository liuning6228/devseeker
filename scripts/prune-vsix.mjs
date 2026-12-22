#!/usr/bin/env node
/**
 * prune-vsix.mjs —— 只保留最近 N 个版本的 VSIX。
 *
 * 默认保留最近 2 个版本；同一版本的 4 个平台文件一起保留。
 * 只删除工作区文件，不重写 git 历史；历史 LFS 对象仍需平台侧 Compact。
 */

import { readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const VSIX_RE = /^devseeker-(\d+)\.(\d+)\.(\d+)-(.+)\.vsix$/;

export function parseVsixName(name) {
  const match = VSIX_RE.exec(name);
  if (!match) return undefined;
  return {
    name,
    version: `${match[1]}.${match[2]}.${match[3]}`,
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    target: match[4],
  };
}

export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** 返回应删除的文件名；keepVersions 至少为 1。 */
export function selectVsixToRemove(names, keepVersions = 2) {
  const parsed = names.map(parseVsixName).filter(Boolean);
  const versions = new Map();
  for (const item of parsed) {
    if (!versions.has(item.version)) versions.set(item.version, item.parts);
  }
  const keep = new Set(
    [...versions.entries()]
      .sort((a, b) => compareVersions(b[1], a[1]))
      .slice(0, Math.max(1, Math.floor(keepVersions)))
      .map(([version]) => version),
  );
  return parsed.filter((item) => !keep.has(item.version)).map((item) => item.name);
}

function parseArgs(argv) {
  let keep = 2;
  let dryRun = false;
  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--keep=')) {
      const value = Number(arg.slice('--keep='.length));
      if (Number.isInteger(value) && value >= 1) keep = value;
    }
  }
  return { keep, dryRun };
}

function main() {
  const { keep, dryRun } = parseArgs(process.argv.slice(2));
  const files = readdirSync(ROOT).filter((name) => VSIX_RE.test(name));
  const remove = selectVsixToRemove(files, keep);
  if (remove.length === 0) {
    console.log(`[vsix] 当前只有 ${new Set(files.map((f) => parseVsixName(f)?.version)).size} 个版本，无需清理。`);
    return;
  }
  for (const name of remove) {
    if (dryRun) {
      console.log(`[vsix] would remove ${name}`);
    } else {
      unlinkSync(join(ROOT, name));
      console.log(`[vsix] removed ${name}`);
    }
  }
  console.log(`[vsix] 保留最近 ${keep} 个版本；${dryRun ? '未删除文件' : `已删除 ${remove.length} 个文件`}。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
