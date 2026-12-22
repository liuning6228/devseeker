/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * GraphFileSync / buildGraphIndex 单测（P3 接线补全）
 *
 * 覆盖：
 *   - 增量：updateFile 读文件 → AST 提取 → 写图（真实 tree-sitter 提取）
 *   - 增量：修改后旧调用失效、新调用可查（caller 记录随文件替换）
 *   - 增量：文件不可读 → 等价删除
 *   - 删除：removeFile 清理该文件图数据
 *   - 全量：buildGraphIndex 多文件构建 + 跨文件 callee_id 解析
 *   - 全量：非代码文件 / 清单中缺失文件不阻断构建
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { openSqliteDatabase, InMemoryDb } from '../../src/core/storage/sqlite-db.js';
import type { SqliteDatabaseLike } from '../../src/core/storage/sqlite-db.js';
import { GraphIndex } from '../../src/core/index/graph-index.js';
import {
  GraphFileSync,
  buildGraphIndex,
  reconcileGraphFromScan,
  writeGraphManifest,
} from '../../src/core/index/graph-sync.js';
import { makeTempDir } from '../helpers/tmp.js';

// 与 graph-index.test.ts 同款：better-sqlite3 缺失时降级 InMemoryDb
async function openTestDb(): Promise<SqliteDatabaseLike> {
  const tmpDir = await makeTempDir('graph-sync-');
  const dbPath = join(tmpDir, 'test.sqlite');
  try {
    return await openSqliteDatabase({ dbPath });
  } catch {
    return new InMemoryDb();
  }
}

function isInMemoryDb(db: SqliteDatabaseLike): boolean {
  return db instanceof InMemoryDb;
}

let tmpRoot: string;
let db: SqliteDatabaseLike;
let graph: GraphIndex;

async function write(rel: string, content: string): Promise<void> {
  const abs = join(tmpRoot, rel);
  await fs.mkdir(join(abs, '..'), { recursive: true });
  await fs.writeFile(abs, content, 'utf-8');
}

async function scanEntries(paths: string[]) {
  const out = [];
  for (const relPath of paths) {
    const st = await fs.stat(join(tmpRoot, relPath));
    out.push({ relPath, mtimeMs: st.mtimeMs, size: st.size });
  }
  return out;
}

beforeEach(async () => {
  tmpRoot = await makeTempDir('graph-sync-files-');
  db = await openTestDb();
  graph = GraphIndex.create(db);
});

afterEach(async () => {
  db.close();
  await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
});

