/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 统一 token 估算单测（M4-B2 · D6）
 *
 * 覆盖：CJK 感知 / 排除 reasoningContent / 固定系数兼容分支。
 */

import { describe, it, expect } from 'vitest';
import {
  estimateRequestTokens,
  estimateTextTokens,
  estimateTokens,
  estimateToolSchemaTokens,
} from '../../src/core/context/token-estimate.js';
import type { Message } from '../../src/providers/types.js';

describe('estimateTextTokens', () => {
  it('纯英文 ≈ 4 字符/token', () => {
    expect(estimateTextTokens('abcd')).toBe(1);
    expect(estimateTextTokens('abcdefgh')).toBe(2);
  });

  it('纯中文 ≈ 2 字符/token（旧 length/4 会低估约 2×）', () => {
    expect(estimateTextTokens('你好')).toBe(1);
    expect(estimateTextTokens('你好世界')).toBe(2);
  });

  it('空串 → 0', () => {
    expect(estimateTextTokens('')).toBe(0);
  });

  it('中英混排按各自占比累加', () => {
    // 2 CJK (2/2=1) + 4 ascii (4/4=1) = 2
    expect(estimateTextTokens('你好abcd')).toBe(2);
  });

  it('CJK 同等字符长度下估算高于纯英文', () => {
    expect(estimateTextTokens('你好')).toBeGreaterThan(estimateTextTokens('ab'));
  });
});

describe('estimateTokens', () => {
  it('不含 reasoningContent（思维链不上行，D6）', () => {
    const withReasoning: Message[] = [
      { role: 'assistant', content: 'answer', reasoningContent: 'x'.repeat(1000) },
    ];
    const withoutReasoning: Message[] = [{ role: 'assistant', content: 'answer' }];
    expect(estimateTokens(withReasoning)).toBe(estimateTokens(withoutReasoning));
  });

  it('中文消息估算高于等长英文消息', () => {
    const zh: Message[] = [{ role: 'user', content: '你好世界你好世界' }];
    const en: Message[] = [{ role: 'user', content: 'abcdefghijkl' }];
    expect(estimateTokens(zh)).toBeGreaterThan(estimateTokens(en));
  });

  it('传入固定 charsPerToken 时走旧算法（兼容分支）', () => {
    const msgs: Message[] = [{ role: 'user', content: 'abcdefgh' }]; // 8 chars
    // 8/4 = 2 内容 token + 每条 1 的格式开销（固定分支用 totalChars/4）
    expect(estimateTokens(msgs, 4)).toBe(Math.ceil((8 + 4) / 4));
  });

  it('图片按约 85 token 计入', () => {
    const msgs: Message[] = [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }] },
    ];
    expect(estimateTokens(msgs)).toBeGreaterThan(80);
  });
});

describe('estimateToolSchemaTokens', () => {
  it('工具 schema 计入请求估算', () => {
    expect(estimateToolSchemaTokens()).toBe(0);
    const tokens = estimateToolSchemaTokens([
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ]);
    expect(tokens).toBeGreaterThan(0);
  });

  it('请求估算 = 消息 + tool schema', () => {
    const messages: Message[] = [{ role: 'user', content: 'hello' }];
    const tools = [{
      type: 'function' as const,
      function: {
        name: 'read_file',
        description: 'read a file',
        parameters: { type: 'object' },
      },
    }];
    expect(estimateRequestTokens(messages, tools))
      .toBe(estimateTokens(messages) + estimateToolSchemaTokens(tools));
  });
});
