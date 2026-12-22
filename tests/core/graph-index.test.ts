/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * GraphIndex 单测（P2）
 *
 * 覆盖：
 *   - GraphIndex CRUD：updateFile / removeFileData / size
 *   - 查询：findCallers / findCallees / findRelatedModules / getCallChain
 *   - 跨文件解析：resolveCrossFileCalls
 *   - 防爆限制
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { openSqliteDatabase, InMemoryDb } from '../../src/core/storage/sqlite-db.js';
import type { SqliteDatabaseLike } from '../../src/core/storage/sqlite-db.js';
import { GraphIndex, normalizeCalleeCandidates, type FileExtractionResult } from '../../src/core/index/graph-index.js';
import { expandHits } from '../../src/core/index/hit-expansion.js';
import { makeTempDir } from '../helpers/tmp.js';

async function openTestDb(): Promise<SqliteDatabaseLike> {
  const tmpDir = await makeTempDir('graph-test-');
  const dbPath = join(tmpDir, 'test.sqlite');
  try {
    return await openSqliteDatabase({ dbPath });
  } catch {
    return new InMemoryDb();
  }
}

/** 判断是否为 InMemoryDb（无实际存储能力） */
function isInMemoryDb(db: SqliteDatabaseLike): boolean {
  return db instanceof InMemoryDb;
}

let db: SqliteDatabaseLike;
let graph: GraphIndex;

beforeEach(async () => {
  db = await openTestDb();
  graph = GraphIndex.create(db);
});

afterEach(() => {
  db.close();
});

// ─────────── helpers ───────────

function makeResult(overrides: Partial<FileExtractionResult> & { filePath: string }): FileExtractionResult {
  return {
    symbols: [],
    imports: [],
    ...overrides,
  };
}

function skipIfInMemory(): void {
  if (isInMemoryDb(db)) {
    // InMemoryDb 无法测试实际数据库操作
    return;
  }
}

// ─────────── CRUD ───────────

describe('GraphIndex CRUD', () => {
  it('create 后 size=0', () => {
    expect(graph.size()).toBe(0);
  });

  it('getAllSymbols 返回非测试符号定义', () => {
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{ name: 'alpha', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'tests/a.test.ts',
      symbols: [{ name: 'testHelper', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    expect(graph.getAllSymbols(10).map((r) => r.name)).toEqual(['alpha']);
  });

  it('updateFile 插入符号后 size 增加', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'foo', kind: 'function', startLine: 1, endLine: 10, calls: [] },
        { name: 'bar', kind: 'function', startLine: 12, endLine: 20, calls: [] },
      ],
    }));
    expect(graph.size()).toBe(2);
  });

  it('updateFile 同一文件更新 → 替换旧数据', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'foo', kind: 'function', startLine: 1, endLine: 10, calls: [] },
        { name: 'bar', kind: 'function', startLine: 12, endLine: 20, calls: [] },
      ],
    }));
    expect(graph.size()).toBe(2);

    // 更新：只保留 foo，删除 bar，新增 baz
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'foo', kind: 'function', startLine: 1, endLine: 10, calls: [] },
        { name: 'baz', kind: 'function', startLine: 22, endLine: 30, calls: [] },
      ],
    }));
    expect(graph.size()).toBe(2);
  });

  it('removeFileData 清除文件所有数据', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'foo', kind: 'function', startLine: 1, endLine: 10, calls: [] },
      ],
    }));
    expect(graph.size()).toBe(1);

    graph.removeFileData('src/a.ts');
    expect(graph.size()).toBe(0);
  });

  it('空符号文件不报错', () => {
    graph.updateFile(makeResult({ filePath: 'src/empty.ts' }));
    expect(graph.size()).toBe(0);
  });
});

// ─────────── 调用关系 ───────────

