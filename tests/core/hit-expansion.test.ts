/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-U2 白盒 · 检索二跳（一跳邻域扩展）。
 *
 * 守的行为：
 * - 无图 / 空种子时零开销（不查、不抛）；
 * - 直接命中已覆盖的位置不重复出现；
 * - 符号与模块各有上限，绝不把提示块撑爆；
 * - 图索引抛错时退化为“无扩展”，不影响检索主流程。
 */

import { describe, it, expect } from 'vitest';
import {
  dirOf,
  expandHits,
  extractSymbolSeeds,
  formatExpansionBlock,
  type GraphExpansionSource,
  type SymbolLookupRef,
} from '../../src/core/index/hit-expansion.js';

function ref(name: string, filePath: string, startLine: number): SymbolLookupRef {
  return { name, filePath, startLine };
}

/** 可编排的图索引替身 */
class FakeGraph implements GraphExpansionSource {
  constructor(
    private readonly callers: Record<string, SymbolLookupRef[]> = {},
    private readonly callees: Record<string, SymbolLookupRef[]> = {},
    private readonly modules: Record<string, { upstream: string[]; downstream: string[] }> = {},
    private readonly boom = false,
  ) {}

  findCallers(symbolName: string): readonly SymbolLookupRef[] {
    if (this.boom) throw new Error('index corrupt');
    return this.callers[symbolName] ?? [];
  }

  findCallees(symbolName: string): readonly SymbolLookupRef[] {
    if (this.boom) throw new Error('index corrupt');
    return this.callees[symbolName] ?? [];
  }

  findRelatedModules(dirPath: string): { upstream: readonly string[]; downstream: readonly string[] } {
    if (this.boom) throw new Error('index corrupt');
    return this.modules[dirPath] ?? { upstream: [], downstream: [] };
  }
}

describe('extractSymbolSeeds', () => {
  it('优先取定义形态的函数/类/接口名', () => {
    expect(extractSymbolSeeds('export async function loginUser(name: string) {', 2)).toEqual(['loginUser']);
    expect(extractSymbolSeeds('export class AuthService {', 2)).toEqual(['AuthService']);
    expect(extractSymbolSeeds('export interface TokenPayload {', 2)).toEqual(['TokenPayload']);
  });

  it('没有定义时退化为调用形态（按出现频次）', () => {
    const seeds = extractSymbolSeeds('foo(b); foo(c); foo(d); other(e);', 1);
    expect(seeds).toEqual(['foo']);
  });

  it('遵守数量上限并跳过过短标识符', () => {
    const text = 'export function abc() {} export function defg() {} export function hij() {}';
    const seeds = extractSymbolSeeds(text, 2);
    expect(seeds).toHaveLength(2);
    expect(seeds).not.toContain('if');
  });

  it('空文本返回空数组', () => {
    expect(extractSymbolSeeds('')).toEqual([]);
  });
});

describe('dirOf', () => {
  it('统一分隔符并取所在目录', () => {
    expect(dirOf('src/core/task/loop.ts')).toBe('src/core/task');
    expect(dirOf('src\\core\\task\\loop.ts')).toBe('src/core/task');
    expect(dirOf('top.ts')).toBe('');
  });
});

describe('expandHits', () => {
  const seed = { filePath: 'src/auth/login.ts', text: 'export function loginUser() { verifyToken(); }' };

  it('无图 / 空种子 → 空结果（零开销路径）', () => {
    expect(expandHits([seed], undefined)).toEqual({ symbols: [], modules: [] });
    expect(expandHits([], new FakeGraph())).toEqual({ symbols: [], modules: [] });
  });

  it('把 callers / callees 作为一跳关联返回', () => {
    const graph = new FakeGraph(
      { loginUser: [ref('handleLogin', 'src/routes/auth.ts', 12)] },
      { loginUser: [ref('verifyToken', 'src/auth/token.ts', 30)] },
    );
    const result = expandHits([seed], graph);
    expect(result.symbols).toEqual([
      { name: 'handleLogin', filePath: 'src/routes/auth.ts', line: 12, direction: 'caller' },
      { name: 'verifyToken', filePath: 'src/auth/token.ts', line: 30, direction: 'callee' },
    ]);
  });

  it('直接命中已覆盖的位置不再重复（excludeKeys）', () => {
    const graph = new FakeGraph({ loginUser: [ref('handleLogin', 'src/routes/auth.ts', 12)] });
    const result = expandHits([seed], graph, {}, new Set(['src/routes/auth.ts:12']));
    expect(result.symbols).toHaveLength(0);
  });

  it('同一位置在多个种子下只出现一次（去重）', () => {
    const graph = new FakeGraph({ loginUser: [ref('handleLogin', 'src/routes/auth.ts', 12)] });
    const result = expandHits([seed, seed], graph);
    expect(result.symbols).toHaveLength(1);
  });

  it('符号与模块都有硬上限', () => {
    const callers: SymbolLookupRef[] = [];
    for (let i = 0; i < 20; i++) callers.push(ref(`fn${i}`, `src/f${i}.ts`, i + 1));
    const graph = new FakeGraph({ loginUser: callers });
    const result = expandHits([seed], graph, { maxSymbols: 3 });
    expect(result.symbols).toHaveLength(3);
  });

  it('模块级扩展：upstream / downstream 且跳过自身目录', () => {
    const graph = new FakeGraph({}, {}, {
      'src/auth': { upstream: ['src/routes', 'src/auth'], downstream: ['src/store'] },
    });
    const result = expandHits([seed], graph);
    expect(result.modules).toEqual([
      { dirPath: 'src/routes', direction: 'upstream' },
      { dirPath: 'src/store', direction: 'downstream' },
    ]);
  });

  it('图索引抛错时静默退化为无扩展（不拖断检索）', () => {
    expect(() => expandHits([seed], new FakeGraph({}, {}, {}, true))).not.toThrow();
    expect(expandHits([seed], new FakeGraph({}, {}, {}, true))).toEqual({ symbols: [], modules: [] });
  });
});

describe('formatExpansionBlock', () => {
  it('空结果返回空串（不产生多余 token）', () => {
    expect(formatExpansionBlock({ symbols: [], modules: [] })).toBe('');
  });

  it('分区呈现符号与模块，并声明“未读源码”', () => {
    const text = formatExpansionBlock({
      symbols: [{ name: 'handleLogin', filePath: 'src/routes/auth.ts', line: 12, direction: 'caller' }],
      modules: [{ dirPath: 'src/store', direction: 'downstream' }],
    });
    expect(text).toContain('<related_code');
    expect(text).toContain('未读源码');
    expect(text).toContain('[symbols]');
    expect(text).toContain('src/routes/auth.ts:12 handleLogin (← caller)');
    expect(text).toContain('[modules]');
    expect(text).toContain('src/store (downstream)');
    expect(text.trim().endsWith('</related_code>')).toBe(true);
  });
});
