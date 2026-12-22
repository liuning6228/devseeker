/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  retrieveEditContext,
  formatEditContext,
} from '../../src/core/index/edit-context-retriever.js';

async function makeWs(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'devseeker-ectx-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await fs.mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content, 'utf-8');
  }
  return root;
}

describe('edit-context-retriever', () => {
  it('优先使用图索引按文件返回符号，无需 codebaseIndex', async () => {
    const root = await makeWs({
      'src/a.ts': 'export function alpha(x: number): number {\n  return x + 1;\n}\n',
      'src/b.ts': 'export const BETA = 1;\nexport type Beta = string;\n',
    });

    const ctx = await retrieveEditContext('src/a.ts', root, undefined, {
      graph: {
        findSymbolsByFile: (fp) =>
          fp === 'src/a.ts'
            ? [{ name: 'alpha', kind: 'function', filePath: fp, startLine: 1 }]
            : [],
      },
    });

    expect(ctx).not.toBeNull();
    expect(ctx!.symbols).toEqual([
      expect.objectContaining({ name: 'alpha', kind: 'function', startLine: 1 }),
    ]);
    expect(ctx!.symbols[0]!.signature).toContain('export function alpha');
    expect(ctx!.nearbyExports.some((n) => n.filePath === 'src/b.ts')).toBe(true);
  });

  it('图不可用时读取目标文件做多语言正则兜底', async () => {
    const root = await makeWs({
      'pkg/mod.py': 'def compute(x):\n    return x\n\nclass Runner:\n    pass\n',
    });
    const ctx = await retrieveEditContext('pkg/mod.py', root, undefined, {});
    expect(ctx).not.toBeNull();
    expect(ctx!.symbols.map((s) => s.name)).toEqual(['compute', 'Runner']);
    expect(ctx!.symbols.map((s) => s.kind)).toEqual(['function', 'class']);
  });

  it('绝对路径越出工作区返回 null', async () => {
    const root = await makeWs({ 'src/a.ts': 'export const a = 1;\n' });
    const outside = join(tmpdir(), 'definitely-outside-file.ts');
    const ctx = await retrieveEditContext(outside, root, undefined, {});
    expect(ctx).toBeNull();
  });

  it('formatEditContext 输出合法 XML 并转义特殊字符', () => {
    const xml = formatEditContext({
      filePath: 'src/a&b.ts',
      symbols: [{ name: 'fn', kind: 'function', signature: 'fn<T>(x: T)', startLine: 1 }],
      nearbyExports: [{ filePath: 'src/c.ts', exports: ['A', 'B'] }],
    });
    expect(xml).toContain('<edit_context file="src/a&amp;b.ts">');
    expect(xml).toContain('fn&lt;T&gt;');
    expect(xml).toContain('<nearby_exports>');
  });
});