describe('GraphIndex 调用关系', () => {
  it('updateFile 同时插入符号和调用关系', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        {
          name: 'foo', kind: 'function', startLine: 1, endLine: 10,
          calls: [{ calleeName: 'bar', callLine: 5 }],
        },
        {
          name: 'bar', kind: 'function', startLine: 12, endLine: 20,
          calls: [],
        },
      ],
    }));

    const callees = graph.findCallees('foo', 'src/a.ts');
    expect(callees).toHaveLength(1);
    expect(callees[0].name).toBe('bar');
  });

  it('findCallers 查找调用者', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        {
          name: 'foo', kind: 'function', startLine: 1, endLine: 10,
          calls: [{ calleeName: 'bar', callLine: 5 }],
        },
        { name: 'bar', kind: 'function', startLine: 12, endLine: 20, calls: [] },
      ],
    }));

    const callers = graph.findCallers('bar');
    expect(callers).toHaveLength(1);
    expect(callers[0].name).toBe('foo');
    expect(callers[0].filePath).toBe('src/a.ts');
  });

  it('跨文件调用关系', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        {
          name: 'foo', kind: 'function', startLine: 1, endLine: 10,
          calls: [{ calleeName: 'bar', callLine: 5 }],
        },
      ],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [
        { name: 'bar', kind: 'function', startLine: 1, endLine: 10, calls: [] },
      ],
    }));

    const callers = graph.findCallers('bar');
    expect(callers).toHaveLength(1);
    expect(callers[0].name).toBe('foo');
  });

  it('未解析的外部调用显示为 <external>', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        {
          name: 'foo', kind: 'function', startLine: 1, endLine: 10,
          calls: [{ calleeName: 'unknownFunc', callLine: 5 }],
        },
      ],
    }));

    const callees = graph.findCallees('foo', 'src/a.ts');
    expect(callees).toHaveLength(1);
    expect(callees[0].name).toBe('unknownFunc');
    expect(callees[0].filePath).toBe('<external>');
  });
});

// ─────────── 跨文件解析 ───────────

