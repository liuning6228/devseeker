/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  chunkMessagesForSummary,
  summarizeMessagesWithProvider,
} from '../../src/core/context/manager.js';
import type { Message } from '../../src/providers/types.js';

class FakeSummaryProvider {
  readonly id = 'fake:summary';
  readonly modelId = 'fake-model';
  readonly calls: string[] = [];

  createMessage(opts: { messages: Message[] }) {
    this.calls.push(opts.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n'));
    const index = this.calls.length;
    const text = `<compacted_turns><turn>chunk-${index}</turn></compacted_turns>`;
    return (async function* () {
      yield { type: 'text_delta', text };
      yield { type: 'done', reason: 'stop' };
    })();
  }
}

function longMessages(count: number): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    role: 'tool' as const,
    name: 'bash',
    content: `command-${i} ${'x'.repeat(2000)}`,
  }));
}

describe('语义摘要分块', () => {
  it('超过请求体预算时按消息边界切块，且每块非空', () => {
    const chunks = chunkMessagesForSummary(longMessages(20), 4_000);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat()).toHaveLength(20);
    expect(chunks.every((c) => c.length > 0)).toBe(true);
  });

  it('分块摘要逐块调用 provider 并合并为一个 XML', async () => {
    const provider = new FakeSummaryProvider();
    const result = await summarizeMessagesWithProvider({
      messages: longMessages(20),
      provider,
      requestLimits: { maxRequestBytes: 4_000 },
      maxTokens: 4096,
    });

    expect(provider.calls.length).toBeGreaterThan(1);
    expect(result?.summary.startsWith('<compacted_turns>')).toBe(true);
    expect(result?.summary.endsWith('</compacted_turns>')).toBe(true);
    expect(result?.summary).toContain('<turn>chunk-1</turn>');
    expect(result?.summary).toContain(`<turn>chunk-${provider.calls.length}</turn>`);
  });

  it('小历史只调用一次，保持原包装', async () => {
    const provider = new FakeSummaryProvider();
    const result = await summarizeMessagesWithProvider({
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'world' },
      ],
      provider,
    });
    expect(provider.calls).toHaveLength(1);
    expect(result?.summary).toBe('<compacted_turns><turn>chunk-1</turn></compacted_turns>');
  });
});

describe('语义摘要分块 · v3.9.3 预算与长度截断容错', () => {
  it('分块路径每块 maxTokens 至少 4096', async () => {
    const seenMax: number[] = [];
    const provider = {
      id: 'fake:summary',
      modelId: 'fake-model',
      createMessage: (opts: { maxTokens?: number }) => {
        seenMax.push(opts.maxTokens ?? 0);
        return (async function* () {
          yield { type: 'text_delta', text: '<compacted_turns><turn>ok</turn></compacted_turns>' };
          yield { type: 'done', reason: 'stop' };
        })();
      },
    };
    const result = await summarizeMessagesWithProvider({
      messages: longMessages(50),
      provider,
      requestLimits: { maxRequestBytes: 20_000 },
      maxTokens: 16_384,
    });
    expect(result).not.toBeNull();
    expect(seenMax.length).toBeGreaterThan(1);
    expect(Math.min(...seenMax)).toBeGreaterThanOrEqual(4096);
  });

  it('某块 reason=length 时自动二分重试并合并，不整单丢弃', async () => {
    let calls = 0;
    let failures = 0;
    let onErrorCalls = 0;
    const provider = {
      id: 'fake:summary',
      modelId: 'fake-model',
      createMessage: (opts: { messages: Message[] }) => {
        calls += 1;
        const promptChars = opts.messages
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join('\n').length;
        const tooBig = promptChars > 8000;
        return (async function* () {
          if (tooBig) {
            failures += 1;
            yield { type: 'text_delta', text: '<compacted_turns><turn>truncated' };
            yield { type: 'done', reason: 'length' };
            return;
          }
          yield { type: 'text_delta', text: `<compacted_turns><turn>small-${calls}</turn></compacted_turns>` };
          yield { type: 'done', reason: 'stop' };
        })();
      },
    };
    const result = await summarizeMessagesWithProvider({
      messages: longMessages(50),
      provider,
      requestLimits: { maxRequestBytes: 20_000 },
      maxTokens: 16_384,
      onError: () => { onErrorCalls += 1; },
    });
    expect(result?.summary).toContain('<compacted_turns>');
    expect(result?.summary).toContain('<turn>small-');
    expect(failures).toBeGreaterThan(0);
    expect(calls).toBeGreaterThan(2);
    expect(onErrorCalls).toBe(0);
  });

  it('无法二分恢复时上报原始错误并回退 null', async () => {
    const errors: string[] = [];
    const provider = {
      id: 'fake:summary',
      modelId: 'fake-model',
      createMessage: () => (async function* () {
        yield { type: 'done', reason: 'length' };
      })(),
    };
    const result = await summarizeMessagesWithProvider({
      messages: longMessages(50),
      provider,
      requestLimits: { maxRequestBytes: 20_000 },
      maxTokens: 16_384,
      onError: (e) => errors.push(String(e)),
    });
    expect(result).toBeNull();
    expect(errors.join('\n')).toContain('reason=length');
  });
});

