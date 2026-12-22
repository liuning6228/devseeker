/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 编辑后引用验证：必须基于真实模块解析与导出分析，不能依赖索引命中文本
 * （向量索引不持久化 text 时旧实现会对每个相对 import 误报）。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyReferences } from '../../src/core/index/codebase-index.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'verify-refs-'));
  await mkdir(join(root, 'src'), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe('verifyReferences · 精确导出分析', () => {
  it('目标导出存在时不误报（无需 indexReader）', async () => {
    await writeFile(join(root, 'src/util.ts'), 'export function foo() { return 1; }\n');
    await writeFile(join(root, 'src/a.ts'), "import { foo } from './util';\nexport const a = foo();\n");
    expect(await verifyReferences('src/a.ts', root)).toEqual([]);
  });

  it('目标确实缺少导出时报告', async () => {
    await writeFile(join(root, 'src/util.ts'), 'export function bar() { return 1; }\n');
    await writeFile(join(root, 'src/a.ts'), "import { foo } from './util';\n");
    const issues = await verifyReferences('src/a.ts', root);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      symbolName: 'foo',
      sourceFile: 'src/a.ts',
      referenceType: 'import',
    });
  });

  it('TS 的 .js specifier 能解析到 .ts 目标', async () => {
    await writeFile(join(root, 'src/util.ts'), 'export const value = 1;\n');
    await writeFile(join(root, 'src/a.ts'), "import { value } from './util.js';\n");
    expect(await verifyReferences('src/a.ts', root)).toEqual([]);
  });

  it('export { foo as bar } 只导出 bar', async () => {
    await writeFile(join(root, 'src/util.ts'), 'const foo = 1;\nexport { foo as bar };\n');
    await writeFile(join(root, 'src/ok.ts'), "import { bar } from './util';\n");
    await writeFile(join(root, 'src/bad.ts'), "import { foo } from './util';\n");
    expect(await verifyReferences('src/ok.ts', root)).toEqual([]);
    const bad = await verifyReferences('src/bad.ts', root);
    expect(bad.map((i) => i.symbolName)).toEqual(['foo']);
  });

  it('多行 import 与 default import', async () => {
    await writeFile(
      join(root, 'src/util.ts'),
      'export const a = 1;\nexport const b = 2;\nexport default function main() {}\n',
    );
    await writeFile(
      join(root, 'src/a.ts'),
      "import main, {\n  a,\n  b,\n} from './util';\n",
    );
    expect(await verifyReferences('src/a.ts', root)).toEqual([]);
  });

  it('barrel export * / CJS / 无法解析的路径保持保守，不误报', async () => {
    await writeFile(join(root, 'src/barrel.ts'), "export * from './util';\n");
    await writeFile(join(root, 'src/cjs.js'), 'module.exports = { foo: 1 };\n');
    await writeFile(join(root, 'src/a.ts'), "import { foo } from './barrel';\n");
    await writeFile(join(root, 'src/b.ts'), "import { foo } from './cjs';\n");
    await writeFile(join(root, 'src/c.ts'), "import { foo } from './missing';\n");
    expect(await verifyReferences('src/a.ts', root)).toEqual([]);
    expect(await verifyReferences('src/b.ts', root)).toEqual([]);
    expect(await verifyReferences('src/c.ts', root)).toEqual([]);
  });
});
