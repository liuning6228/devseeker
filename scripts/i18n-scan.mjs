#!/usr/bin/env node
/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * i18n 裸中文扫描器（M7-7 · 治 C8，验收脚本）
 *
 * 目的：守住"已本地化组件不得再残留裸中文"这条底线，同时把尚未抽取的存量中文
 * 作为「残留清单」如实上报（方案 §五 明确不做全量 UI 抽取，故存量只报告、不阻断）。
 *
 * 口径：
 * - 逐文件读源码，先剥离注释（字符串感知的扫描器：`//`、`/* *\/`），保留换行以维持行号；
 * - 剥离后仍含 CJK 的行 = "裸中文"（字符串字面量 / JSX 文本节点里的中文）；
 * - STRICT 名单内的文件必须 0 命中，否则退出码非 0（门禁据此拦回归）；
 * - 非 STRICT 文件命中仅计入 inventory（信息性，不影响退出码）。
 *
 * 用法：
 *   node scripts/i18n-scan.mjs                       # 扫默认目录，报告 inventory + 校验 STRICT
 *   node scripts/i18n-scan.mjs --dir webview-ui/src  # 指定扫描根
 *   node scripts/i18n-scan.mjs --strict <relPath>     # 追加 STRICT 文件（可重复）
 *   node scripts/i18n-scan.mjs --json                 # 机器可读输出
 *   node scripts/i18n-scan.mjs --selftest             # 离线自检（不读仓库）
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

/** CJK 判定：中日韩 ideographs + 常用全角标点 / 假名区。 */
const CJK_RE = /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

/** 扫描时跳过的路径片段（测试、产物、类型声明、依赖）。 */
const SKIP_SEGMENTS = ['node_modules', '__tests__', 'dist', 'out', '.vite'];
const SKIP_EXT = ['.d.ts', '.test.ts', '.test.tsx'];

/**
 * 剥离注释（字符串感知），保留换行以对齐行号。
 * 处理：行注释 `//…`、块注释 `/*… *\/`、以及 `'…"` / `"…"` / `` `…` `` 字符串/模板。
 */
export function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    // 行注释：跳到行尾（保留换行）
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    // 块注释：跳到 */（保留内部换行）
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    // 字符串 / 模板：原样拷贝（内部 // 不算注释）
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i++;
      while (i < n) {
        if (src[i] === '\\') {
          out += src[i] + (src[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** 返回源码（已剥注释）中含 CJK 的行：[{ line, text }]，line 为 1-based。 */
export function scanText(src) {
  const stripped = stripComments(src);
  const hits = [];
  const lines = stripped.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (CJK_RE.test(lines[i])) hits.push({ line: i + 1, text: lines[i].trim() });
  }
  return hits;
}

/** 递归列出目录下待扫描的源文件（绝对路径）。 */
export function collectFiles(dir) {
  const files = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return files;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (SKIP_SEGMENTS.some((s) => full.includes(join(s)))) continue;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      files.push(...collectFiles(full));
    } else if ((name.endsWith('.ts') || name.endsWith('.tsx')) && !SKIP_EXT.some((e) => name.endsWith(e))) {
      files.push(full);
    }
  }
  return files;
}

/** 对一批文件跑扫描，返回 { relPath, hits } 列表（仅含有命中的文件）。 */
export function scanDir(dir) {
  const result = [];
  for (const file of collectFiles(dir)) {
    const src = readFileSync(file, 'utf8');
    const hits = scanText(src);
    if (hits.length > 0) result.push({ relPath: relative(dir, file).replace(/\\/g, '/'), hits });
  }
  return result;
}

/** 默认 STRICT 名单：已接入 i18n 的组件必须 0 裸中文。 */
export const DEFAULT_STRICT = ['components/chat/TaskHeader.tsx'];

function parseArgs(argv) {
  const opts = { dir: 'webview-ui/src', strict: [], json: false, selftest: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') opts.dir = argv[++i];
    else if (a === '--strict') opts.strict.push(argv[++i]);
    else if (a === '--json') opts.json = true;
    else if (a === '--selftest') opts.selftest = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

function selftest() {
  const cases = [
    { src: "// 中文注释\nconst x = 1;", expect: 0 },
    { src: "/* 块注释 中文 */\nconst y = '值';", expect: 1 }, // 字符串里的「值」
    { src: '<span>新会话</span>', expect: 1 },
    { src: "const s = 'plain ascii';", expect: 0 },
  ];
  let ok = true;
  for (const c of cases) {
    const got = scanText(c.src).length;
    const pass = got === c.expect;
    if (!pass) ok = false;
    console.log(`[selftest] ${pass ? 'PASS' : 'FAIL'} expect=${c.expect} got=${got} :: ${JSON.stringify(c.src)}`);
  }
  return ok ? 0 : 1;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selftest) process.exit(selftest());
  if (opts.help) {
    console.log('用法: node scripts/i18n-scan.mjs [--dir <path>] [--strict <relPath>] [--json] [--selftest]');
    return 0;
  }

  const rootDir = join(REPO_ROOT, opts.dir);
  const found = scanDir(rootDir);
  const strictSet = new Set([...DEFAULT_STRICT, ...opts.strict]);

  // 命中 STRICT 名单的文件视为阻断
  const violations = found.filter((f) => strictSet.has(f.relPath));
  const inventory = found.filter((f) => !strictSet.has(f.relPath));

  if (opts.json) {
    process.stdout.write(JSON.stringify({ violations, inventory }, null, 2) + '\n');
  } else {
    const totalInventory = inventory.reduce((n, f) => n + f.hits.length, 0);
    console.log(`i18n-scan · 目录=${opts.dir} · STRICT=${[...strictSet].join(',') || '(none)'}`);
    console.log(`  存量裸中文（信息性，未抽取）：${inventory.length} 文件 / ${totalInventory} 行`);
    if (violations.length === 0) {
      console.log('  STRICT 文件：0 命中 ✓');
    } else {
      console.log(`  ✗ STRICT 文件残留裸中文（阻断）：${violations.length} 文件`);
      for (const v of violations) {
        for (const h of v.hits) console.log(`    ${v.relPath}:${h.line}  ${h.text}`);
      }
    }
  }
  return violations.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main());
}
