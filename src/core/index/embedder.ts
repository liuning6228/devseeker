/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Embedder 抽象 + OpenAI 兼容 embedding 客户端（DashScope 为默认端点） + Ollama 本地客户端
 *
 * 来源：Plan Task 4.3（方案 B 远程，text-embedding-v3）
 * M4-Ollama：新增 OllamaEmbedder（nomic-embed-text 768 维，本地零成本）
 * C-0/T1（2026-09-04）：DashScopeEmbedder 泛化为 OpenAICompatibleEmbedder，
 *   支持任意 OpenAI 兼容 /embeddings 端点（OpenAI / MiniMax / 硅基流动 / 火山引擎等）；
 *   DashScopeEmbedder 保留为向后兼容别名（同值导出，instanceof 兼容）。
 *
 * 端到端协议（OpenAI 兼容）：
 *   POST {baseUrl}/embeddings
 *   Body: { model, input: string | string[], encoding_format?: 'float' }
 *   Resp: { data: [{ embedding: number[], index }], usage: { total_tokens } }
 *
 * Ollama embedding：
 *   POST http://localhost:11434/api/embeddings
 *   Body: { model, prompt: string }
 *   Resp: { embedding: number[] }
 *
 * 默认：
 * - baseUrl https://dashscope.aliyuncs.com/compatible-mode/v1（openai-compatible 分支用 OPENAI_DEFAULT_BASE）
 * - model text-embedding-v3（1024 维）
 * - 批次 10（DashScope 2026-Q1 起将 text-embedding-v3 服务端上限从 25 收紧到 10；
 *   报错示例：`InvalidParameter: batch size is invalid, it should not be larger than 10.`）
 */

import { AgentError, ErrorCodes } from '../errors/index.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('index.embedder');

export interface EmbedResult {
  /** 与输入一一对应的向量 */
  vectors: number[][];
  /** 模型报告的 token 数（可选） */
  totalTokens?: number;
}

/**
 * Embedder 调用选项（v1.2.0 W13.4 引入）。
 *
 * 部分模型（如 multilingual-e5-*）区分 passage 与 query，需要在 input 前加前缀：
 *   - passage 场景（入库文档索引）：`passage: <text>`
 *   - query   场景（搜索时）：`query: <text>`
 *
 * DashScope / 其他不区分 passage/query 的实现可忽略此参数。
 */
export interface EmbedOptions {
  /** 默认 'passage' */
  kind?: 'passage' | 'query';
}

export interface Embedder {
  /** 向量维度 */
  readonly dimension: number;
  /** 模型标识（用于缓存键） */
  readonly modelId: string;
  embed(inputs: string[], opts?: EmbedOptions): Promise<EmbedResult>;
}

/**
 * OpenAI 兼容 Embedder 配置（任意实现 /embeddings 协议的端点）。
 *
 * ⚠️ 本接口由 DashScopeEmbedderConfig 泛化而来，字段完全兼容；
 * 旧类型名 DashScopeEmbedderConfig 保留为别名（见文件底部）。
 */
export interface OpenAICompatibleEmbedderConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  dimension?: number;
  /** 单次请求最大条数；默认 10 */
  batchSize?: number;
  /** 超时毫秒；默认 60000（v1.0.2 从 30s 提升到 60s，给服务端冷启动留空间） */
  timeoutMs?: number;
  /** 自定义 fetch（便于单测注入） */
  fetchImpl?: typeof fetch;
}

const DEFAULT_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const DEFAULT_MODEL = 'text-embedding-v3';
const DEFAULT_DIM = 1024;
const DEFAULT_BATCH = 10;
// v1.0.2：30s → 60s；大仓库首次建索引 + 服务端冷启动场景下 30s 偏紧
const DEFAULT_TIMEOUT = 60_000;

/** openai-compatible 分支未显式配置 baseUrl 时的默认端点（OpenAI 官方） */
export const OPENAI_DEFAULT_BASE = 'https://api.openai.com/v1';

/** T1 · 模型 → 默认向量维度表：未显式配置 embedDimension 时按模型自动选择 */
export const OPENAI_DIM_BY_MODEL: Record<string, number> = {
  'text-embedding-v3': 1024,
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
};

