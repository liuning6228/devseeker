/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-7 · i18n 裸中文扫描器验收测试（scripts/i18n-scan.mjs）
 *
 * 覆盖：
 * - stripComments 剥离行/块注释后不含中文，字符串里的中文保留；
 * - scanText 能命中字符串字面量与 JSX 文本节点的裸中文；
 * - 真实仓库 STRICT 文件（TaskHeader.tsx）经本地化后 0 裸中文命中（守门底线）。
 *
 * 说明：脚本带 shebang，vitest 不能直接 import（SyntaxError）→ spawn 干净 node 交叉调用（对齐既有 scripts 测试模式）。
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCAN_SCRIPT = join(REPO_ROOT, 'scripts', 'i18n-scan.mjs');

/** spawn node import 被 guard 的 mjs，对给定源码跑 stripComments + scanText，返回命中行数与剥离结果。 */
function probeScan(src: string): { stripped: string; hitCount: number } {
  const code =
    `import(${JSON.stringify(pathToFileURL(SCAN_SCRIPT).href)}).then(m=>` +
    `process.stdout.write(JSON.stringify({ stripped: m.stripComments(${JSON.stringify(src)}), hitCount: m.scanText(${JSON.stringify(src)}).length })));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  return JSON.parse(out);
}

describe('i18n-scan · 注释剥离与裸中文识别', () => {
  it('行/块注释里的中文被剥离，不算命中', () => {
    const { stripped, hitCount } = probeScan('// 中文注释\nconst x = 1;\n/* 又是 中文 */\n');
    expect(hitCount).toBe(0);
    expect(stripped).not.toContain('中文');
  });

  it('字符串字面量里的中文保留并命中', () => {
    const { hitCount } = probeScan("const label = '确认删除';");
    expect(hitCount).toBe(1);
  });

  it('JSX 文本节点的中文命中', () => {
    const { hitCount } = probeScan('<span>新会话</span>');
    expect(hitCount).toBe(1);
  });

  it('纯 ASCII 源码零命中', () => {
    expect(probeScan('const ok = asciiOnly; // plain').hitCount).toBe(0);
  });
});

describe('i18n-scan · 真实仓库 STRICT 底线', () => {
  it('已本地化的 TaskHeader.tsx 无裸中文字面量（注释除外）', () => {
    const src = readFileSync(join(REPO_ROOT, 'webview-ui', 'src', 'components', 'chat', 'TaskHeader.tsx'), 'utf8');
    expect(probeScan(src).hitCount).toBe(0);
  });
});