describe('GraphFileSync 增量更新', () => {
  it('Python 绝对 import 在 resolver 确认文件存在时写依赖边', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/pkg/mod.py', 'from util.helper import thing\n');
    await write('src/util/helper.py', 'def thing():\n    return 1\n');
    const sync = new GraphFileSync(graph, tmpRoot);
    await sync.updateFile('src/pkg/mod.py');
    await sync.updateFile('src/util/helper.py');
    expect(graph.findRelatedModules('src/pkg').downstream).toContain('src/util/helper.py');
  });

  it('updateFile 提取 TS 符号并写入图索引', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function alpha(): number { return 1; }');

    const sync = new GraphFileSync(graph, tmpRoot);
    const { added } = await sync.updateFile('src/a.ts');

    expect(added).toBe(1);
    expect(graph.size()).toBe(1);
  });

  it('跨文件调用在增量后自动解析（findCallers 命中调用方）', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function helper(): number { return 42; }');
    await write(
      'src/b.ts',
      "import { helper } from './a';\nexport function run(): number { return helper(); }",
    );

    const sync = new GraphFileSync(graph, tmpRoot);
    await sync.updateFile('src/a.ts');
    await sync.updateFile('src/b.ts');

    const callers = graph.findCallers('helper');
    expect(callers.some((c) => c.filePath === 'src/b.ts' && c.name === 'run')).toBe(true);
  });

  it('调用方先索引、被调符号后出现 → 幂等解析补连（不依赖全库扫描）', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function helper(): number { return 42; }');
    await write(
      'src/b.ts',
      "import { helper } from './a';\nexport function run(): number { return helper(); }",
    );

    const sync = new GraphFileSync(graph, tmpRoot);
    // 逆序：先 b（此时 helper 还不存在），再 a（symbolNames 命中补连）
    await sync.updateFile('src/b.ts');
    await sync.updateFile('src/a.ts');

    const callers = graph.findCallers('helper');
    expect(callers.some((c) => c.filePath === 'src/b.ts' && c.name === 'run')).toBe(true);
  });

  it('文件删除后，原本歧义的调用会重连到唯一同名定义', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function helper(): number { return 1; }');
    await write('src/b.ts', 'export function helper(): number { return 2; }');
    await write(
      'src/c.ts',
      "import { helper } from './a';\nexport function run(): number { return helper(); }",
    );

    const sync = new GraphFileSync(graph, tmpRoot);
    await sync.updateFile('src/a.ts');
    await sync.updateFile('src/b.ts');
    await sync.updateFile('src/c.ts');

    const resolveTarget = (): string | undefined => {
      const row = db.prepare(
        `SELECT target.file_path AS fp
           FROM graph_calls c
           JOIN graph_symbols caller ON caller.id = c.caller_id
           JOIN graph_symbols target ON target.id = c.callee_id
          WHERE caller.file_path = 'src/c.ts' AND c.callee_name = 'helper'
          LIMIT 1`,
      ).get() as { fp: string } | undefined;
      return row?.fp;
    };

    // 两个非测试定义 → 歧义，不解析
    expect(resolveTarget()).toBeUndefined();

    // 删除 a 后 helper 只剩 b 一处定义 → c 的调用应重连到 b
    sync.removeFile('src/a.ts');
    expect(resolveTarget()).toBe('src/b.ts');
    expect(graph.findCallers('helper').some((c) => c.filePath === 'src/c.ts' && c.name === 'run')).toBe(true);
  });

  it('文件修改后旧调用失效、新调用可查', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function alpha(): number { return 1; }');
    await write(
      'src/b.ts',
      "import { alpha } from './a';\nexport function run(): number { return alpha(); }",
    );
    const sync = new GraphFileSync(graph, tmpRoot);
    await sync.updateFile('src/a.ts');
    await sync.updateFile('src/b.ts');
    expect(graph.findCallers('alpha').some((c) => c.filePath === 'src/b.ts')).toBe(true);

    // 模拟开发进展：a 定义改为 beta，b 改用 beta
    await write('src/a.ts', 'export function beta(): number { return 2; }');
    await write(
      'src/b.ts',
      "import { beta } from './a';\nexport function run(): number { return beta(); }",
    );
    await sync.updateFile('src/a.ts');
    await sync.updateFile('src/b.ts');

    expect(graph.findCallers('beta').some((c) => c.filePath === 'src/b.ts')).toBe(true);
    expect(graph.findCallers('alpha')).toEqual([]);
  });

  it('updateFile 时文件不可读 → 等价删除', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function alpha(): number { return 1; }');
    const sync = new GraphFileSync(graph, tmpRoot);
    await sync.updateFile('src/a.ts');
    expect(graph.size()).toBe(1);

    await fs.unlink(join(tmpRoot, 'src/a.ts'));
    const { removed, added } = await sync.updateFile('src/a.ts');

    expect(removed).toBe(0);
    expect(added).toBe(0);
    expect(graph.size()).toBe(0);
  });

  it('removeFile 清理该文件的全部图数据', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function alpha(): number { return 1; }');
    await write('src/b.ts', 'export function beta(): number { return 2; }');
    const sync = new GraphFileSync(graph, tmpRoot);
    await sync.updateFile('src/a.ts');
    await sync.updateFile('src/b.ts');
    expect(graph.size()).toBe(2);

    sync.removeFile('src/a.ts');

    expect(graph.size()).toBe(1);
    expect(graph.findCallers('alpha')).toEqual([]);
  });

  it('相对 import 解析为真实 .ts 文件，符号为空的 re-export 文件也保留依赖边', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/util.ts', 'export function helper(): number { return 1; }');
    await write('src/re.ts', "export { helper } from './util.js';");

    const sync = new GraphFileSync(graph, tmpRoot);
    await sync.updateFile('src/util.ts');
    await sync.updateFile('src/re.ts');

    expect(graph.size()).toBe(1); // re.ts 没有符号，但有 import
    const related = graph.findRelatedModules('src');
    expect(related.downstream).toContain('src/util.ts');
    expect(related.downstream).not.toContain('src/util.js');
  });

  it('findCallers(filePath) 使用定义文件语义，跨文件 caller 可命中', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function helper(): number { return 1; }');
    await write(
      'src/b.ts',
      "import { helper } from './a.js';\nexport function run(): number { return helper(); }",
    );

    const sync = new GraphFileSync(graph, tmpRoot);
    await sync.updateFile('src/a.ts');
    await sync.updateFile('src/b.ts');

    expect(graph.findCallers('helper', 'src/a.ts').some((c) => c.filePath === 'src/b.ts' && c.name === 'run')).toBe(true);
    expect(graph.findCallers('helper', 'src/b.ts')).toEqual([]);
  });
});