describe('GraphIndex resolveCrossFileCalls', () => {
  it('解析后 callee_id 被填充', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        {
          name: 'foo', kind: 'function', startLine: 1, endLine: 10,
          calls: [{ calleeName: 'bar', callLine: 5 }],
        },
      ],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [
        { name: 'bar', kind: 'function', startLine: 1, endLine: 10, calls: [] },
      ],
    }));

    graph.resolveCrossFileCalls();

    const callees = graph.findCallees('foo', 'src/a.ts');
    expect(callees).toHaveLength(1);
    expect(callees[0].name).toBe('bar');
    expect(callees[0].filePath).toBe('src/b.ts');
  });

  it('新增同名定义后，旧的已解析边会被重新判定为歧义', () => {
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{ name: 'foo', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [{
        name: 'bar', kind: 'function', startLine: 1, endLine: 5,
        calls: [{ calleeName: 'foo', callLine: 3 }],
      }],
    }));
    graph.resolveCrossFileCalls();
    expect(graph.findCallers('foo', 'src/a.ts').map((r) => r.name)).toContain('bar');

    graph.updateFile(makeResult({
      filePath: 'src/c.ts',
      symbols: [{ name: 'foo', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.resolveCrossFileCalls({ symbolNames: ['foo'] });
    expect(graph.findCallers('foo', 'src/a.ts')).toHaveLength(0);
    expect(graph.findCallers('foo', 'src/c.ts')).toHaveLength(0);
  });

  it('显式 import 在同名歧义时消歧，但 member call 不参与推断', () => {
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{ name: 'helper', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [{ name: 'helper', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/c.ts',
      symbols: [{
        name: 'run', kind: 'function', startLine: 1, endLine: 9,
        calls: [{ calleeName: 'helper', callLine: 3 }],
      }],
      imports: [{ targetFile: 'src/a.ts', symbols: ['helper'] }],
    }));
    graph.resolveCrossFileCalls();
    expect(graph.findCallers('helper', 'src/a.ts').map((r) => r.name)).toContain('run');
    expect(graph.findCallers('helper', 'src/b.ts')).toHaveLength(0);

    const g2 = GraphIndex.create(db);
    g2.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{ name: 'helper', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    g2.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [{ name: 'helper', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    g2.updateFile(makeResult({
      filePath: 'src/c.ts',
      symbols: [{
        name: 'run', kind: 'function', startLine: 1, endLine: 9,
        calls: [{ calleeName: 'helper', callLine: 3, member: true }],
      }],
      imports: [{ targetFile: 'src/a.ts', symbols: ['helper'] }],
    }));
    g2.resolveCrossFileCalls();
    expect(g2.findCallers('helper', 'src/a.ts')).toHaveLength(0);
    expect(g2.findCallers('helper', 'src/b.ts')).toHaveLength(0);
  });
});

// ─────────── 模块依赖 ───────────

describe('GraphIndex findRelatedModules', () => {
  it('查询上下游依赖', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/core/memory/store.ts',
      symbols: [{ name: 'init', kind: 'function', startLine: 1, endLine: 10, calls: [] }],
      imports: [{ targetFile: 'src/core/storage/sqlite-db.ts', symbols: ['openDb'] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/core/storage/sqlite-db.ts',
      symbols: [{ name: 'openDb', kind: 'function', startLine: 1, endLine: 10, calls: [] }],
      imports: [],
    }));

    const related = graph.findRelatedModules('src/core/memory/');
    expect(related.downstream).toContain('src/core/storage/sqlite-db.ts');
    expect(related.upstream).toHaveLength(0);
  });

  it('不带尾随斜杠也正确（生产调用方 dirOf() 的真实形态）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/core/memory/store.ts',
      symbols: [{ name: 'init', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
      imports: [{ targetFile: 'src/core/storage/sqlite-db.ts', symbols: ['openDb'] }],
    }));

    expect(graph.findRelatedModules('src/core/memory').downstream).toContain(
      'src/core/storage/sqlite-db.ts',
    );
  });

  it('前缀不得误匹配：src/a 不能吃到 src/ab 的依赖', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a/x.ts',
      symbols: [{ name: 'ax', kind: 'function', startLine: 1, endLine: 3, calls: [] }],
      imports: [{ targetFile: 'src/target-from-a.ts', symbols: ['x'] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/ab/y.ts',
      symbols: [{ name: 'aby', kind: 'function', startLine: 1, endLine: 3, calls: [] }],
      imports: [{ targetFile: 'src/target-from-ab.ts', symbols: ['y'] }],
    }));

    const related = graph.findRelatedModules('src/a');
    expect(related.downstream).toContain('src/target-from-a.ts');
    expect(related.downstream).not.toContain('src/target-from-ab.ts');
  });
});

// ─────────── 调用链 ───────────

describe('GraphIndex getCallChain', () => {
  it('获取 N 层调用链', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        {
          name: 'a', kind: 'function', startLine: 1, endLine: 10,
          calls: [{ calleeName: 'b', callLine: 5 }],
        },
        {
          name: 'b', kind: 'function', startLine: 12, endLine: 20,
          calls: [{ calleeName: 'c', callLine: 15 }],
        },
        { name: 'c', kind: 'function', startLine: 22, endLine: 30, calls: [] },
      ],
    }));

    const chain = graph.getCallChain('a', 2);
    expect(chain).toHaveLength(1);
    expect(chain[0].symbol.name).toBe('a');
    expect(chain[0].callees.length).toBeGreaterThan(0);
  });

  it('depth=0 → 空结果', () => {
    const chain = graph.getCallChain('a', 0);
    expect(chain).toHaveLength(0);
  });
});

// ─────────── Repo Map 数据源（热度聚合 / 路径前缀查询） ───────────