export class OpenAICompatibleEmbedder implements Embedder {
  readonly dimension: number;
  readonly modelId: string;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: OpenAICompatibleEmbedderConfig) {
    if (!cfg.apiKey) {
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: 'embedding 缺少 apiKey',
      });
    }
    this.apiKey = cfg.apiKey;
    this.baseUrl = (cfg.baseUrl ?? DEFAULT_BASE).replace(/\/$/, '');
    this.modelId = cfg.model ?? DEFAULT_MODEL;
    // T1 · 维度自适应：显式配置优先；否则按模型查默认维度表；未知模型回落 1024
    this.dimension = cfg.dimension ?? OPENAI_DIM_BY_MODEL[this.modelId.toLowerCase()] ?? DEFAULT_DIM;
    this.batchSize = Math.max(1, cfg.batchSize ?? DEFAULT_BATCH);
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT;
    this.fetchImpl = cfg.fetchImpl ?? globalThis.fetch;
    if (!this.fetchImpl) {
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: '运行环境缺少 fetch 实现',
      });
    }
  }

  async embed(inputs: string[], _opts?: EmbedOptions): Promise<EmbedResult> {
    // DashScope text-embedding-v3 不区分 passage/query，忽略 opts.kind。
    if (!inputs.length) return { vectors: [] };

    const vectors: number[][] = new Array(inputs.length);
    let totalTokens = 0;

    for (let i = 0; i < inputs.length; i += this.batchSize) {
      const batch = inputs.slice(i, i + this.batchSize);
      // 网络抖动 / 冷启动超时时自动重试 1 次
      // v1.0.2：TIMEOUT 也纳入 retry 白名单（之前只认 UNAVAILABLE，导致冷启动一次超时直接挂掉整个 reindex）
      let attempt = 0;
      let lastErr: unknown;
      let callResult: { data: Array<{ embedding: number[]; index: number }>; usage?: { total_tokens?: number } } | null = null;
      while (attempt < 2) {
        try {
          callResult = await this.callOnce(batch);
          break;
        } catch (e) {
          lastErr = e;
          const code = (e as AgentError).code;
          const retryable =
            code === ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE ||
            code === ErrorCodes.INDEX_EMBED_TIMEOUT;
          if (!retryable) throw e;
          attempt += 1;
          if (attempt >= 2) throw e;
          // 超时场景多给 DashScope 冷启动喘息（500ms → 1000ms）
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      if (!callResult) throw lastErr ?? new Error('embed call failed');
      const { data, usage } = callResult;
      // 按 index 回填（DashScope 可能乱序）
      for (const item of data) {
        if (!Array.isArray(item.embedding)) {
          throw new AgentError({
            code: ErrorCodes.INDEX_PARSE_FAIL,
            message: 'embedding 响应字段 embedding 非数组',
          });
        }
        vectors[i + item.index] = item.embedding;
      }
      if (usage?.total_tokens) totalTokens += usage.total_tokens;
    }

    // 兜底检查：任何一项缺失都视为失败
    for (let j = 0; j < vectors.length; j++) {
      if (!vectors[j]) {
        throw new AgentError({
          code: ErrorCodes.INDEX_PARSE_FAIL,
          message: `embedding 响应缺失 index=${j}`,
        });
      }
    }

    // 维度守卫：OpenAI-compatible 端点可能返回与配置维度不同的向量；写入前叫停，
    // 避免把不兼容向量塞进 SQLite 后一直污染检索。
    for (let j = 0; j < vectors.length; j++) {
      const got = vectors[j]!.length;
      if (got !== this.dimension) {
        throw new AgentError({
          code: ErrorCodes.INDEX_PARSE_FAIL,
          message:
            `embedding 维度不匹配：服务返回 ${got} 维，当前配置 ${this.dimension} 维。`
            + `请把 devSeeker.codebaseIndex.embedDimension 设为 ${got} 后重试。`,
        });
      }
    }

    return { vectors, totalTokens };
  }

  private async callOnce(batch: string[]): Promise<{
    data: Array<{ embedding: number[]; index: number }>;
    usage?: { total_tokens?: number };
  }> {
    const url = `${this.baseUrl}/embeddings`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let resp: Response;
    try {
      resp = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          input: batch,
          encoding_format: 'float',
        }),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      const err = e as Error & { cause?: { code?: string; errno?: string; syscall?: string; message?: string }; code?: string };
      const msg = err.message || String(e);
      if (/abort/i.test(msg)) {
        throw new AgentError({
          code: ErrorCodes.INDEX_EMBED_TIMEOUT,
          message: `embedding 请求超时（${this.timeoutMs}ms）`,
        });
      }
      // 把 undici / Node 的 cause 链打开，便于定位 ECONNRESET / ENOTFOUND / EPROTO 等
      const causeBits: string[] = [];
      if (err.code) causeBits.push(`code=${err.code}`);
      if (err.cause?.code) causeBits.push(`cause.code=${err.cause.code}`);
      if (err.cause?.errno) causeBits.push(`errno=${err.cause.errno}`);
      if (err.cause?.syscall) causeBits.push(`syscall=${err.cause.syscall}`);
      if (err.cause?.message && err.cause.message !== msg) causeBits.push(`cause=${err.cause.message}`);
      const detail = causeBits.length ? ` [${causeBits.join(' ')}]` : '';
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: `embedding 网络错误: ${msg}${detail}`,
      });
    } finally {
      clearTimeout(timer);
    }

    if (resp.status === 429) {
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBED_RATE_LIMITED,
        message: `embedding 接口限流（HTTP 429）`,
      });
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new AgentError({
        code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
        message: `embedding 接口鉴权失败（HTTP ${resp.status}）`,
      });
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new AgentError({
        code:
          resp.status >= 500 ? ErrorCodes.PROVIDER_SERVER_5XX : ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: `embedding 接口错误 HTTP ${resp.status}: ${text.slice(0, 200)}`,
      });
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch (e) {
      throw new AgentError({
        code: ErrorCodes.INDEX_PARSE_FAIL,
        message: `embedding 响应非合法 JSON: ${(e as Error).message}`,
      });
    }

    const data = (body as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      throw new AgentError({
        code: ErrorCodes.INDEX_PARSE_FAIL,
        message: 'embedding 响应缺少 data 数组',
      });
    }
    return {
      data: data as Array<{ embedding: number[]; index: number }>,
      usage: (body as { usage?: { total_tokens?: number } }).usage,
    };
  }
}

