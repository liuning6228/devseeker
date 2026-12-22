/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { pickWebTreeSitterRefs } from '../../src/core/index/ast-chunker.js';

class FakeParser {
  static init(): Promise<unknown> {
    return Promise.resolve();
  }
}

describe('web-tree-sitter 导出形态兼容', () => {
  it('识别 mod.Parser', () => {
    const refs = pickWebTreeSitterRefs({ Parser: FakeParser });
    expect(refs?.ParserCtor).toBe(FakeParser);
  });

  it('识别 mod.default.Parser', () => {
    const refs = pickWebTreeSitterRefs({ default: { Parser: FakeParser } });
    expect(refs?.ParserCtor).toBe(FakeParser);
  });

  it('识别 mod.default 本身是 Parser 的形态', () => {
    const refs = pickWebTreeSitterRefs({ default: FakeParser });
    expect(refs?.ParserCtor).toBe(FakeParser);
  });

  it('没有带 init 的构造函数时返回 undefined', () => {
    expect(pickWebTreeSitterRefs({})).toBeUndefined();
    expect(pickWebTreeSitterRefs({ Parser: class {} })).toBeUndefined();
    expect(pickWebTreeSitterRefs({ default: { init: () => Promise.resolve() } })).toBeUndefined();
  });
});
