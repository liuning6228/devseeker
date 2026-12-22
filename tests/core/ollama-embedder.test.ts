/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * tests/core/ollama-embedder.test.ts
 *
 * M4-Ollama · OllamaEmbedder 测试
 *
 * 覆盖：
 * - OllamaEmbedder.embed 单文本
 * - OllamaEmbedder.embed 多文本分批
 * - OllamaEmbedder.embed 空数组
 * - OllamaEmbedder.embed 超时
 * - OllamaEmbedder.embed HTTP 错误
 * - OllamaEmbedder.probe 在线/离线
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OllamaEmbedder } from '../../src/core/index/embedder.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

describe('OllamaEmbedder', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
  });

  it('单文本返回 768 维向量', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({
        embedding: new Array(768).fill(0.5),
        prompt_eval_count: 10,
      })),
    );
    const e = new OllamaEmbedder({ fetchImpl: fetchMock });
    const r = await e.embed(['hello world']);
    expect(r.vectors.length).toBe(1);
    expect(r.vectors[0].length).toBe(768);
    expect(r.totalTokens).toBe(10);
  });

  it('多文本分批（batchSize=2 时 3 条分 2 批调用）', async () => {
    fetchMock.mockImplementation(async () => new Response(
      JSON.stringify({ embedding: new Array(768).fill(0.5), prompt_eval_count: 5 }),
    ));
    const e = new OllamaEmbedder({ fetchImpl: fetchMock, batchSize: 2 });
    const r = await e.embed(['a', 'b', 'c']);
    expect(r.vectors.length).toBe(3);
    // batch 1 并发 2 条 + batch 2 并发 1 条 = 共 3 次调用（Ollama API 单条 prompt）
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('空数组返回空', async () => {
    const e = new OllamaEmbedder({ fetchImpl: fetchMock });
    const r = await e.embed([]);
    expect(r.vectors).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('超时抛 INDEX_EMBED_TIMEOUT', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation was aborted', 'AbortError'));
    const e = new OllamaEmbedder({ fetchImpl: fetchMock, timeoutMs: 100 });
    await expect(e.embed(['hello'])).rejects.toMatchObject({
      code: ErrorCodes.INDEX_EMBED_TIMEOUT,
    });
  });

  it('HTTP 500 抛 INDEX_EMBEDDER_UNAVAILABLE', async () => {
    fetchMock.mockResolvedValue(new Response('Internal Error', { status: 500 }));
    const e = new OllamaEmbedder({ fetchImpl: fetchMock });
    await expect(e.embed(['hello'])).rejects.toMatchObject({
      code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
    });
  });

  it('probe 返回 true 当 Ollama 在线', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'nomic-embed-text' }] })),
    );
    const e = new OllamaEmbedder({ fetchImpl: fetchMock });
    const ok = await e.probe();
    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/tags'),
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('probe 返回 false 当 Ollama 不可达', async () => {
    fetchMock.mockRejectedValue(new Error('Connection refused'));
    const e = new OllamaEmbedder({ fetchImpl: fetchMock });
    const ok = await e.probe();
    expect(ok).toBe(false);
  });

  it('默认配置使用正确的 URL 和模型名', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ embedding: new Array(768).fill(0.1) })),
    );
    const e = new OllamaEmbedder({ fetchImpl: fetchMock });
    await e.embed(['test']);
    const callUrl = fetchMock.mock.calls[0][0];
    const callBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(callUrl).toBe('http://127.0.0.1:11434/api/embeddings');
    expect(callBody.model).toBe('nomic-embed-text');
    expect(callBody.prompt).toBe('test');
  });

  it('超长输入按 maxInputChars 截断（避免 Ollama 500 input length）', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ embedding: new Array(768).fill(0.1) })),
    );
    const e = new OllamaEmbedder({ fetchImpl: fetchMock, maxInputChars: 300 });
    await e.embed(['x'.repeat(1000)]);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.prompt.length).toBeLessThanOrEqual(300);
    expect(body.prompt).toContain('输入过长已截断');
  });

  it('input length 500 时缩短输入并重试一次', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('the input length exceeds the context length', { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        embedding: new Array(768).fill(0.2),
        prompt_eval_count: 3,
      })));

    const e = new OllamaEmbedder({
      fetchImpl: fetchMock,
      maxInputChars: 1000,
      maxRetries: 1,
      retryDelayMs: 0,
    });
    const r = await e.embed(['y'.repeat(900)]);
    expect(r.vectors).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(secondBody.prompt.length).toBeLessThan(900);
  });

  it('dimension 属性正确', () => {
    const e = new OllamaEmbedder({ dimension: 768 });
    expect(e.dimension).toBe(768);
    expect(e.modelId).toBe('nomic-embed-text');
  });

  it('自定义配置生效', () => {
    const e = new OllamaEmbedder({
      baseUrl: 'http://localhost:11435',
      model: 'mxbai-embed-large',
      dimension: 1024,
      batchSize: 2,
      timeoutMs: 5000,
      fetchImpl: fetchMock,
    });
    expect(e.dimension).toBe(1024);
    expect(e.modelId).toBe('mxbai-embed-large');
  });
});

describe('OllamaEmbedder · 连续失败熔断（Phase 2）', () => {
  it('连续 5xx 达到阈值后快速失败，冷却后成功探测自动恢复', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Internal Error', { status: 500 }));
    const e = new OllamaEmbedder({
      fetchImpl: fetchMock,
      timeoutMs: 10,
      maxRetries: 0,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 30,
    });
    await expect(e.embed(['a'])).rejects.toMatchObject({ code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE });
    await expect(e.embed(['b'])).rejects.toMatchObject({ code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE });
    expect(e.isCircuitOpen()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(e.embed(['c'])).rejects.toMatchObject({
      code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
      message: expect.stringContaining('熔断'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await new Promise((r) => setTimeout(r, 40));
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ embedding: new Array(768).fill(0.1), prompt_eval_count: 1 })),
    );
    const ok = await e.embed(['d']);
    expect(ok.vectors).toHaveLength(1);
    expect(e.isCircuitOpen()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('v3.9.4 · 单次超时不重试并立即熔断，后续请求快速失败', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError'));
    const e = new OllamaEmbedder({
      fetchImpl: fetchMock,
      timeoutMs: 10,
      maxRetries: 1,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 60_000,
    });
    await expect(e.embed(['a'])).rejects.toMatchObject({ code: ErrorCodes.INDEX_EMBED_TIMEOUT });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(e.isCircuitOpen()).toBe(true);
    await expect(e.embed(['b'])).rejects.toMatchObject({
      code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
      message: expect.stringContaining('熔断'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