/**
 * 向后兼容别名：DashScopeEmbedder 即 OpenAICompatibleEmbedder（同值导出）。
 * 存量 `new DashScopeEmbedder(...)` 调用与 instanceof 断言均不受影响。
 */
export const DashScopeEmbedder = OpenAICompatibleEmbedder;
/** 向后兼容类型别名（原 DashScopeEmbedderConfig 泛化而来）。 */
export type DashScopeEmbedderConfig = OpenAICompatibleEmbedderConfig;

// ─────────── QwenEmbedder（DashScope 原生协议，2026-11） ───────────

/**
 * Qwen MaaS 专用 Embedder（DashScope **原生** embedding 协议）。
 *
 * 为什么不复用 `OpenAICompatibleEmbedder`：官方示例里的
 * `https://cn-beijing.maas.qianwenaiapi.com/api/v1` 是 DashScope 原生路径，
 * `dashscope.TextEmbedding.call` 实际请求的是
 * `{base}/services/embeddings/text-embedding/text-embedding`，
 * 而不是 OpenAI 兼容的 `{base}/embeddings`。
 *
 * 请求：
 *   POST {baseUrl}/services/embeddings/text-embedding/text-embedding
 *   Body: { model, input: { texts: string[] }, parameters?: { dimension } }
 * 响应：
 *   { output: { embeddings: [{ text_index, embedding }] }, usage: { total_tokens }, code?, message? }
 *
 * 维度：模型默认维度见 `QWEN_DIM_BY_MODEL`；服务返回的维度与配置不一致时**明确报错**，
 * 因为在建索引前无法安全改维度（向量库按 dimension 建表）。
 */
export const QWEN_DEFAULT_BASE = 'https://cn-beijing.maas.qianwenaiapi.com/api/v1';
export const QWEN_DEFAULT_MODEL = 'qwen3.7-text-embedding-flash';
export const QWEN_DEFAULT_DIM = 1024;

/** Qwen 系 embedding 模型的默认维度（未显式配置 embedDimension 时使用） */
export const QWEN_DIM_BY_MODEL: Record<string, number> = {
  'qwen3.7-text-embedding-flash': 1024,
  'text-embedding-v4': 1024,
  'text-embedding-v3': 1024,
};

