/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * C1 · Repo Wiki 模型构建
 *
 * 验收口径（方案 §C.4）：
 *   - 假 graph 50 文件 → 模块聚合正确；
 *   - 排序稳定（同输入两次字节一致，且与输入顺序无关）；
 *   - 空图返回 `modules: []` 且 `truncated = false`；
 *   - 超 `maxModules` 时 `truncated = true` 且不崩。
 */

import { describe, expect, it } from 'vitest';
import type { HotSymbolRow } from '../../../src/core/index/graph-index.js';
import {
  buildWikiModel,
  modulePathOf,
  type WikiGraphSource,
} from '../../../src/core/wiki/index.js';

interface FakeSpec {
  files: string[];
  /** [name, file, line, heat] */
  symbols: Array<[string, string, number, number]>;
  /** dir → { upstream, downstream }（文件级路径，模拟 GraphIndex 的返回） */
  relations?: Record<string, { upstream: string[]; downstream: string[] }>;
  /** size 覆盖（默认 1；0 用于空图用例） */
  size?: number;
}

function fakeGraph(spec: FakeSpec): WikiGraphSource {
  const hot: HotSymbolRow[] = spec.symbols.map(([name, file, line, heat]) => ({
    name,
    kind: 'function' as HotSymbolRow['kind'],
    filePath: file,
    startLine: line,
    endLine: line + 2,
    heat,
  }));
  // 刻意返回**乱序**：用来证明 build 自己会做稳定排序，而不是依赖上游顺序
  hot.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  return {
    size: () => spec.size ?? 1,
    listFiles: () => [...spec.files].reverse(),
    getHotSymbols: (n) => hot.slice(0, n),
    findRelatedModules: (dir) => spec.relations?.[dir] ?? { upstream: [], downstream: [] },
  };
}

/** 造 50 个文件：src/<m>/f<i>.ts，5 个模块各 10 个文件 */
function fiftyFiles(): string[] {
  const files: string[] = [];
  for (const m of ['core', 'ui', 'webview', 'tools', 'infra']) {
    for (let i = 0; i < 10; i++) files.push(`src/${m}/f${i}.ts`);
  }
  return files;
}

describe('modulePathOf', () => {
  it('src 下取一级目录', () => {
    expect(modulePathOf('src/core/index/graph-index.ts')).toBe('src/core');
    expect(modulePathOf('src/ui/inline-completion.ts')).toBe('src/ui');
  });

  it('src 下的散文件归 src，根上文件归 .', () => {
    expect(modulePathOf('src/extension.ts')).toBe('src');
    expect(modulePathOf('README.md')).toBe('.');
    expect(modulePathOf('package.json')).toBe('.');
  });

  it('无 src 时取顶层目录（含 Windows 分隔符）', () => {
    expect(modulePathOf('webview-ui/src/App.tsx')).toBe('webview-ui');
    expect(modulePathOf('packages\\base\\src\\x.ts')).toBe('packages');
  });
});