describe('buildGraphIndex 全量构建', () => {
  it('多文件构建 + 跨文件 callee_id 解析', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function helper(): number { return 42; }');
    await write(
      'src/b.ts',
      "import { helper } from './a';\nexport function run(): number { return helper(); }",
    );
    await write('README.md', '# 仅文档，无符号');

    const stats = await buildGraphIndex(graph, tmpRoot, [
      'src/a.ts',
      'src/b.ts',
      'README.md',
    ]);

    expect(stats.filesProcessed).toBe(3);
    expect(stats.filesWithSymbols).toBe(2);
    expect(stats.symbols).toBe(2);
    expect(graph.findCallers('helper').some((c) => c.filePath === 'src/b.ts')).toBe(true);
  });

  it('清单中缺失文件跳过，不阻断其余文件', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function alpha(): number { return 1; }');

    const stats = await buildGraphIndex(graph, tmpRoot, [
      'src/missing.ts',
      'src/a.ts',
    ]);

    expect(stats.filesProcessed).toBe(2);
    expect(stats.filesWithSymbols).toBe(1);
    expect(graph.size()).toBe(1);
  });

  it('空清单 → 零处理、零符号', async () => {
    if (isInMemoryDb(db)) return;
    const stats = await buildGraphIndex(graph, tmpRoot, []);
    expect(stats.filesProcessed).toBe(0);
    expect(stats.symbols).toBe(0);
  });
});

describe('reconcileGraphFromScan', () => {
  it('关闭期间新增/删除的文件在启动对账时同步到图，并写回 manifest', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function alpha(): number { return 1; }');
    await write('src/b.ts', 'export function beta(): number { return 2; }');
    await buildGraphIndex(graph, tmpRoot, ['src/a.ts', 'src/b.ts']);
    const initial = await scanEntries(['src/a.ts', 'src/b.ts']);
    await writeGraphManifest(tmpRoot, initial);

    await fs.rm(join(tmpRoot, 'src/b.ts'));
    await write('src/c.ts', 'export function gamma(): number { return 3; }');
    const current = await scanEntries(['src/a.ts', 'src/c.ts']);
    const result = await reconcileGraphFromScan(graph, tmpRoot, {
      files: current,
      truncated: false,
    });

    expect(result).toMatchObject({ skipped: false, manifestMissing: false, updated: 1, removed: 1 });
    expect(graph.listFiles(100)).toEqual(['src/a.ts', 'src/c.ts']);
    expect(graph.symbolNamesForFile('src/b.ts')).toEqual([]);
  });

  it('manifest 缺失时所有图内文件重新提取', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function alpha(): number { return 1; }');
    await buildGraphIndex(graph, tmpRoot, ['src/a.ts']);
    const current = await scanEntries(['src/a.ts']);

    const result = await reconcileGraphFromScan(graph, tmpRoot, {
      files: current,
      truncated: false,
    });
    expect(result).toMatchObject({ manifestMissing: true, updated: 1, removed: 0 });
    const second = await reconcileGraphFromScan(graph, tmpRoot, {
      files: current,
      truncated: false,
    });
    expect(second.updated).toBe(0);
  });

  it('扫描截断时不对账，避免把截断外文件误删', async () => {
    if (isInMemoryDb(db)) return;
    await write('src/a.ts', 'export function alpha(): number { return 1; }');
    await buildGraphIndex(graph, tmpRoot, ['src/a.ts']);
    const result = await reconcileGraphFromScan(graph, tmpRoot, {
      files: [],
      truncated: true,
    });
    expect(result).toMatchObject({ skipped: true, updated: 0, removed: 0 });
    expect(graph.symbolNamesForFile('src/a.ts')).toEqual(['alpha']);
  });
});
