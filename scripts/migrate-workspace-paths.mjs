#!/usr/bin/env node
/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 把 .devseeker 内残留的旧工作区绝对路径迁移到当前工作区根。
 *
 * 用法：
 *   node scripts/migrate-workspace-paths.mjs --root /path/to/workspace
 *   node scripts/migrate-workspace-paths.mjs --root /path/to/workspace --dry-run
 *   node scripts/migrate-workspace-paths.mjs --root /path/to/workspace --include-specs
 *
 * 默认只处理 <root>/.devseeker/memories.jsonl；--include-specs 额外处理
 * <root>/.devseeker/specs 下的 Markdown。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  collectFiles,
  migrateMemoryFile,
  migrateTextFiles,
} from './lib/workspace-path-migrate.mjs';

function parseArgs(argv) {
  const out = { root: process.cwd(), dryRun: false, includeSpecs: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[++i];
      if (value) out.root = value;
      else out.invalid = '--root 需要一个工作区路径';
    } else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--include-specs') out.includeSpecs = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法: node scripts/migrate-workspace-paths.mjs --root <workspace> [--dry-run] [--include-specs]`);
    return;
  }
  if (args.invalid) {
    console.error(args.invalid);
    process.exitCode = 1;
    return;
  }
  const root = path.resolve(args.root);
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(root).isDirectory();
  } catch { /* 不存在/无权限 */ }
  if (!isDirectory) {
    console.error(`工作区不存在或不是目录: ${root}`);
    process.exitCode = 1;
    return;
  }

  const devseekerDir = path.join(root, '.devseeker');
  const memoryFile = path.join(devseekerDir, 'memories.jsonl');
  console.log(`工作区根: ${root}`);
  console.log(`模式: ${args.dryRun ? 'dry-run（不写盘）' : '写入（自动备份）'}`);
  console.log('提示: 建议先关闭该工作区的 DevSeeker 面板/扩展，避免与 MemoryStore 并发写。');

  const mem = migrateMemoryFile(memoryFile, root, { dryRun: args.dryRun });
  if (mem.scanned === 0) {
    console.log(`- ${memoryFile}: 未找到或为空，跳过`);
  } else {
    console.log(
      `- ${memoryFile}: 扫描 ${mem.scanned} 条，改写 ${mem.changed} 条`
        + (mem.invalid ? `，JSON 无效 ${mem.invalid} 条` : '')
        + (mem.backup ? `，备份 ${mem.backup}` : ''),
    );
  }

  if (args.includeSpecs) {
    const specDir = path.join(devseekerDir, 'specs');
    const specFiles = collectFiles(specDir, ['.md']);
    const results = migrateTextFiles(specFiles, root, { dryRun: args.dryRun });
    const changed = results.filter((r) => r.changed).length;
    console.log(`- ${specDir}: 扫描 ${results.length} 个文件，改写 ${changed} 个`);
    for (const r of results.filter((x) => x.changed)) {
      console.log(`  * ${path.relative(root, r.file)}` + (r.backup ? `（备份 ${path.basename(r.backup)}）` : ''));
    }
  }
}

main();