describe('buildWikiModel · 聚合', () => {
  it('50 文件按模块聚合，文件与符号都归到正确的模块', () => {
    const files = fiftyFiles();
    const symbols: FakeSpec['symbols'] = [
      ['alpha', 'src/core/f1.ts', 10, 30],
      ['beta', 'src/ui/f2.ts', 20, 5],
      ['gamma', 'src/tools/f3.ts', 30, 5],
    ];
    const model = buildWikiModel(fakeGraph({ files, symbols }), { generatedAt: 1 });

    expect(model.stats.modules).toBe(5);
    expect(model.stats.files).toBe(50);
    expect(model.stats.truncated).toBe(false);

    const core = model.modules.find((m) => m.path === 'src/core');
    expect(core).toBeDefined();
    expect(core!.files).toHaveLength(10);
    expect(core!.symbols.map((s) => s.name)).toEqual(['alpha']);
    // 符号字段做过显式改名：filePath/startLine → file/line
    expect(core!.symbols[0]).toEqual({
      name: 'alpha',
      kind: 'function',
      file: 'src/core/f1.ts',
      line: 10,
      heat: 30,
    });
  });

  it('模块按 heat desc → path asc 排序', () => {
    const model = buildWikiModel(
      fakeGraph({
        files: ['src/a/x.ts', 'src/b/x.ts', 'src/c/x.ts'],
        symbols: [
          ['bb', 'src/b/x.ts', 1, 5],
          ['cc', 'src/c/x.ts', 2, 9],
          ['aa', 'src/a/x.ts', 3, 5],
        ],
      }),
    );
    expect(model.modules.map((m) => m.path)).toEqual(['src/c', 'src/a', 'src/b']);
  });

  it('同输入两次构建字节一致，且与输入顺序无关', () => {
    const files = fiftyFiles();
    const symbols: FakeSpec['symbols'] = [
      ['alpha', 'src/core/f1.ts', 10, 30],
      ['beta', 'src/ui/f2.ts', 20, 7],
      ['beta2', 'src/ui/f3.ts', 21, 7],
    ];
    const a = buildWikiModel(fakeGraph({ files, symbols }), { generatedAt: 7, root: 'demo' });
    const b = buildWikiModel(fakeGraph({ files: [...files].reverse(), symbols: [...symbols].reverse() }), {
      generatedAt: 7,
      root: 'demo',
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('空图：modules 为空且 truncated=false（不是截断，是没东西可写）', () => {
    const model = buildWikiModel(fakeGraph({ files: [], symbols: [], size: 0 }), {
      generatedAt: 3,
      root: 'demo',
    });
    expect(model.modules).toEqual([]);
    expect(model.topSymbols).toEqual([]);
    expect(model.stats).toEqual({ files: 0, symbols: 0, modules: 0, truncated: false });
    expect(model.generatedAt).toBe(3);
    expect(model.root).toBe('demo');
  });

  it('模块数超上限：truncated=true 且只保留前 maxModules 个', () => {
    const model = buildWikiModel(fakeGraph({ files: fiftyFiles(), symbols: [] }), {
      maxModules: 2,
    });
    expect(model.modules).toHaveLength(2);
    expect(model.stats.truncated).toBe(true);
    expect(model.stats.modules).toBe(2);
  });

  it('单模块文件超上限：截断并标记 filesTruncated', () => {
    const model = buildWikiModel(fakeGraph({ files: fiftyFiles(), symbols: [] }), {
      maxFilesPerModule: 3,
    });
    const core = model.modules.find((m) => m.path === 'src/core')!;
    expect(core.files).toHaveLength(3);
    expect(core.filesTruncated).toBe(true);
    expect(model.stats.truncated).toBe(true);
  });

  it('单模块符号超上限：截断并标记 symbolsTruncated', () => {
    const symbols: FakeSpec['symbols'] = Array.from({ length: 5 }, (_, i) => [
      `s${i}`,
      'src/core/x.ts',
      i + 1,
      100 - i,
    ]) as FakeSpec['symbols'];
    const model = buildWikiModel(fakeGraph({ files: ['src/core/x.ts'], symbols }), {
      maxSymbolsPerModule: 2,
    });
    const core = model.modules[0];
    expect(core.symbols.map((s) => s.name)).toEqual(['s0', 's1']);
    expect(core.symbolsTruncated).toBe(true);
    // 热度只累计"收录进 Wiki 的符号"
    expect(core.heat).toBe(199);
  });
});

describe('buildWikiModel · 上下游', () => {
  it('文件级依赖上卷成模块名，并排除自身', () => {
    const model = buildWikiModel(
      fakeGraph({
        files: ['src/core/a.ts', 'src/ui/b.ts', 'src/tools/c.ts'],
        symbols: [],
        relations: {
          'src/core': {
            upstream: ['src/ui/b.ts', 'src/ui/b.ts', 'src/core/z.ts'],
            downstream: ['src/tools/c.ts'],
          },
        },
      }),
    );
    const core = model.modules.find((m) => m.path === 'src/core')!;
    expect(core.upstream).toEqual(['src/ui']);
    expect(core.downstream).toEqual(['src/tools']);
  });

  it('根目录模块不做目录前缀查询（否则会把全仓算进来）', () => {
    const model = buildWikiModel(
      fakeGraph({
        files: ['README.ts', 'src/core/a.ts'],
        symbols: [],
        relations: { '.': { upstream: ['src/core/a.ts'], downstream: ['src/core/a.ts'] } },
      }),
    );
    const rootMod = model.modules.find((m) => m.path === '.')!;
    expect(rootMod.upstream).toEqual([]);
    expect(rootMod.downstream).toEqual([]);
  });

  it('图查询抛错时该模块上下游留空，不影响其它模块', () => {
    const graph = fakeGraph({ files: ['src/a/x.ts', 'src/b/y.ts'], symbols: [] });
    const model = buildWikiModel(
      {
        ...graph,
        findRelatedModules: () => {
          throw new Error('db closed');
        },
      },
      {},
    );
    expect(model.modules).toHaveLength(2);
    for (const m of model.modules) expect(m.upstream).toEqual([]);
  });
});

describe('buildWikiModel · 全局符号与摘要', () => {
  it('topSymbols 按 heat desc → file asc → line asc，并受 topSymbols 上限约束', () => {
    const symbols: FakeSpec['symbols'] = [
      ['b', 'src/b/x.ts', 5, 10],
      ['a', 'src/a/x.ts', 9, 10],
      ['c', 'src/c/x.ts', 1, 99],
    ];
    const model = buildWikiModel(fakeGraph({ files: ['src/a/x.ts', 'src/b/x.ts', 'src/c/x.ts'], symbols }), {
      topSymbols: 2,
    });
    expect(model.topSymbols.map((s) => s.name)).toEqual(['c', 'a']);
    expect(model.stats.symbols).toBe(2);
  });

  it('summaries 只挂到匹配的模块，空串忽略', () => {
    const model = buildWikiModel(fakeGraph({ files: ['src/a/x.ts', 'src/b/y.ts'], symbols: [] }), {
      summaries: { 'src/a': '  A 是干这个的  ', 'src/b': '   ', 'src/zzz': '没人要' },
    });
    const a = model.modules.find((m) => m.path === 'src/a')!;
    const b = model.modules.find((m) => m.path === 'src/b')!;
    expect(a.summary).toBe('A 是干这个的');
    expect(b.summary).toBeUndefined();
  });
});