export interface QwenEmbedderConfig {
  apiKey: string;
  /** 端点根，默认 `QWEN_DEFAULT_BASE`（DashScope 原生 `/api/v1`） */
  baseUrl?: string;
  /** 模型名，默认 `qwen3.7-text-embedding-flash` */
  model?: string;
  /** 向量维度；缺省按模型查表，再缺省 1024 */
  dimension?: number;
  /** 维度是否来自用户显式配置（决定要不要向服务端传 `parameters.dimension`） */
  explicitDimension?: boolean;
  /** 单次请求最大条数；默认 10 */
  batchSize?: number;
  /** 超时毫秒；默认 60000 */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class QwenEmbedder implements Embedder {
  readonly dimension: number;
  readonly modelId: string;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly explicitDimension: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: QwenEmbedderConfig) {
    if (!cfg.apiKey) {
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: 'Qwen embedding 缺少 apiKey',
      });
    }
    this.apiKey = cfg.apiKey;
    this.baseUrl = (cfg.baseUrl ?? QWEN_DEFAULT_BASE).replace(/\/$/, '');
    this.modelId = cfg.model?.trim() || QWEN_DEFAULT_MODEL;
    this.dimension =
      cfg.dimension ?? QWEN_DIM_BY_MODEL[this.modelId.toLowerCase()] ?? QWEN_DEFAULT_DIM;
    this.explicitDimension = cfg.explicitDimension === true;
    this.batchSize = Math.max(1, cfg.batchSize ?? 10);
    this.timeoutMs = cfg.timeoutMs ?? 60_000;
    this.fetchImpl = cfg.fetchImpl ?? globalThis.fetch;
    if (!this.fetchImpl) {
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: '运行环境缺少 fetch 实现',
      });
    }
  }

  async embed(inputs: string[], _opts?: EmbedOptions): Promise<EmbedResult> {
    if (!inputs.length) return { vectors: [] };

    const vectors: number[][] = new Array(inputs.length);
    let totalTokens = 0;

    for (let i = 0; i < inputs.length; i += this.batchSize) {
      const batch = inputs.slice(i, i + this.batchSize);
      let attempt = 0;
      let lastErr: unknown;
      let parsed: { items: Array<{ index: number; embedding: number[] }>; totalTokens?: number } | null = null;
      while (attempt < 2) {
        try {
          parsed = await this.callOnce(batch);
          break;
        } catch (e) {
          lastErr = e;
          const code = (e as AgentError).code;
          const retryable =
            code === ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE || code === ErrorCodes.INDEX_EMBED_TIMEOUT;
          if (!retryable) throw e;
          attempt += 1;
          if (attempt >= 2) throw e;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      if (!parsed) throw lastErr ?? new Error('qwen embed call failed');
      for (const item of parsed.items) {
        if (!Array.isArray(item.embedding)) {
          throw new AgentError({
            code: ErrorCodes.INDEX_PARSE_FAIL,
            message: 'Qwen embedding 响应字段 embedding 非数组',
          });
        }
        vectors[i + item.index] = item.embedding;
      }
      if (parsed.totalTokens) totalTokens += parsed.totalTokens;
    }

    for (let j = 0; j < vectors.length; j++) {
      if (!vectors[j]) {
        throw new AgentError({
          code: ErrorCodes.INDEX_PARSE_FAIL,
          message: `Qwen embedding 响应缺失 text_index=${j}`,
        });
      }
    }

    // 维度守卫：默认维度是「按模型猜的」，猜错必须立刻叫停而不是写进向量库
    const got = vectors[0]!.length;
    if (got !== this.dimension) {
      throw new AgentError({
        code: ErrorCodes.INDEX_PARSE_FAIL,
        message:
          `Qwen embedding 维度不匹配：服务返回 ${got} 维，当前配置 ${this.dimension} 维。`
          + `请把 devSeeker.codebaseIndex.embedDimension 设为 ${got} 后重试（设置页「连接测试」可看到实际维度）。`,
      });
    }

    return { vectors, totalTokens };
  }

  private async callOnce(batch: string[]): Promise<{
    items: Array<{ index: number; embedding: number[] }>;
    totalTokens?: number;
  }> {
    const url = `${this.baseUrl}/services/embeddings/text-embedding/text-embedding`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let resp: Response;
    try {
      resp = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          input: { texts: batch },
          // 只在用户显式配置维度时才带：部分模型不接受该参数，乱传会 400
          ...(this.explicitDimension ? { parameters: { dimension: this.dimension } } : {}),
        }),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      const msg = (e as Error).message || String(e);
      if (/abort/i.test(msg)) {
        throw new AgentError({
          code: ErrorCodes.INDEX_EMBED_TIMEOUT,
          message: `Qwen embedding 请求超时（${this.timeoutMs}ms）`,
        });
      }
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: `Qwen embedding 网络错误: ${msg}`,
      });
    } finally {
      clearTimeout(timer);
    }

    if (resp.status === 429) {
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBED_RATE_LIMITED,
        message: 'Qwen embedding 接口限流（HTTP 429）',
      });
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new AgentError({
        code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
        message: `Qwen embedding 接口鉴权失败（HTTP ${resp.status}）`,
      });
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch (e) {
      throw new AgentError({
        code: ErrorCodes.INDEX_PARSE_FAIL,
        message: `Qwen embedding 响应非合法 JSON: ${(e as Error).message}`,
      });
    }

    // DashScope 原生协议：业务错误也可能以 HTTP 200 + code/message 返回
    const errCode = (body as { code?: unknown }).code;
    if (typeof errCode === 'string' && errCode) {
      const message = (body as { message?: unknown }).message;
      throw new AgentError({
        code:
          resp.status === 401 || resp.status === 403
            ? ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY
            : ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: `Qwen embedding 接口错误 ${errCode}: ${typeof message === 'string' ? message : ''}`.trim(),
      });
    }
    if (!resp.ok) {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      throw new AgentError({
        code: resp.status >= 500 ? ErrorCodes.PROVIDER_SERVER_5XX : ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: `Qwen embedding 接口错误 HTTP ${resp.status}: ${text.slice(0, 200)}`,
      });
    }

    // 兼容两种常见形状：原生 output.embeddings / 网关透传的 data[]
    const native = (body as { output?: { embeddings?: unknown } }).output?.embeddings;
    const list = Array.isArray(native)
      ? native
      : Array.isArray((body as { data?: unknown }).data)
        ? ((body as { data?: unknown[] }).data as unknown[])
        : null;
    if (!list) {
      throw new AgentError({
        code: ErrorCodes.INDEX_PARSE_FAIL,
        message: 'Qwen embedding 响应缺少 output.embeddings',
      });
    }

    const items = list.map((raw, idx) => {
      const item = raw as { text_index?: unknown; index?: unknown; embedding?: unknown };
      const index =
        typeof item.text_index === 'number'
          ? item.text_index
          : typeof item.index === 'number'
            ? item.index
            : idx;
      return { index, embedding: item.embedding as number[] };
    });
    const usage = (body as { usage?: { total_tokens?: number } }).usage;
    return { items, ...(usage?.total_tokens ? { totalTokens: usage.total_tokens } : {}) };
  }
}

