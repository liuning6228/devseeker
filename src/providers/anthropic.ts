/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Anthropic Provider（Claude 3.5 Sonnet / Haiku）
 *
 * 来源：DESIGN §M1.3
 *
 * 使用 Anthropic 原生 `/v1/messages` 协议（非 OpenAI 兼容），主要差异：
 * 1. 鉴权：`x-api-key` + `anthropic-version` 头（不是 Bearer）
 * 2. system 是独立字段，不在 messages[] 里
 * 3. tools schema 扁平化：`{name, description, input_schema}`（无 `type:function` 外包）
 * 4. assistant 消息的工具调用是 `content: [{type:"tool_use", id, name, input}]`
 * 5. tool 结果回传走 `role:"user"` + `content:[{type:"tool_result", tool_use_id, content}]`
 * 6. SSE 事件是粒度化的 `content_block_start/delta/stop` + `message_delta` + `message_stop`
 *
 * 默认：
 * - baseUrl: https://api.anthropic.com/v1
 * - model:   claude-3-5-sonnet-20241022
 *
 * 定价（2025Q4，USD / 百万 tokens）：
 * - Sonnet 3.5  输入 3 / 输出 15 / cache-read 0.3 / cache-write 3.75
 */

import { BaseProvider } from './base.js';
import type {
  Capability,
  CreateMessageOptions,
  DoneReason,
  Message,
  Pricing,
  ProbeResult,
  ProviderId,
  StreamEvent,
  ToolCall,
  ToolSchema,
  ContentPart,
} from './types.js';
import { AgentError, ErrorCodes, toAgentError } from '../core/errors/index.js';
import { computeBackoff, shouldRetry, sleepWithAbort, parseRetryAfter } from '../core/retry/backoff.js';
import { getLogger } from '../infra/logger.js';

const log = getLogger('provider.anthropic');

const DEFAULT_BASE_URL = 'https://api.anthropic.com/v1';
const DEFAULT_MODEL = 'claude-3-5-sonnet-20241022';
const DEFAULT_TIMEOUT_MS = 120_000;
const ANTHROPIC_VERSION = '2023-06-01';

export interface AnthropicConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  /** Anthropic 默认 max_tokens 必填，未显式传时用此值 */
  defaultMaxTokens?: number;
  /**
   * M7-0 · 是否给 system / tools 前缀打 `cache_control: {type:'ephemeral'}` 断点。
   * 默认开。兼容端（自建网关、Anthropic 协议仿制品）若拒绝该形状会被熔断自动关闭，
   * 见 `isCacheControlRejection()`。
   */
  promptCaching?: boolean;
}

export class AnthropicProvider extends BaseProvider {
  readonly capabilities: readonly Capability[] = ['text', 'tool-use', 'vision', 'prompt-cache'];
  readonly contextWindow = 200_000;
  readonly pricing: Pricing = {
    inputPerMillion: 3,
    outputPerMillion: 15,
    cachedInputPerMillion: 0.3,
    currency: 'USD',
  };

  private apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly defaultMaxTokens: number;
  /** 配置期望值（熔断可复位回它，见 resetPromptCachingSupport） */
  private readonly promptCachingConfigured: boolean;
  /** 生效值：false 时请求体完全不带 cache_control */
  private promptCaching: boolean;

  protected _defaultId(): ProviderId { return 'anthropic-claude'; }

  get modelId(): string {
    return this.model;
  }

  /** P1-1: 动态替换 API Key（同级多 Key 轮换） */
  override updateApiKey(apiKey: string): void {
    this.apiKey = apiKey;
  }

