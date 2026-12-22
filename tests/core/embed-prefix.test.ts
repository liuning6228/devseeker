/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { embedInputPrefix } from '../../src/core/index/embed-prefix.js';

describe('embedInputPrefix', () => {
  it('E5 保持 query/passage 前缀', () => {
    expect(embedInputPrefix('Xenova/multilingual-e5-small', 'query')).toBe('query: ');
    expect(embedInputPrefix('Xenova/multilingual-e5-small', 'passage')).toBe('passage: ');
  });

  it('BGE 中文使用检索 instruction，passage 不加前缀', () => {
    expect(embedInputPrefix('Xenova/bge-small-zh-v1.5', 'query'))
      .toContain('检索相关文章');
    expect(embedInputPrefix('Xenova/bge-small-zh-v1.5', 'passage')).toBe('');
  });
});