// ─────────── OllamaEmbedder（M4-Ollama） ───────────

/**
 * M4-Ollama · Ollama 本地 Embedder
 *
 * 调用 Ollama 的 /api/embeddings 接口做本地嵌入。
 * 默认模型：nomic-embed-text（768 维）
 * 响应格式（Ollama API）：
 *   POST /api/embeddings
 *   { model, prompt: string }
 *   → { embedding: number[] }
 *
 * 注意：Ollama API 单次只处理一条 prompt，多文本需串行/并行调用。
 * 这里用 Promise.all 做并行批次处理，batchSize 控制并发数。
 */
export interface OllamaEmbedderConfig {
  /** Ollama 服务地址；默认 http://127.0.0.1:11434 */
  baseUrl?: string;
  /** 模型名；默认 nomic-embed-text */
  model?: string;
  /** 向量维度；默认 768（nomic-embed-text 的维度） */
  dimension?: number;
  /** 并发批次大小；默认 4 */
  batchSize?: number;
  /** 单次请求超时；默认 30000ms */
  timeoutMs?: number;
  /** 自定义 fetch（便于单测注入） */
  fetchImpl?: typeof fetch;
  /**
   * 单条输入最大字符数；超过则 head/tail 截断。
   * 背景：Ollama/nomic-embed-text 对超长输入直接返回 500
   * "the input length exceeds the context length"，重试同一输入永远不会成功。
   */
  maxInputChars?: number;
  /** 瞬时失败（超时/5xx）重试次数；默认 1。 */
  maxRetries?: number;
  /** 重试间隔基数（ms）；默认 250。 */
  retryDelayMs?: number;
  /** Phase 2 · 连续非超时失败达到阈值后熔断，默认 2；单次请求超时视为服务不可用立即熔断 */
  circuitBreakerThreshold?: number;
  /** Phase 2 · 熔断冷却时间（ms），默认 60000 */
  circuitBreakerCooldownMs?: number;
}