describe('GraphIndex getHotSymbols（Repo Map 热度聚合）', () => {
  it('空图返回空数组', () => {
    expect(graph.getHotSymbols(10)).toEqual([]);
  });

  it('按被调用次数聚合，带定义信息；无调用者的符号不上榜', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'foo', kind: 'function', startLine: 1, endLine: 10, calls: [] },
        { name: 'bar', kind: 'function', startLine: 12, endLine: 20, calls: [{ calleeName: 'foo', callLine: 15 }] },
      ],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [
        { name: 'baz', kind: 'function', startLine: 1, endLine: 5, calls: [{ calleeName: 'foo', callLine: 3 }] },
      ],
    }));
    graph.resolveCrossFileCalls();

    const hot = graph.getHotSymbols(10);
    const names = hot.map((h) => h.name);
    // foo 被 bar（同文件）+ baz（跨文件解析后）调用 → heat=2
    expect(names).toContain('foo');
    expect(names).not.toContain('baz'); // 无调用者不上榜

    const fooRow = hot.find((h) => h.name === 'foo');
    expect(fooRow).toBeDefined();
    expect(fooRow!.heat).toBe(2);
    expect(fooRow!.filePath).toBe('src/a.ts');
    expect(fooRow!.kind).toBe('function');
    expect(fooRow!.startLine).toBe(1);
    // 热度降序：foo 在最前
    expect(hot[0]!.name).toBe('foo');
  });

  it('未解析的外部调用不污染热度（join 定义表天然过滤）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/c.ts',
      symbols: [
        {
          name: 'caller', kind: 'function', startLine: 1, endLine: 3,
          calls: [
            { calleeName: 'externalNotDefined', callLine: 2 },
            { calleeName: 'localFn', callLine: 3 },
          ],
        },
        { name: 'localFn', kind: 'function', startLine: 5, endLine: 8, calls: [] },
      ],
    }));
    graph.resolveCrossFileCalls();

    const hot = graph.getHotSymbols(10);
    const names = hot.map((h) => h.name);
    expect(names).not.toContain('externalNotDefined');
    expect(names).toContain('localFn');
    expect(hot.find((h) => h.name === 'localFn')!.heat).toBe(1);
  });

  it('maxNames 限制上榜名字数', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/d.ts',
      symbols: [
        { name: 'x1', kind: 'function', startLine: 1, endLine: 2, calls: [] },
        { name: 'x2', kind: 'function', startLine: 3, endLine: 4, calls: [] },
        { name: 'x3', kind: 'function', startLine: 5, endLine: 6, calls: [] },
        {
          name: 'c1', kind: 'function', startLine: 8, endLine: 9,
          calls: [
            { calleeName: 'x1', callLine: 8 },
            { calleeName: 'x2', callLine: 8 },
            { calleeName: 'x3', callLine: 9 },
          ],
        },
      ],
    }));
    graph.resolveCrossFileCalls();

    const limited = graph.getHotSymbols(1);
    expect(new Set(limited.map((h) => h.name)).size).toBe(1);
  });

  it('同名多定义符号不上榜（唯一名约束）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'get', kind: 'method', startLine: 1, endLine: 5, calls: [] },
        { name: 'uniqueFn', kind: 'function', startLine: 7, endLine: 9, calls: [] },
      ],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [
        { name: 'get', kind: 'method', startLine: 1, endLine: 5, calls: [] },
        {
          name: 'caller', kind: 'function', startLine: 10, endLine: 20,
          calls: [
            { calleeName: 'get', callLine: 12 },
            { calleeName: 'uniqueFn', callLine: 14 },
          ],
        },
      ],
    }));
    graph.resolveCrossFileCalls();

    const names = graph.getHotSymbols(10).map((h) => h.name);
    expect(names).toContain('uniqueFn');
    expect(names).not.toContain('get'); // 2 个定义 → 歧义 → 不上榜
  });

  it('原生成员名（push/keys 等）即使单定义也不上榜（黑名单）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'push', kind: 'method', startLine: 1, endLine: 5, calls: [] },
        { name: 'keys', kind: 'method', startLine: 7, endLine: 9, calls: [] },
        { name: 'realFn', kind: 'function', startLine: 11, endLine: 13, calls: [] },
        {
          name: 'caller', kind: 'function', startLine: 15, endLine: 30,
          calls: [
            { calleeName: 'push', callLine: 16 },
            { calleeName: 'keys', callLine: 18 },
            { calleeName: 'realFn', callLine: 20 },
          ],
        },
      ],
    }));
    graph.resolveCrossFileCalls();

    const names = graph.getHotSymbols(10).map((h) => h.name);
    expect(names).toContain('realFn');
    expect(names).not.toContain('push');
    expect(names).not.toContain('keys');
  });

  it('测试文件的调用不计数（caller 侧过滤）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{ name: 'coreFn', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'tests/a.test.ts',
      symbols: [
        { name: 'caseA', kind: 'function', startLine: 1, endLine: 9, calls: [{ calleeName: 'coreFn', callLine: 5 }] },
      ],
    }));
    graph.resolveCrossFileCalls();

    // 唯一调用来源是测试文件 → 热度为 0 → 不上榜
    expect(graph.getHotSymbols(10).map((h) => h.name)).not.toContain('coreFn');
  });

  it('限定名归一：obj.method / self.foo / pkg.Func 能解析到声明名（M3-I）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'py/worker.py',
      symbols: [
        { name: 'run', kind: 'function', startLine: 1, endLine: 5, calls: [] },
      ],
    }));
    graph.updateFile(makeResult({
      filePath: 'py/main.py',
      symbols: [
        { name: 'boot', kind: 'function', startLine: 1, endLine: 9, calls: [{ calleeName: 'self.run', callLine: 3 }] },
      ],
    }));
    graph.resolveCrossFileCalls();

    const callees = graph.findCallees('boot', 'py/main.py');
    expect(callees.map((c) => c.name)).toContain('run');
  });

  it('同文件优先：跨模块同名方法各自连到本文件的定义（M3-I）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'save', kind: 'method', startLine: 1, endLine: 5, calls: [] },
        { name: 'callA', kind: 'function', startLine: 7, endLine: 12, calls: [{ calleeName: 'save', callLine: 9 }] },
      ],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [
        { name: 'save', kind: 'method', startLine: 1, endLine: 5, calls: [] },
      ],
    }));
    graph.resolveCrossFileCalls();

    const callees = graph.findCallees('callA', 'src/a.ts');
    expect(callees).toHaveLength(1);
    expect(callees[0]!.filePath).toBe('src/a.ts');
  });

  it('测试文件中的同名定义不参与唯一性判定也不占榜', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{ name: 'shared', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [
        { name: 'userFn', kind: 'function', startLine: 1, endLine: 9, calls: [{ calleeName: 'shared', callLine: 3 }] },
      ],
    }));
    graph.updateFile(makeResult({
      filePath: 'tests/x.test.ts',
      symbols: [{ name: 'shared', kind: 'function', startLine: 1, endLine: 3, calls: [] }],
    }));
    graph.resolveCrossFileCalls();

    const rows = graph.getHotSymbols(10).filter((h) => h.name === 'shared');
    expect(rows).toHaveLength(1); // 只保留 src 定义行
    expect(rows[0]!.filePath).toBe('src/a.ts');
    expect(rows[0]!.heat).toBe(1);
  });
});

