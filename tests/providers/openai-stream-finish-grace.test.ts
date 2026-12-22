/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · 收到 finish_reason 后连接不关闭 / 没有 [DONE] 也必须在宽限窗口内收口
 *
 * 修复前：OpenAI 兼容 Provider 的 streamOnce 等 parseSSEStream 自然结束才 yield done；
 * 网关发了 finish_reason 后保持长连接不关，会干等 15s chunk 超时 → 判 STREAM_BROKEN
 * 并丢弃已生成正文重新请求。
 * 修复后：StreamParser 暴露 hasFinishReason()；streamOnce 在收到 finish_reason 后
 * 给尾块（usage / [DONE]）300ms 宽限窗口，到期即按已知 finish_reason 正常 yield done。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpenAIProvider } from '../../src/providers/openai.js';
import { StreamParser } from '../../src/providers/stream-parser.js';
import type { StreamEvent } from '../../src/providers/types.js';
import { initLogger } from '../../src/infra/logger.js';

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`test timeout after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function drain(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

/** 返回一个发出 frames 后永不关闭的 SSE Response */
function stallingSseResponse(frames: string[]): {
  response: Response;
  close: () => void;
} {
  const enc = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      for (const f of frames) c.enqueue(enc.encode(f));
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
  return {
    response,
    close: () => {
      try { controller.close(); } catch { /* already closed */ }
    },
  };
}

describe('回归 · finish_reason 后宽限收口', () => {
  it('StreamParser.hasFinishReason 在收到 finish_reason 前后正确切换', () => {
    const p = new StreamParser();
    expect(p.hasFinishReason()).toBe(false);
    for (const ev of p.consume({
      choices: [{ delta: { content: 'hi' } }],
    } as any)) void ev;
    expect(p.hasFinishReason()).toBe(false);
    for (const ev of p.consume({
      choices: [{ delta: {}, finish_reason: 'stop' }],
    } as any)) void ev;
    expect(p.hasFinishReason()).toBe(true);
    expect(p.getDoneReason()).toBe('stop');
  });

  it('finish_reason 已到但连接不关/无 [DONE]：正常 yield text + done，不等 15s 超时', async () => {
    const { response, close } = stallingSseResponse([
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
    ]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const provider = new OpenAIProvider({ apiKey: 'sk-test' });
    const started = Date.now();
    try {
      const events = await withTimeout(
        drain(provider.createMessage({ messages: [{ role: 'user', content: 'hi' }] })),
        3_000,
      );
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(events).toContainEqual({ type: 'text_delta', text: 'hi' });
      expect(events[events.length - 1]).toEqual({ type: 'done', reason: 'stop' });
      expect(events.some((e) => e.type === 'error')).toBe(false);
    } finally {
      close();
    }
  });

  it('finish_reason 后紧跟的 usage 尾块仍在宽限窗口内被消费', async () => {
    const { response, close } = stallingSseResponse([
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
    ]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const provider = new OpenAIProvider({ apiKey: 'sk-test' });
    try {
      const events = await withTimeout(
        drain(provider.createMessage({ messages: [{ role: 'user', content: 'hi' }] })),
        3_000,
      );
      expect(events).toContainEqual({
        type: 'usage',
        promptTokens: 10,
        completionTokens: 2,
      });
      expect(events[events.length - 1]).toEqual({ type: 'done', reason: 'stop' });
    } finally {
      close();
    }
  });
});