  constructor(cfg: AnthropicConfig) {
    super();
    if (!cfg.apiKey) {
      throw new AgentError({
        code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
        message: 'Anthropic apiKey is empty',
      });
    }
    this.apiKey = cfg.apiKey;
    this.baseUrl = (cfg.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.model = cfg.model?.trim() || DEFAULT_MODEL;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxTokens = cfg.defaultMaxTokens ?? 8192;
    this.promptCachingConfigured = cfg.promptCaching ?? true;
    this.promptCaching = this.promptCachingConfigured;
  }

  // ─────────── probe ───────────

  async probe(): Promise<ProbeResult> {
    // Anthropic 无独立 /models 端点，用一个极小 messages 请求做连通性探测
    const started = Date.now();
    try {
      const res = await this.fetchWithTimeout(
        `${this.baseUrl}/messages`,
        {
          method: 'POST',
          headers: this.authHeaders({ json: true }),
          body: JSON.stringify({
            model: this.model,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'ping' }],
          }),
        },
        10_000,
      );
      if (!res.ok) {
        const err = await this.responseToAgentError(res);
        return { ok: false, latencyMs: Date.now() - started, error: this.toProviderError(err) };
      }
      return { ok: true, latencyMs: Date.now() - started, model: this.model };
    } catch (e) {
      const err = toAgentError(e, ErrorCodes.PROVIDER_NET_UNREACHABLE);
      return { ok: false, latencyMs: Date.now() - started, error: this.toProviderError(err) };
    }
  }

  // ─────────── createMessage ───────────

  async *createMessage(options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const model = options.modelOverride ?? this.model;
    let body = this.buildRequestBody(options, model);

    let attempt = 0;
    let lastError: AgentError | null = null;

    while (true) {
      if (options.signal?.aborted) {
        yield {
          type: 'error',
          error: this.toProviderError(
            new AgentError({ code: ErrorCodes.TASK_LOOP_ABORTED, message: 'Aborted before request' }),
          ),
        };
        yield { type: 'done', reason: 'aborted' };
        return;
      }
      try {
        yield* this.streamOnce(body, this.timeoutMs, options.signal);
        return;
      } catch (e) {
        const err = toAgentError(e, ErrorCodes.PROVIDER_STREAM_BROKEN);
        lastError = err;
        // M7-0 · 缓存断点被端点拒绝 → 去断点重建请求体，就地重试一次（不计入退避重试预算）。
        // 400 一定发生在收到任何事件之前，重发不会让 UI 看到半截回答。
        if (this.tryDegradePromptCaching(err)) {
          body = this.buildRequestBody(options, model);
          continue;
        }
        if (!err.retryable || !shouldRetry(err.code, attempt)) break;
        const retryAfterMs =
          typeof err.context?.retryAfterMs === 'number'
            ? (err.context.retryAfterMs as number)
            : undefined;
        const wait = computeBackoff(err.code, attempt, retryAfterMs);
        log.warn(
          { code: err.code, attempt: attempt + 1, waitMs: wait },
          'Anthropic request failed, retrying',
        );
        try {
          await sleepWithAbort(wait, options.signal);
        } catch {
          yield {
            type: 'error',
            error: this.toProviderError(
              new AgentError({ code: ErrorCodes.TASK_LOOP_ABORTED, message: 'Aborted during backoff' }),
            ),
          };
          yield { type: 'done', reason: 'aborted' };
          return;
        }
        attempt++;
      }
    }

    const finalError =
      lastError ??
      new AgentError({ code: ErrorCodes.PROVIDER_STREAM_BROKEN, message: 'Unknown stream error' });
    yield { type: 'error', error: this.toProviderError(finalError) };
    yield { type: 'done', reason: 'error' };
  }

  private async *streamOnce(
    body: Record<string, unknown>,
    timeoutMs: number,
    externalSignal: AbortSignal | undefined,
  ): AsyncGenerator<StreamEvent> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    const onExternalAbort = () => controller.abort(new Error('external_abort'));
    externalSignal?.addEventListener('abort', onExternalAbort);

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/messages`, {
        method: 'POST',
        headers: this.authHeaders({ json: true, stream: true }),
        body: JSON.stringify({ ...body, stream: true }),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (externalSignal?.aborted) {
        throw new AgentError({ code: ErrorCodes.TASK_LOOP_ABORTED, message: 'Aborted' });
      }
      if ((e as Error).message === 'timeout') {
        throw new AgentError({
          code: ErrorCodes.PROVIDER_NET_TIMEOUT,
          message: `Anthropic request exceeded ${timeoutMs}ms`,
          cause: e,
        });
      }
      throw toAgentError(e, ErrorCodes.PROVIDER_NET_UNREACHABLE);
    }

    if (!res.ok) {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      throw await this.responseToAgentError(res);
    }
    if (!res.body) {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      throw new AgentError({
        code: ErrorCodes.PROVIDER_STREAM_BROKEN,
        message: 'Anthropic response has no body',
      });
    }

    const parser = new AnthropicStreamParser();
    try {
      for await (const evt of parseAnthropicSSE(res.body as ReadableStream<Uint8Array>)) {
        for (const out of parser.consume(evt)) yield out;
      }
      yield { type: 'done', reason: parser.getDoneReason() };
    } catch (e) {
      if (externalSignal?.aborted) {
        yield {
          type: 'error',
          error: this.toProviderError(
            new AgentError({ code: ErrorCodes.TASK_LOOP_ABORTED, message: 'Aborted mid-stream' }),
          ),
        };
        yield { type: 'done', reason: 'aborted' };
        return;
      }
      throw toAgentError(e, ErrorCodes.PROVIDER_STREAM_BROKEN);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  // ─────────── 请求构造 ───────────

  private authHeaders(opts: { json?: boolean; stream?: boolean } = {}): Record<string, string> {
    const h: Record<string, string> = {
      'x-api-key': this.apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
    };
    if (opts.json) h['Content-Type'] = 'application/json';
    if (opts.stream) h['Accept'] = 'text/event-stream';
    return h;
  }

  private buildRequestBody(options: CreateMessageOptions, model: string): Record<string, unknown> {
    const { system, messages } = splitSystemAndMessages(options.messages);

    const body: Record<string, unknown> = {
      model,
      max_tokens: options.maxTokens ?? this.defaultMaxTokens,
      messages: messages.map(toAnthropicMessage),
    };
    // M7-0 · system 用块数组并在末块打缓存断点；关闭时退回纯字符串形状。
    // 前提由 loop 侧的缓存纪律保证：system 在任务内逐字节冻结，动态内容只写工具结果尾部，
    // 所以这段前缀在多轮之间可被服务端复用。
    if (system) body.system = this.buildSystemField(system);
    if (options.temperature != null) body.temperature = options.temperature;
    if (options.topP != null) body.top_p = options.topP;
    if (options.tools && options.tools.length > 0) {
      const tools = options.tools.map(toAnthropicTool);
      // 断点打在 tools 末元素：tools + system 一起构成可缓存前缀（Anthropic 官方推荐位）
      if (this.promptCaching) {
        const last = tools.length - 1;
        tools[last] = { ...tools[last], cache_control: { type: 'ephemeral' } };
      }
      body.tools = tools;
      if (options.toolChoice) body.tool_choice = toAnthropicToolChoice(options.toolChoice);
    }
    return body;
  }

  /** system 字段形状：开缓存 → 块数组 + 末块断点；关/熔断后 → 纯字符串（历史行为） */
  private buildSystemField(system: string): unknown {
    if (!this.promptCaching) return system;
    return [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
  }

  /**
   * M7-0 · 判定 400 是否由缓存断点形状引起，并在命中时熔断。
   *
   * 与 M5-B2 的思考字段熔断同型：**只有错误信息同时提到"缓存"与"不支持/非法"才关**，
   * 上下文超长、max_tokens 过大这类真因必须放行，否则缓存会被静默永久关闭。
   *
   * @returns true = 已熔断，调用方需重建请求体重试一次
   */
  private tryDegradePromptCaching(err: AgentError): boolean {
    if (!this.promptCaching) return false;
    if (err.code !== ErrorCodes.PROVIDER_BAD_REQUEST) return false;
    if (!isCacheControlRejection(err.message)) {
      log.info(
        { providerId: this.id, err: err.message.slice(0, 300) },
        '400 is not a cache_control rejection — keeping prompt caching enabled',
      );
      return false;
    }
    this.promptCaching = false;
    log.warn(
      { providerId: this.id, err: err.message.slice(0, 300) },
      'cache_control rejected by endpoint (400) — disabling prompt caching for this provider instance',
    );
    return true;
  }

  /**
   * M7-0 · 复位缓存断点熔断（回到配置期望值）。
   * 熔断是进程内粘性状态，换模型/换端点/改设置后必须能复活。
   */
  resetPromptCachingSupport(): void {
    this.promptCaching = this.promptCachingConfigured;
  }

  /** 当前是否会给请求体打缓存断点（观测与白盒用例用） */
  isPromptCachingEnabled(): boolean {
    return this.promptCaching;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async responseToAgentError(res: Response): Promise<AgentError> {
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* ignore */
    }
    const snippet = text.slice(0, 500);

    // P2-1: 尝试解析 Anthropic JSON error body 以获取 error.type
    let errorType = '';
    try {
      const body = JSON.parse(text);
      errorType = body?.error?.type ?? '';
    } catch {
      /* not JSON */
    }

    if (res.status === 401 || res.status === 403) {
      // Anthropic 401: invalid_api_key / 403: forbidden
      return new AgentError({
        code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
        message: `Anthropic auth failed (${res.status}, type=${errorType || 'unknown'}): ${snippet}`,
      });
    }
    if (res.status === 402) {
      return new AgentError({
        code: ErrorCodes.PROVIDER_BILLING_INSUFFICIENT,
        message: `Anthropic insufficient quota: ${snippet}`,
      });
    }
    if (res.status === 404) {
      return new AgentError({
        code: ErrorCodes.PROVIDER_MODEL_NOT_FOUND,
        message: `Anthropic model not found: ${snippet}`,
      });
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get('retry-after');
      const retryAfterMs = parseRetryAfter(retryAfter);
      return new AgentError({
        code: ErrorCodes.PROVIDER_RATE_LIMITED,
        message: `Anthropic rate limited (retry-after=${retryAfter ?? 'n/a'}, type=${errorType || 'unknown'}): ${snippet}`,
        context: retryAfterMs !== undefined ? { retryAfter, retryAfterMs } : { retryAfter },
      });
    }
    // P2-1: Anthropic 特有 529 overloaded（api_overloaded_error）
    if (res.status === 529 || errorType === 'api_overloaded_error') {
      return new AgentError({
        code: ErrorCodes.PROVIDER_SERVER_OVERLOADED,
        message: `Anthropic server overloaded (529, type=${errorType || 'unknown'}): ${snippet}`,
      });
    }
    if (res.status >= 500) {
      return new AgentError({
        code: ErrorCodes.PROVIDER_SERVER_5XX,
        message: `Anthropic server error ${res.status} (type=${errorType || 'unknown'}): ${snippet}`,
      });
    }
    if (res.status === 400) {
      // P2-1: 根据 Anthropic error.type 精准分类
      if (errorType === 'invalid_request_error' && /context.*length|too.*long|max.*tokens/i.test(text)) {
        return new AgentError({
          code: ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW,
          message: `Anthropic context overflow (type=${errorType}): ${snippet}`,
        });
      }
      if (errorType === 'invalid_request_error') {
        // 其他 400 invalid_request_error → format error（消息格式错误）
        return new AgentError({
          code: ErrorCodes.PROVIDER_BAD_REQUEST,
          message: `Anthropic bad request (type=${errorType}): ${snippet}`,
        });
      }
      if (/context.*length|too.*long|max.*tokens/i.test(text)) {
        return new AgentError({
          code: ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW,
          message: `Anthropic context overflow: ${snippet}`,
        });
      }
      if (/content.*policy|blocked|safety/i.test(text)) {
        return new AgentError({
          code: ErrorCodes.PROVIDER_RESP_CONTENT_FILTERED,
          message: `Anthropic content filtered: ${snippet}`,
        });
      }
    }
    return new AgentError({
      code: ErrorCodes.PROVIDER_STREAM_BROKEN,
      message: `Anthropic HTTP ${res.status} (type=${errorType || 'unknown'}): ${snippet}`,
    });
  }
}

// ─────────── 消息/工具映射 ───────────

/**
 * Anthropic 要求 system 是独立字段，不在 messages 里。
 * 取首个 role:system 消息（可能多段拼接），其余剔除。
 */
export function splitSystemAndMessages(messages: Message[]): {
  system: string | undefined;
  messages: Message[];
} {
  const systems: string[] = [];
  const rest: Message[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      if (typeof m.content === 'string') systems.push(m.content);
      else if (Array.isArray(m.content)) {
        for (const p of m.content) if (p.type === 'text') systems.push(p.text);
      }
    } else {
      rest.push(m);
    }
  }
  return { system: systems.length ? systems.join('\n\n') : undefined, messages: rest };
}

/**
 * Message → Anthropic messages[] item
 *
 * 特殊处理：
 * - assistant 带 toolCalls → content: [{type:"text",text}, {type:"tool_use", ...}]
 * - tool role → role:"user", content:[{type:"tool_result", tool_use_id, content}]
 */
export function toAnthropicMessage(m: Message): Record<string, unknown> {
  if (m.role === 'tool') {
    return {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: m.toolCallId ?? '',
          content: typeof m.content === 'string' ? m.content : stringifyContent(m.content),
        },
      ],
    };
  }

  if (m.role === 'assistant') {
    const blocks: Array<Record<string, unknown>> = [];
    const textContent = typeof m.content === 'string' ? m.content : stringifyContent(m.content);
    if (textContent) blocks.push({ type: 'text', text: textContent });
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        let input: unknown = {};
        try {
          input = tc.argsRaw ? JSON.parse(tc.argsRaw) : {};
        } catch {
          input = {}; // argsRaw 非法 JSON 时用空对象兜底
        }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
    }
    return { role: 'assistant', content: blocks.length ? blocks : '' };
  }

  // user role
  if (typeof m.content === 'string') {
    return { role: 'user', content: m.content };
  }
  if (Array.isArray(m.content)) {
    return {
      role: 'user',
      content: m.content.map((p: ContentPart) => {
        if (p.type === 'text') return { type: 'text', text: p.text };
        // image_url → image（base64 或 url）
        const url = p.image_url.url;
        if (url.startsWith('data:')) {
          // data:image/png;base64,xxx
          const match = url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) {
            return {
              type: 'image',
              source: { type: 'base64', media_type: match[1], data: match[2] },
            };
          }
        }
        return { type: 'image', source: { type: 'url', url } };
      }),
    };
  }
  return { role: 'user', content: '' };
}

function stringifyContent(content: Message['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (p.type === 'text' ? p.text : `[image]`))
    .join('');
}

export function toAnthropicTool(t: ToolSchema): Record<string, unknown> {
  return {
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  };
}

export function toAnthropicToolChoice(choice: CreateMessageOptions['toolChoice']): unknown {
  if (choice === 'auto') return { type: 'auto' };
  if (choice === 'required') return { type: 'any' };
  if (choice === 'none') return undefined; // Anthropic 无 none，由调用方在 tools 不传即可
  if (choice && typeof choice === 'object' && choice.type === 'function') {
    return { type: 'tool', name: choice.function.name };
  }
  return { type: 'auto' };
}

// ─────────── Anthropic SSE Parser ───────────

/**
 * Anthropic 粒度化 SSE 事件（仅我们关心的字段）。
 */
interface AnthropicSSEEvent {
  event: string;
  data: AnthropicEventData;
}

type AnthropicEventData =
  | { type: 'message_start'; message?: { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } } }
  | { type: 'content_block_start'; index: number; content_block: { type: 'text' | 'tool_use'; id?: string; name?: string; text?: string } }
  | { type: 'content_block_delta'; index: number; delta: { type: 'text_delta' | 'input_json_delta'; text?: string; partial_json?: string } }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_delta'; delta: { stop_reason?: string }; usage?: { output_tokens?: number; input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } }
  | { type: 'message_stop' }
  | { type: 'ping' }
  | { type: 'error'; error: { type: string; message: string } };

export class AnthropicStreamParser {
  // index → 是否是 tool_use block（用于 content_block_delta 分发）
  private blockKind = new Map<number, 'text' | 'tool_use'>();
  private blockToolId = new Map<number, string>();
  private blockToolName = new Map<number, string>();
  private finishReason: DoneReason | null = null;
  private inputTokens = 0;
  private cachedTokens: number | undefined;
  /**
   * M7-0 · 写入缓存的 token 数（Anthropic 按输入价 1.25× 计费，已并入总输入上报）。
   * public 供白盒用例与观测读取：缓存收益必须能同时看到"读命中"和"写付出"两侧。
   */
  cacheCreationTokens = 0;
  private outputTokens = 0;
  private usageSent = false;

  /**
   * M7-0 · usage 归一化。
   *
   * Anthropic 的 `input_tokens` **只含未命中缓存的部分**，而成本追踪器
   * （`core/cost/tracker.ts`：`uncached = promptTokens - cachedTokens`）与
   * `cacheHitRate = cachedTokens / promptTokens` 都按 OpenAI 口径假设 promptTokens
   * 已包含缓存命中。直接沿用 `input_tokens` 会让两者同时失真
   * （命中高、成本被 clamp 成 0）。因此把三段加回成"总输入"再上报。
   */
  private applyUsage(u:
    | {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      }
    | undefined,
  ): void {
    if (!u) return;
    if (u.output_tokens != null) this.outputTokens = u.output_tokens;
    const read = u.cache_read_input_tokens;
    const creation = u.cache_creation_input_tokens;
    if (read != null) this.cachedTokens = read;
    if (creation != null) this.cacheCreationTokens = creation;
    if (u.input_tokens != null) {
      this.inputTokens = u.input_tokens + (read ?? 0) + (creation ?? 0);
    }
  }

  *consume(evt: AnthropicSSEEvent): Generator<StreamEvent> {
    const data = evt.data;
    switch (data.type) {
      case 'message_start': {
        this.applyUsage(data.message?.usage);
        break;
      }
      case 'content_block_start': {
        const { index, content_block } = data;
        if (content_block.type === 'text') {
          this.blockKind.set(index, 'text');
        } else if (content_block.type === 'tool_use') {
          this.blockKind.set(index, 'tool_use');
          const id = content_block.id ?? `toolu_${index}`;
          const name = content_block.name ?? '';
          this.blockToolId.set(index, id);
          this.blockToolName.set(index, name);
          yield { type: 'tool_start', id, name };
        }
        break;
      }
      case 'content_block_delta': {
        const kind = this.blockKind.get(data.index);
        if (kind === 'text' && data.delta.type === 'text_delta' && data.delta.text) {
          yield { type: 'text_delta', text: data.delta.text };
        } else if (kind === 'tool_use' && data.delta.type === 'input_json_delta' && data.delta.partial_json) {
          const id = this.blockToolId.get(data.index);
          if (id) {
            yield { type: 'tool_args_delta', id, partial: data.delta.partial_json };
          }
        }
        break;
      }
      case 'content_block_stop': {
        const kind = this.blockKind.get(data.index);
        if (kind === 'tool_use') {
          const id = this.blockToolId.get(data.index);
          if (id) yield { type: 'tool_end', id };
        }
        break;
      }
      case 'message_delta': {
        if (data.delta?.stop_reason) {
          this.finishReason = mapAnthropicStopReason(data.delta.stop_reason);
        }
        // Anthropic 常把最终 usage 放在 message_delta 里（message_start 只有小值），
        // 因此两处都要吃，后到的覆盖先到的。
        this.applyUsage(data.usage);
        break;
      }
      case 'message_stop': {
        if (!this.usageSent) {
          this.usageSent = true;
          yield {
            type: 'usage',
            promptTokens: this.inputTokens,
            completionTokens: this.outputTokens,
            ...(this.cachedTokens !== undefined ? { cachedTokens: this.cachedTokens } : {}),
          };
        }
        break;
      }
      case 'error': {
        throw new AgentError({
          code: ErrorCodes.PROVIDER_STREAM_BROKEN,
          message: `Anthropic stream error: ${data.error.type} - ${data.error.message}`,
        });
      }
      case 'ping':
      default:
        break;
    }
  }

  getDoneReason(): DoneReason {
    return this.finishReason ?? 'stop';
  }
}

function mapAnthropicStopReason(reason: string): DoneReason {
  switch (reason) {
    case 'end_turn':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_use';
    case 'stop_sequence':
      return 'stop';
    default:
      return 'stop';
  }
}

/**
 * 解析 Anthropic SSE：每帧由 `event: X\ndata: {json}\n\n` 组成
 */
export async function* parseAnthropicSSE(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncGenerator<AnthropicSSEEvent> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const iter: AsyncIterable<Uint8Array> =
    typeof (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function'
      ? (stream as AsyncIterable<Uint8Array>)
      : readableStreamToAsyncIterable(stream as ReadableStream<Uint8Array>);

  for await (const chunk of iter) {
    buffer += decoder.decode(chunk, { stream: true });

    let frameEnd: number;
    while ((frameEnd = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, frameEnd);
      buffer = buffer.slice(frameEnd + 2);

      let eventName = '';
      let dataLine = '';
      for (const line of frame.split('\n')) {
        const trimmed = line.replace(/\r$/, '');
        if (!trimmed || trimmed.startsWith(':')) continue;
        if (trimmed.startsWith('event:')) eventName = trimmed.slice(6).trim();
        else if (trimmed.startsWith('data:')) {
          const v = trimmed.slice(5).trim();
          dataLine = dataLine ? dataLine + '\n' + v : v;
        }
      }
      if (!dataLine) continue;
      try {
        const data = JSON.parse(dataLine) as AnthropicEventData;
        yield { event: eventName || data.type || '', data };
      } catch {
        // 损坏帧忽略
      }
    }
  }
}

async function* readableStreamToAsyncIterable<T>(stream: ReadableStream<T>): AsyncGenerator<T> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      if (value !== undefined) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

// ─────────── M7-0 · 缓存断点熔断判定 ───────────

/** 提到缓存断点/提示词缓存本身 */
const CACHE_CONTROL_HINT = /cache[_\s-]?control|prompt[_\s-]?cach|ephemeral/i;
/** 提到"这个字段/形状我不认" */
const CACHE_UNSUPPORTED_HINT =
  /not\s?supported|unsupported|invalid|unrecognized|unknown (?:field|property|parameter|key)|unexpected|extra (?:fields?|properties?)|unable to parse|illegal|cannot be used/i;
/** 上下文长度类真因（不能被误判成"缓存不被支持"） */
const CACHE_CONTEXT_LENGTH_HINT = /context (?:length|window)|too (?:long|many tokens)|maximum context|prompt is too long/i;

/**
 * M7-0 · 判断 400 错误信息是否表示「端点不认 cache_control / system 块数组形状」。
 *
 * 与 `isThinkingRejection()` 同型的保守判定：**必须同时**提到缓存形状与被拒语义才熔断；
 * 上下文超长、max_tokens 过大等真因一律返回 false —— 否则前缀缓存会被永久关掉，
 * 而那是 M7-0 唯一真正的成本回收来源。
 *
 * 纯函数，供白盒用例直接锁定。
 */
export function isCacheControlRejection(message: string): boolean {
  if (!message) return false;
  if (CACHE_CONTEXT_LENGTH_HINT.test(message) && !CACHE_UNSUPPORTED_HINT.test(message)) return false;
  return CACHE_CONTROL_HINT.test(message) && CACHE_UNSUPPORTED_HINT.test(message);
}