describe('GraphIndex 调用语义与 import-only 文件（WP-07 复核）', () => {
  it('空符号文件也保留 imports 边（纯 import / re-export）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/re-export.ts',
      symbols: [],
      imports: [{ targetFile: './util.ts', symbols: ['helper'] }],
    }));

    const related = graph.findRelatedModules('src');
    expect(related.downstream).toContain('src/util.ts');
    expect(related.downstream).not.toContain('src/re-export.ts');
    expect(graph.listFiles()).toContain('src/re-export.ts');
  });

  it('findCallers(filePath) 按被调定义文件过滤，返回跨文件 caller', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [{ name: 'bar', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{
        name: 'foo', kind: 'function', startLine: 1, endLine: 9,
        calls: [{ calleeName: 'bar', callLine: 3 }],
      }],
    }));
    graph.resolveCrossFileCalls();

    // 旧实现会按 caller 文件过滤，跨文件 caller 永远为空
    expect(graph.findCallers('bar', 'src/b.ts').map((c) => c.name)).toEqual(['foo']);
    // 传给调用方文件不应命中
    expect(graph.findCallers('bar', 'src/a.ts')).toEqual([]);
  });

  it('hit-expansion 通过定义文件语义取得跨文件 caller', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [{ name: 'helper', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/c.ts',
      symbols: [{
        name: 'run', kind: 'function', startLine: 1, endLine: 9,
        calls: [{ calleeName: 'helper', callLine: 3 }],
      }],
    }));
    graph.resolveCrossFileCalls();

    const result = expandHits(
      [{ filePath: 'src/b.ts', text: 'export function helper(): number { return 1; }' }],
      graph,
    );
    expect(result.symbols).toContainEqual({
      name: 'run', filePath: 'src/c.ts', line: 1, direction: 'caller',
    });
  });

  it('同名多定义时未解析调用保持歧义，findCallers(filePath) 不误指', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/b.ts',
      symbols: [{ name: 'dup', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/c.ts',
      symbols: [{ name: 'dup', kind: 'function', startLine: 1, endLine: 5, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{
        name: 'caller', kind: 'function', startLine: 1, endLine: 9,
        calls: [{ calleeName: 'dup', callLine: 3 }],
      }],
    }));
    graph.resolveCrossFileCalls();

    expect(graph.findCallers('dup', 'src/b.ts')).toEqual([]);
    expect(graph.findCallers('dup', 'src/c.ts')).toEqual([]);
  });

  it('同文件同名定义不按“最后插入”误连', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'save', kind: 'method', startLine: 1, endLine: 5, calls: [] },
        { name: 'save', kind: 'method', startLine: 7, endLine: 11, calls: [] },
        {
          name: 'caller', kind: 'function', startLine: 13, endLine: 20,
          calls: [{ calleeName: 'save', callLine: 15 }],
        },
      ],
    }));
    graph.resolveCrossFileCalls();

    // 同文件两个 save → 歧义，不解析；findCallers 也不应把 caller 归给任一个
    expect(graph.findCallers('save', 'src/a.ts')).toEqual([]);
    expect(graph.findCallees('caller', 'src/a.ts').find((c) => c.name === 'save')?.filePath).toBe('<external>');
  });

  it('前向引用（唯一名称）在同文件内仍可解析', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        {
          name: 'caller', kind: 'function', startLine: 1, endLine: 5,
          calls: [{ calleeName: 'target', callLine: 2 }],
        },
        { name: 'target', kind: 'function', startLine: 7, endLine: 10, calls: [] },
      ],
    }));

    const callees = graph.findCallees('caller', 'src/a.ts');
    expect(callees.some((c) => c.name === 'target' && c.filePath === 'src/a.ts')).toBe(true);
  });
});

