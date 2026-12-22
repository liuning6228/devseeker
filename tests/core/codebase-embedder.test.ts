/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * DashScopeEmbedder 单测（mock fetch）
 */

import { describe, it, expect, vi } from 'vitest';
import {
  DashScopeEmbedder,
  OpenAICompatibleEmbedder,
  QwenEmbedder,
  OPENAI_DIM_BY_MODEL,
  OPENAI_DEFAULT_BASE,
  QWEN_DEFAULT_BASE,
  QWEN_DEFAULT_MODEL,
} from '../../src/core/index/embedder.js';
import { AgentError, ErrorCodes } from '../../src/core/errors/index.js';

function makeResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: new Headers(),
  } as unknown as Response;
}

describe('DashScopeEmbedder', () => {
  it('throws when apiKey missing', () => {
    // @ts-expect-error testing missing key
    expect(() => new DashScopeEmbedder({})).toThrow(AgentError);
  });

  it('returns empty for empty input', async () => {
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      fetchImpl: vi.fn(),
    });
    const r = await embedder.embed([]);
    expect(r.vectors).toEqual([]);
  });

  it('calls DashScope endpoint and parses vectors', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse({
        data: [
          { embedding: [0.1, 0.2, 0.3], index: 0 },
          { embedding: [0.4, 0.5, 0.6], index: 1 },
        ],
        usage: { total_tokens: 10 },
      }),
    );
    const embedder = new DashScopeEmbedder({
      apiKey: 'sk-test',
      dimension: 3,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const r = await embedder.embed(['a', 'b']);
    expect(r.vectors).toEqual([
      [0.1, 0.2, 0.3],
      [0.4, 0.5, 0.6],
    ]);
    expect(r.totalTokens).toBe(10);

    // 校验请求
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/embeddings');
    const init2 = init as RequestInit & { headers: Record<string, string> };
    expect(init2.method).toBe('POST');
    expect(init2.headers.Authorization).toBe('Bearer sk-test');
    const payload = JSON.parse(init2.body as string);
    expect(payload.model).toBe('text-embedding-v3');
    expect(payload.input).toEqual(['a', 'b']);
  });

  it('throws PARSE_FAIL when returned dimension mismatches config', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse({ data: [{ embedding: [0.1, 0.2], index: 0 }] }),
    );
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      dimension: 3,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(embedder.embed(['a'])).rejects.toMatchObject({
      code: ErrorCodes.INDEX_PARSE_FAIL,
    });
  });

  it('batches large input sets according to batchSize', async () => {
    const fetchMock = vi.fn();
    // 第一个批次 2 条
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        data: [
          { embedding: [0.1], index: 0 },
          { embedding: [0.2], index: 1 },
        ],
      }),
    );
    // 第二个批次 1 条
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        data: [{ embedding: [0.3], index: 0 }],
      }),
    );

    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      batchSize: 2,
      dimension: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const r = await embedder.embed(['a', 'b', 'c']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r.vectors).toEqual([[0.1], [0.2], [0.3]]);
  });

  it('reorders vectors by index field', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse({
        data: [
          { embedding: [9], index: 2 },
          { embedding: [7], index: 0 },
          { embedding: [8], index: 1 },
        ],
      }),
    );
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      dimension: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const r = await embedder.embed(['a', 'b', 'c']);
    expect(r.vectors).toEqual([[7], [8], [9]]);
  });

  it('throws RATE_LIMITED on HTTP 429', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse({ error: 'rl' }, 429));
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(embedder.embed(['x'])).rejects.toMatchObject({
      code: ErrorCodes.INDEX_EMBED_RATE_LIMITED,
    });
  });

  it('throws INVALID_API_KEY on HTTP 401/403', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse({ error: 'auth' }, 401));
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(embedder.embed(['x'])).rejects.toMatchObject({
      code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
    });
  });

  it('throws on server 5xx', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse('oops', 500));
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const err = await embedder.embed(['x']).catch((e) => e);
    expect(err.code).toBe(ErrorCodes.PROVIDER_SERVER_5XX);
    expect(err.retryable).toBe(true);
  });

  it('throws PARSE_FAIL when data field missing', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse({ foo: 'bar' }));
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(embedder.embed(['x'])).rejects.toMatchObject({
      code: ErrorCodes.INDEX_PARSE_FAIL,
    });
  });

  it('throws PARSE_FAIL when a vector is missing', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse({
        data: [{ embedding: [0.1], index: 0 }],
      }),
    );
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    // 期望 2 条却只回 1
    await expect(embedder.embed(['a', 'b'])).rejects.toMatchObject({
      code: ErrorCodes.INDEX_PARSE_FAIL,
    });
  });

  it('uses custom baseUrl when given', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(makeResponse({ data: [{ embedding: [1], index: 0 }] }));
    const embedder = new DashScopeEmbedder({
      apiKey: 'k',
      baseUrl: 'https://example.com/v1/',
      dimension: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await embedder.embed(['a']);
    expect(fetchMock.mock.calls[0][0]).toBe('https://example.com/v1/embeddings');
  });

  // v1.0.2：timeout 纳入 retry 白名单
  it('retries once on timeout abort and succeeds', async () => {
    const fetchMock = vi.fn();
    // 第 1 次：模拟 AbortController.abort（后端识别为 TIMEOUT）
    fetchMock.mockRejectedValueOnce(new Error('The operation was aborted.'));
    // 第 2 次：重试成功
    fetchMock.mockResolvedValueOnce(
      makeResponse({
        data: [{ embedding: [0.42], index: 0 }],
        usage: { total_tokens: 3 },
      }),
    );

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const embedder = new DashScopeEmbedder({
        apiKey: 'k',
        dimension: 1,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      const p = embedder.embed(['a']);
      // 跳过 retry 之间的 1s 退避
      await vi.advanceTimersByTimeAsync(1100);
      const r = await p;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(r.vectors).toEqual([[0.42]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws INDEX_EMBED_TIMEOUT after 2 consecutive timeouts', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('aborted'));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const embedder = new DashScopeEmbedder({
        apiKey: 'k',
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      const p = embedder.embed(['a']).catch((e) => e);
      await vi.advanceTimersByTimeAsync(1100);
      const err = await p;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((err as AgentError).code).toBe(ErrorCodes.INDEX_EMBED_TIMEOUT);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── T1 · DashScopeEmbedder 泛化为 OpenAICompatibleEmbedder 后的回归 ───
describe('OpenAICompatibleEmbedder 泛化（T1）', () => {
  it('DashScopeEmbedder 是 OpenAICompatibleEmbedder 的别名（instanceof 兼容）', () => {
    expect(DashScopeEmbedder).toBe(OpenAICompatibleEmbedder);
    const e = new DashScopeEmbedder({ apiKey: 'k', fetchImpl: vi.fn() });
    expect(e).toBeInstanceOf(OpenAICompatibleEmbedder);
    expect(e.embed).toBeTypeOf('function');
  });

  it('OPENAI_DIM_BY_MODEL 覆盖 OpenAI 常见嵌入模型与 DashScope 默认模型', () => {
    expect(OPENAI_DIM_BY_MODEL['text-embedding-v3']).toBe(1024);
    expect(OPENAI_DIM_BY_MODEL['text-embedding-3-small']).toBe(1536);
    expect(OPENAI_DIM_BY_MODEL['text-embedding-3-large']).toBe(3072);
  });

  it.each([
    ['text-embedding-3-small', 1536],
    ['text-embedding-3-large', 3072],
    ['text-embedding-v3', 1024],
  ])('未显式维度时按模型查表：%s → %i 维', (model, dim) => {
    const e = new OpenAICompatibleEmbedder({ apiKey: 'k', model, fetchImpl: vi.fn() });
    expect(e.dimension).toBe(dim);
  });

  it('模型名查表大小写不敏感', () => {
    const e = new OpenAICompatibleEmbedder({ apiKey: 'k', model: 'Text-Embedding-3-Small', fetchImpl: vi.fn() });
    expect(e.dimension).toBe(1536);
  });

  it('未知模型回落默认 1024 维', () => {
    const e = new OpenAICompatibleEmbedder({ apiKey: 'k', model: 'my-unknown-embedder', fetchImpl: vi.fn() });
    expect(e.dimension).toBe(1024);
  });

  it('显式 dimension 优先于维度表', () => {
    const e = new OpenAICompatibleEmbedder({
      apiKey: 'k',
      model: 'text-embedding-3-small',
      dimension: 64,
      fetchImpl: vi.fn(),
    });
    expect(e.dimension).toBe(64);
  });

  it('未显式 baseUrl 时默认百炼兼容端点（向后兼容）', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse({ data: [{ embedding: [0.1], index: 0 }] }));
    const e = new OpenAICompatibleEmbedder({
      apiKey: 'k',
      dimension: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await e.embed(['a']);
    expect(fetchMock.mock.calls[0][0]).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings');
  });

  it('OPENAI_DEFAULT_BASE 供 openai-compatible 分支作为默认端点', async () => {
    expect(OPENAI_DEFAULT_BASE).toBe('https://api.openai.com/v1');
    const fetchMock = vi.fn().mockResolvedValue(makeResponse({ data: [{ embedding: [0.1], index: 0 }] }));
    const e = new OpenAICompatibleEmbedder({
      apiKey: 'k',
      dimension: 1,
      baseUrl: OPENAI_DEFAULT_BASE,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await e.embed(['a']);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/embeddings');
  });
});


/**
 * v2.7 · QwenEmbedder（DashScope 原生 embedding 协议）
 *
 * 锁住四件事：端点走 /services/embeddings/...（不是 /embeddings）；
 * input 用 { texts }；output.embeddings 按 text_index 回填；维度不一致时明确报错。
 */
describe('QwenEmbedder', () => {
  const okBody = (vectors: number[][]) => ({
    output: { embeddings: vectors.map((embedding, text_index) => ({ text_index, embedding })) },
    usage: { total_tokens: 7 },
  });

  it('默认端点与模型：POST {base}/services/embeddings/text-embedding/text-embedding', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(okBody([[1, 2, 3]])));
    const embedder = new QwenEmbedder({
      apiKey: 'sk-qwen',
      dimension: 3,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const r = await embedder.embed(['你好']);
    expect(r.vectors).toEqual([[1, 2, 3]]);
    expect(r.totalTokens).toBe(7);
    expect(embedder.modelId).toBe(QWEN_DEFAULT_MODEL);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${QWEN_DEFAULT_BASE}/services/embeddings/text-embedding/text-embedding`);
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer sk-qwen' });
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body).toMatchObject({ model: QWEN_DEFAULT_MODEL, input: { texts: ['你好'] } });
    // 未显式配置维度 → 不带 parameters，避免模型不支持该参数时 400
    expect(body.parameters).toBeUndefined();
  });

  it('显式维度才会带上 parameters.dimension', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(okBody([[1, 2]])));
    const embedder = new QwenEmbedder({
      apiKey: 'k',
      dimension: 2,
      explicitDimension: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await embedder.embed(['x']);
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(body.parameters).toEqual({ dimension: 2 });
  });

  it('按 text_index 回填（服务端可乱序）', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse({
        output: {
          embeddings: [
            { text_index: 1, embedding: [9, 9] },
            { text_index: 0, embedding: [1, 1] },
          ],
        },
      }),
    );
    const embedder = new QwenEmbedder({
      apiKey: 'k',
      dimension: 2,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const r = await embedder.embed(['a', 'b']);
    expect(r.vectors).toEqual([[1, 1], [9, 9]]);
  });

  it('兼容网关透传的 data[] 形状', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse({ data: [{ index: 0, embedding: [4, 5] }] }),
    );
    const embedder = new QwenEmbedder({
      apiKey: 'k',
      dimension: 2,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const r = await embedder.embed(['a']);
    expect(r.vectors).toEqual([[4, 5]]);
  });

  it('维度不一致 → 明确报错并提示应填的 embedDimension', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse(okBody([[1, 2, 3, 4]])));
    const embedder = new QwenEmbedder({
      apiKey: 'k',
      dimension: 2,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(embedder.embed(['a'])).rejects.toThrow(/维度不匹配.*4 维.*2 维/s);
  });

  it('HTTP 200 + code/message 的业务错误也要抛出', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeResponse({ code: 'InvalidParameter', message: 'model not found' }),
    );
    const embedder = new QwenEmbedder({
      apiKey: 'k',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(embedder.embed(['a'])).rejects.toThrow(/InvalidParameter.*model not found/s);
  });

  it('鉴权失败映射为 PROVIDER_AUTH_INVALID_API_KEY', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeResponse({}, 401));
    const embedder = new QwenEmbedder({
      apiKey: 'bad',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await expect(embedder.embed(['a'])).rejects.toMatchObject({
      code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
    });
  });

  it('按 batchSize 分批并在拼接后保持原顺序', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(makeResponse(okBody([[1], [2]])))
      .mockResolvedValueOnce(makeResponse(okBody([[3]])));
    const embedder = new QwenEmbedder({
      apiKey: 'k',
      dimension: 1,
      batchSize: 2,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const r = await embedder.embed(['a', 'b', 'c']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r.vectors).toEqual([[1], [2], [3]]);
  });
});
