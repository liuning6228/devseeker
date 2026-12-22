/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file in the root directory.
 */

import { describe, it, expect } from 'vitest';
import { GraphSearchSource, extractIdentifiers } from '../../src/core/index/graph-index.js';
import type { GraphIndex } from '../../src/core/index/graph-index.js';

function fakeGraph(over: Partial<Record<string, unknown>> = {}): GraphIndex {
  return {
    size: () => 1,
    findSymbolsByName: (name: string) => (
      name === 'UserService'
        ? [{ name, kind: 'class', filePath: 'src/user.ts', startLine: 10, endLine: 40 }]
        : []
    ),
    findCallers: (name: string) => (
      name === 'findUserById'
        ? [{ name: 'handler', kind: 'function', filePath: 'src/handler.ts', startLine: 5, endLine: 9 }]
        : []
    ),
    findCallees: () => [],
    ...over,
  } as unknown as GraphIndex;
}

describe('GraphSearchSource · WP-07', () => {
  it('extractIdentifiers 支持蛇形、点分、反引号与驼峰', () => {
    const ids = extractIdentifiers('找 `ToolRunner` 的 read_file / obj.method 与 UserService');
    expect(ids).toEqual(expect.arrayContaining(['ToolRunner', 'read_file', 'method', 'UserService']));
    // 点分成员只取末段，不再把 receiver 当成独立标识符
    expect(ids).not.toContain('obj');
  });

  it('extractIdentifiers 不把文件名/扩展名当作标识符', () => {
    expect(extractIdentifiers('查看 src/core/foo.ts 与 package.json')).toEqual([]);
    expect(extractIdentifiers('修复 read_file 的截断逻辑')).toEqual(['read_file']);
    // 真实方法调用（后面跟括号）仍保留末段
    expect(extractIdentifiers('response.json() 做了什么')).toContain('json');
  });

  it('查询符号定义也能命中（不只 callers/callees）', async () => {
    const src = new GraphSearchSource(fakeGraph());
    const hits = await src.search('UserService 在哪里定义', 5);
    expect(hits.map((h) => h.filePath)).toContain('src/user.ts');
  });

  it('点分/方法调用查询命中调用关系', async () => {
    const src = new GraphSearchSource(fakeGraph());
    const hits = await src.search('handler 怎么调用 findUserById()', 5);
    expect(hits.map((h) => h.filePath)).toContain('src/handler.ts');
  });
});