const DEFAULT_OLLAMA_BASE = 'http://127.0.0.1:11434';
const DEFAULT_OLLAMA_MODEL = 'nomic-embed-text';
const DEFAULT_OLLAMA_DIM = 768;
const DEFAULT_OLLAMA_BATCH = 4;
const DEFAULT_OLLAMA_TIMEOUT = 30_000;
const DEFAULT_OLLAMA_MAX_INPUT_CHARS = 8_000;
const DEFAULT_OLLAMA_MAX_RETRIES = 1;
const DEFAULT_OLLAMA_RETRY_DELAY = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function logCircuitOpen(failures: number, cooldownMs: number, err: unknown): void {
  log.warn(
    { failures, cooldownMs, err: err instanceof Error ? err.message : String(err) },
    'Ollama embedding circuit opened; fast-failing until cooldown',
  );
}

export class OllamaEmbedder implements Embedder {
  readonly dimension: number;
  readonly modelId: string;

  private readonly baseUrl: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly maxInputChars: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitBreakerCooldownMs: number;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(cfg: OllamaEmbedderConfig = {}) {
    this.baseUrl = (cfg.baseUrl ?? DEFAULT_OLLAMA_BASE).replace(/\/$/, '');
    this.modelId = cfg.model ?? DEFAULT_OLLAMA_MODEL;
    this.dimension = cfg.dimension ?? DEFAULT_OLLAMA_DIM;
    this.batchSize = cfg.batchSize ?? DEFAULT_OLLAMA_BATCH;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT;
    this.fetchImpl = cfg.fetchImpl ?? globalThis.fetch;
    this.maxInputChars = Math.max(256, cfg.maxInputChars ?? DEFAULT_OLLAMA_MAX_INPUT_CHARS);
    this.maxRetries = Math.max(0, cfg.maxRetries ?? DEFAULT_OLLAMA_MAX_RETRIES);
    this.retryDelayMs = Math.max(0, cfg.retryDelayMs ?? DEFAULT_OLLAMA_RETRY_DELAY);
    this.circuitBreakerThreshold = Math.max(1, cfg.circuitBreakerThreshold ?? 2);
    this.circuitBreakerCooldownMs = Math.max(0, cfg.circuitBreakerCooldownMs ?? 60_000);
  }

  /** 熔断是否打开（真实请求前快速失败，避免服务不可达时每次白等 timeoutMs） */
  isCircuitOpen(now = Date.now()): boolean {
    return this.circuitOpenUntil > now;
  }

