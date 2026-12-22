/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file in the root directory.
 */

/**
 * GraphExtractor 真实 AST 测试（WP-07 复核）。
 *
 * 覆盖：
 * - TS/JS 嵌套调用不再丢失；箭头函数/函数表达式变量成为符号；普通变量不是符号
 * - class/impl 不再吞掉方法体调用（调用归属最近定义）
 * - Go method（field_identifier）名称提取、selector 取末段
 * - Java obj.method() 取方法名而非 receiver
 * - Python attribute 取末段、相对 import 解析
 * - import 规范化与 .js→.ts 候选 / 注入 resolver 优先
 */

import { describe, it, expect } from 'vitest';
import {
  extractGraphData,
} from '../../src/core/index/graph-extractor.js';
import type { FileExtractionResult } from '../../src/core/index/graph-index.js';

function symbol(result: FileExtractionResult, name: string) {
  return result.symbols.find((s) => s.name === name);
}

function calleeNames(result: FileExtractionResult, name: string): string[] {
  return symbol(result, name)?.calls.map((c) => c.calleeName) ?? [];
}

describe('graph-extractor · nested calls & JS/TS definitions', () => {
  it('区分 bare call 与 member call（供跨文件解析保守使用）', async () => {
    const result = await extractGraphData(
      'src/a.ts',
      'export function run() {\n  helper();\n  obj.helper();\n}\n',
    );
    const calls = symbol(result, 'run')?.calls ?? [];
    expect(calls.map((c) => [c.calleeName, c.member])).toEqual([
      ['helper', false],
      ['helper', true],
    ]);
  });

  it('JSX 文件使用 TSX 语法提取符号', async () => {
    const result = await extractGraphData(
      'src/App.jsx',
      'export function App() {\n  return <div>hello</div>;\n}\n',
    );
    expect(symbol(result, 'App')).toBeDefined();
  });

  it('TS：嵌套调用、箭头函数符号、类不吞方法调用、普通变量不建符号', async () => {
    const src = [
      "import { helper } from './util.js';",
      'export function outer() {',
      '  const local = 1;',
      '  items.map(foo).filter(Boolean);',
      '  function inner() { deep(); }',
      '  return inner();',
      '}',
      'export const arrow = (x: number) => helper(x);',
      'export const notFn = 1;',
      'class C { m() { helper(); } }',
    ].join('\n');

    const result = await extractGraphData('src/a.ts', src);
    const names = result.symbols.map((s) => s.name);

    expect(names).toContain('outer');
    expect(names).toContain('arrow');
    expect(names).toContain('inner');
    expect(names).toContain('C');
    expect(names).toContain('m');
    expect(names).not.toContain('local');
    expect(names).not.toContain('notFn');

    // 同一行内 items.map(...) 与其上的 .filter(...) 都进入调用集合；嵌套函数调用归属 inner
    expect(calleeNames(result, 'outer')).toEqual(expect.arrayContaining(['map', 'filter', 'inner']));
    expect(calleeNames(result, 'outer')).not.toContain('deep');
    expect(calleeNames(result, 'inner')).toEqual(['deep']);
    expect(calleeNames(result, 'arrow')).toEqual(['helper']);
    // class 不再把方法体里的 helper() 归到自己名下
    expect(calleeNames(result, 'C')).toEqual([]);
    expect(calleeNames(result, 'm')).toEqual(['helper']);

    expect(result.imports).toEqual([
      expect.objectContaining({ targetFile: 'src/util.ts' }),
    ]);
  });

  it('JS：函数表达式变量成为符号；JS 文件的 .js specifier 不映射成 .ts', async () => {
    const src = [
      "import { helper } from './util.js';",
      'const f = (x) => helper(x);',
      'const g = function () { return innerCall(); };',
    ].join('\n');

    const result = await extractGraphData('src/a.js', src);
    expect(result.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(['f', 'g']));
    expect(calleeNames(result, 'f')).toEqual(['helper']);
    expect(calleeNames(result, 'g')).toEqual(['innerCall']);
    expect(result.imports[0]?.targetFile).toBe('src/util.js');
  });

  it('注入 resolver 时优先使用其解析结果（.js→.ts 实际文件候选）', async () => {
    const result = await extractGraphData('src/a.ts', "import { x } from './util.js';", {
      resolveImport: (from, spec) => (
        from === 'src/a.ts' && spec === './util.js' ? 'src/util.ts' : undefined
      ),
    });
    expect(result.imports[0]?.targetFile).toBe('src/util.ts');
  });
});

describe('graph-extractor · 多语言 callee 名称与 import', () => {
  it('Go：method 名称提取（field_identifier），selector 取末段', async () => {
    const src = [
      'package p',
      'func (r *R) Run() { obj.Baz(); helper() }',
      'func plain() { pkg.Func() }',
    ].join('\n');

    const result = await extractGraphData('pkg/a.go', src);
    expect(symbol(result, 'Run')?.kind).toBe('method');
    expect(symbol(result, 'plain')?.kind).toBe('function');
    expect(calleeNames(result, 'Run')).toEqual(expect.arrayContaining(['Baz', 'helper']));
    expect(calleeNames(result, 'plain')).toEqual(['Func']);
  });

  it('Java：obj.foo() 取 foo 而非 receiver obj', async () => {
    const src = 'class A { void run() { obj.foo(); bar(); } }';
    const result = await extractGraphData('src/A.java', src);
    expect(symbol(result, 'run')?.kind).toBe('method');
    expect(calleeNames(result, 'run')).toEqual(expect.arrayContaining(['foo', 'bar']));
    expect(calleeNames(result, 'run')).not.toContain('obj');
    expect(calleeNames(result, 'A')).toEqual([]);
  });

  it('Python：attribute 取末段，相对 import 解析为工作区相对 .py 路径', async () => {
    const src = [
      'from .util import helper',
      'from . import sibling',
      'from ..common import shared',
      'class C:',
      '    def run(self):',
      '        return obj.method()',
    ].join('\n');

    const result = await extractGraphData('pkg/mod.py', src);
    expect(symbol(result, 'C')?.kind).toBe('class');
    expect(symbol(result, 'run')?.kind).toBe('function');
    expect(calleeNames(result, 'run')).toEqual(['method']);
    expect(calleeNames(result, 'C')).toEqual([]);

    const targets = result.imports.map((i) => i.targetFile).sort();
    expect(targets).toEqual(['common.py', 'pkg/sibling.py', 'pkg/util.py']);
  });

  it('Rust：field/scoped callee 取末段，impl 不吞方法体调用', async () => {
    const src = [
      'impl S {',
      '  fn m(&self) { self.bar(); crate::util::helper(); }',
      '}',
      'fn top() { baz(); }',
    ].join('\n');

    const result = await extractGraphData('src/a.rs', src);
    expect(calleeNames(result, 'm')).toEqual(expect.arrayContaining(['bar', 'helper']));
    expect(calleeNames(result, 'S')).toEqual([]);
    expect(calleeNames(result, 'top')).toEqual(['baz']);
  });
});