describe('normalizeCalleeCandidates', () => {
  it('普通标识符保持单个候选', () => {
    expect(normalizeCalleeCandidates('run')).toEqual(['run']);
  });

  it('点号/双冒号/井号限定名回退到末段', () => {
    expect(normalizeCalleeCandidates('self.foo')).toEqual(['self.foo', 'foo']);
    expect(normalizeCalleeCandidates('pkg.Func')).toContain('Func');
    expect(normalizeCalleeCandidates('Type::method')).toContain('method');
    expect(normalizeCalleeCandidates('a.b#c')).toContain('c');
  });

  it('空串不产生候选', () => {
    expect(normalizeCalleeCandidates('   ')).toEqual([]);
  });
});

describe('GraphIndex findSymbolsByPathPrefix（Repo Map focus）', () => {
  it('前缀匹配，按路径与行号排序；空 prefix 返回空', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/core/b.ts',
      symbols: [{ name: 'beta', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/core/a.ts',
      symbols: [{ name: 'alpha', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/other/c.ts',
      symbols: [{ name: 'gamma', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));

    const refs = graph.findSymbolsByPathPrefix('src/core/');
    expect(refs.map((r) => r.name)).toEqual(['alpha', 'beta']); // 路径排序 a < b
    expect(refs[0]!.filePath).toBe('src/core/a.ts');

    expect(graph.findSymbolsByPathPrefix('')).toEqual([]);
    expect(graph.findSymbolsByPathPrefix('src/nothing/')).toEqual([]);
  });

  it('LIKE 通配符转义：字面 % 前缀不误匹配', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/100%/a.ts',
      symbols: [{ name: 'literalPct', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/100x/a.ts',
      symbols: [{ name: 'otherFile', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));

    const refs = graph.findSymbolsByPathPrefix('src/100%/');
    expect(refs.map((r) => r.name)).toEqual(['literalPct']);
    expect(refs.map((r) => r.name)).not.toContain('otherFile');
  });

  it('无斜杠输入按路径段匹配：裸文件名 / 裸目录名（不误匹配邻近名字）', () => {
    skipIfInMemory();
    graph.updateFile(makeResult({
      filePath: 'src/webview/panel.ts',
      symbols: [{ name: 'panelFn', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/core/a.ts',
      symbols: [{ name: 'coreFn', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));
    graph.updateFile(makeResult({
      filePath: 'src/score.ts',
      symbols: [{ name: 'scoreFn', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));

    // 裸文件名 → 文件名段匹配（任意目录下的该文件）
    expect(graph.findSymbolsByPathPrefix('panel.ts').map((r) => r.name)).toEqual(['panelFn']);
    // 裸目录名 → 目录段匹配；不误匹配 src/score.ts（无 /core/ 段）
    expect(graph.findSymbolsByPathPrefix('core').map((r) => r.name)).toEqual(['coreFn']);
  });
});

// ─────────── 防爆限制 ───────────

describe('GraphIndex 防爆限制', () => {
  it('达到 maxSymbols 时替换同一文件仍可更新', () => {
    const smallGraph = GraphIndex.create(db, { maxSymbols: 2 });
    smallGraph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{ name: 'alpha', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));
    smallGraph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{ name: 'beta', kind: 'function', startLine: 1, endLine: 2, calls: [] }],
    }));
    expect(smallGraph.symbolNamesForFile('src/a.ts')).toEqual(['beta']);
    expect(smallGraph.size()).toBe(1);
  });

  it('maxCalls 超限时跳过整个文件更新', () => {
    const smallGraph = GraphIndex.create(db, { maxCalls: 1 });
    smallGraph.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [{
        name: 'alpha',
        kind: 'function',
        startLine: 1,
        endLine: 5,
        calls: [
          { calleeName: 'one', callLine: 2 },
          { calleeName: 'two', callLine: 3 },
        ],
      }],
    }));
    expect(smallGraph.size()).toBe(0);
  });

  it('同一行同名符号导致唯一约束冲突时回滚，不留下半插入数据', () => {
    const g = GraphIndex.create(db);
    expect(() => g.updateFile(makeResult({
      filePath: 'src/a.ts',
      symbols: [
        { name: 'dup', kind: 'function', startLine: 1, endLine: 1, calls: [] },
        { name: 'dup', kind: 'function', startLine: 1, endLine: 1, calls: [] },
      ],
    }))).toThrow();
    expect(g.size()).toBe(0);
    expect(g.symbolNamesForFile('src/a.ts')).toEqual([]);
  });
});