  async embed(inputs: string[], _opts?: EmbedOptions): Promise<EmbedResult> {
    if (!inputs.length) return { vectors: [] };
    const now = Date.now();
    if (this.circuitOpenUntil > now) {
      const remaining = Math.ceil((this.circuitOpenUntil - now) / 1000);
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: `Ollama embedding 熔断中（连续失败 ${this.consecutiveFailures} 次，约 ${remaining}s 后重试）`,
      });
    }
    if (this.circuitOpenUntil > 0 && this.circuitOpenUntil <= now) {
      // 冷却结束：进入半开探测，本次结果决定是否恢复
      this.circuitOpenUntil = 0;
    }

    try {
      const result = await this.embedInternal(inputs);
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;
      return result;
    } catch (e) {
      this.consecutiveFailures += 1;
      // v3.9.4 · 一次完整超时说明本地服务未就绪/挂起：立即熔断，避免后续 watcher 文件继续各等一个 timeout
      const isTimeout = e instanceof AgentError && e.code === ErrorCodes.INDEX_EMBED_TIMEOUT;
      if (isTimeout || this.consecutiveFailures >= this.circuitBreakerThreshold) {
        this.circuitOpenUntil = Date.now() + this.circuitBreakerCooldownMs;
        logCircuitOpen(this.consecutiveFailures, this.circuitBreakerCooldownMs, e);
      }
      throw e;
    }
  }

  private async embedInternal(inputs: string[]): Promise<EmbedResult> {
    const vectors: number[][] = [];
    let totalTokens = 0;

    // 按 batchSize 分批并行调用
    for (let i = 0; i < inputs.length; i += this.batchSize) {
      const batch = inputs.slice(i, i + this.batchSize);
      const results = await Promise.all(
        batch.map((text) => this.callWithRetry(text)),
      );
      for (const r of results) {
        vectors.push(r.embedding);
        totalTokens += r.tokens;
      }
    }

    return { vectors, totalTokens };
  }

  /** 超长输入 head/tail 截断，避免 Ollama 500 "input length exceeds context"。 */
  private clampInput(prompt: string, limit = this.maxInputChars): string {
    if (prompt.length <= limit) return prompt;
    const marker = `\n...[输入过长已截断：原始 ${prompt.length} 字符]...\n`;
    const keep = Math.max(1, limit - marker.length);
    const head = Math.max(1, Math.floor(keep * 0.8));
    const tail = Math.max(0, keep - head);
    return `${prompt.slice(0, head)}${marker}${tail > 0 ? prompt.slice(-tail) : ''}`;
  }

  /**
   * 单条 embedding 调用，带瞬时失败重试。
   * - 输入长度 500：把输入再砍半后重试；
   * - 超时/5xx：退避后重试；
   * - 解析类错误：直接抛出。
   */
  private async callWithRetry(prompt: string): Promise<{ embedding: number[]; tokens: number }> {
    let input = this.clampInput(prompt);
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await this.callOnce(input);
      } catch (e) {
        lastError = e;
        if (attempt >= this.maxRetries) break;
        const message = e instanceof Error ? e.message : String(e);
        const code = e instanceof AgentError ? e.code : undefined;
        const inputTooLong = /input length exceeds|context length/i.test(message);
        const httpStatus = /HTTP\s+(\d{3})/i.exec(message)?.[1];
        const retryableHttp = httpStatus
          ? Number(httpStatus) >= 500 || Number(httpStatus) === 429
          : false;
        const networkish = /fetch failed|ECONN|ETIMEDOUT|socket|network|ENOTFOUND/i.test(message);
        // v3.9.4 · 超时不再重试：一次 timeout 已经等满 timeoutMs，重试会把单文件阻塞翻倍
        const transient = inputTooLong
          || (code === ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE && (retryableHttp || networkish));
        if (!transient) break;
        // 输入过长时下一轮用更短的输入；其它瞬时错误保持原输入。
        if (inputTooLong) input = this.clampInput(prompt, Math.max(256, Math.floor(input.length / 2)));
        await sleep(this.retryDelayMs * (attempt + 1));
      }
    }
    throw lastError;
  }

  private async callOnce(prompt: string): Promise<{ embedding: number[]; tokens: number }> {
    const url = `${this.baseUrl}/api/embeddings`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const resp = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.modelId, prompt }),
        signal: controller.signal,
      });

      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new AgentError({
          code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
          message: `Ollama embedding HTTP ${resp.status}: ${text.slice(0, 200)}`,
        });
      }

      const body = (await resp.json()) as {
        embedding?: number[];
        prompt_eval_count?: number;
      };
      if (!Array.isArray(body.embedding)) {
        throw new AgentError({
          code: ErrorCodes.INDEX_PARSE_FAIL,
          message: 'Ollama embedding 响应缺少 embedding 数组',
        });
      }
      return { embedding: body.embedding, tokens: body.prompt_eval_count ?? 0 };
    } catch (e) {
      clearTimeout(timer);
      const err = e as Error;
      if (/abort/i.test(err.message)) {
        throw new AgentError({
          code: ErrorCodes.INDEX_EMBED_TIMEOUT,
          message: `Ollama embedding 请求超时（${this.timeoutMs}ms）`,
        });
      }
      if (e instanceof AgentError) throw e;
      throw new AgentError({
        code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
        message: `Ollama embedding 失败: ${err.message}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 探测 Ollama 是否在线 */
  async probe(): Promise<boolean> {
    try {
      const resp = await this.fetchImpl(`${this.baseUrl}/api/tags`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) return false;
      const body = (await resp.json()) as { models?: Array<{ name: string }> };
      return Array.isArray(body.models);
    } catch {
      return false;
    }
  }
}