describe('语义摘要 · v3.9.4 格式漂移重试', () => {
  it('响应缺少 <compacted_turns> 包裹时自动重试一次', async () => {
    let calls = 0;
    let onErrorCalls = 0;
    const provider = {
      id: 'fake:summary',
      modelId: 'fake-model',
      createMessage: () => {
        calls += 1;
        const idx = calls;
        return (async function* () {
          if (idx === 1) {
            yield { type: 'text_delta', text: 'plain summary without tags' };
            yield { type: 'done', reason: 'stop' };
            return;
          }
          yield { type: 'text_delta', text: '<compacted_turns><turn>fixed</turn></compacted_turns>' };
          yield { type: 'done', reason: 'stop' };
        })();
      },
    };
    const result = await summarizeMessagesWithProvider({
      messages: [{ role: 'user', content: 'hello' }],
      provider,
      maxTokens: 16_384,
      onError: () => { onErrorCalls += 1; },
    });
    expect(result?.summary).toContain('<turn>fixed</turn>');
    expect(calls).toBe(2);
    expect(onErrorCalls).toBe(0);
  });

  it('两次都缺 XML 时上报响应预览', async () => {
    let calls = 0;
    const errors: string[] = [];
    const provider = {
      id: 'fake:summary',
      modelId: 'fake-model',
      createMessage: () => {
        calls += 1;
        return (async function* () {
          yield { type: 'text_delta', text: 'unexpected plain output' };
          yield { type: 'done', reason: 'stop' };
        })();
      },
    };
    const result = await summarizeMessagesWithProvider({
      messages: [{ role: 'user', content: 'hello' }],
      provider,
      maxTokens: 16_384,
      onError: (e) => errors.push(String(e)),
    });
    expect(result).toBeNull();
    expect(calls).toBe(2);
    expect(errors.join('\n')).toContain('did not contain <compacted_turns>');
    expect(errors.join('\n')).toContain('unexpected plain output');
  });
});

describe('语义摘要请求参数', () => {
  it('强制关闭 thinking，避免推理 token 挤占输出预算导致 length 截断', async () => {
    const seen: Array<{ thinking?: string; maxTokens?: number }> = [];
    const provider = {
      id: 'fake:summary',
      modelId: 'fake-model',
      createMessage: (opts: { messages: Message[]; thinking?: string; maxTokens?: number }) => {
        seen.push({ thinking: opts.thinking, maxTokens: opts.maxTokens });
        return (async function* () {
          yield { type: 'text_delta', text: '<compacted_turns><turn>ok</turn></compacted_turns>' };
          yield { type: 'done', reason: 'stop' };
        })();
      },
    };
    const result = await summarizeMessagesWithProvider({
      messages: [{ role: 'user', content: 'hello' }],
      provider,
      maxTokens: 16_384,
    });
    expect(result?.summary).toContain('<compacted_turns>');
    expect(seen[0]?.thinking).toBe('off');
    expect(seen[0]?.maxTokens).toBe(16_384);
  });
});
