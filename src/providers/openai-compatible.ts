/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * OpenAICompatibleProvider —— 通用 OpenAI 兼容基类
 *
 * 适用：DeepSeek / OpenAI / Qwen（DashScope 兼容模式）等所有走
 * `POST /v1/chat/completions` + SSE 协议的 Provider。
 *
 * 来源：DESIGN §M1.2 / §M1.6
 *
 * 契约：
 * - 子类只需提供：id / capabilities / contextWindow / pricing / baseUrl / defaultModel
 * - 可选覆盖：reasoningModel / forbiddenKeys / buildAuthHeaders / modelForRequest
 * - 本基类负责：请求循环 / 重试 / 超时 / K2 null content / K3 参数过滤 / HTTP 错误归一化 / SSE 解析
 *
 * 三坑兜底（DeepSeek 现成经验）：
 * - K1 reasoning_content 双路径 —— 由 stream-parser 天然支持
 * - K2 content:null 自动改 "" —— sanitizeMessages
 * - K3 参数白名单过滤 —— FORBIDDEN_PARAM_KEYS 子类可覆盖
 */

import { BaseProvider } from './base.js';
import type {
  Capability,
  CreateMessageOptions,
  Message,
  Pricing,
  ProbeResult,
  StreamEvent,
  ToolCall,
} from './types.js';
import { StreamParser, parseSSEStream, extractCachedTokens, type SSEChunkUsage } from './stream-parser.js';
import { AgentError, ErrorCodes, toAgentError, isSocketError } from '../core/errors/index.js';
import { computeBackoff, shouldRetry, sleepWithAbort, parseRetryAfter } from '../core/retry/backoff.js';
import { ReasoningCache } from '../core/cache/reasoning-cache.js';
import { getLogger } from '../infra/logger.js';
import {
  compactMessagesToByteBudget,
  isPayloadParseError,
  normalizeRequestLimits,
  repairToolPairing,
  serializedBytes,
  shrinkRequestLimits,
} from './request-budget.js';

const log = getLogger('provider.oai-compat');

const DEFAULT_TIMEOUT_MS = 300_000;   // 5 分钟（写长文档场景需要更长时间）
const DEFAULT_REASONING_TIMEOUT_MS = 600_000;

/**
 * 供应商粒度的 K3 默认黑名单（可覆盖）：这些参数 OpenAI 不接受或某些厂商 400。
 *
 * M1-B 调整：`reasoning_effort` 已移出默认黑名单——它现在是**显式传入即放行**的
 * 受控参数（由 `thinkingMode` / `reasoningEffort` 配置决定是否写入 body），
 * 若仍列在黑名单里，思考档位对 qwen 类 OpenAI 兼容 Provider 永远无效。
 * 真正需要拦的只剩 `seed_mode`（非标参数，任何厂商都可能 400）。
 */
const DEFAULT_FORBIDDEN_KEYS = new Set(['seed_mode']);

/** M1-B · 思考模式 */
export type ThinkingMode = 'auto' | 'on' | 'off';
/** M1-B · 推理强度 */
export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface OpenAICompatibleConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  reasoningModel?: string;
  timeoutMs?: number;
  reasoningTimeoutMs?: number;
  /** W15.2 · reasoning 缓存 TTL（毫秒）。默认 5 分钟。 */
  reasoningCacheTtlMs?: number;
  /**
   * M1-B · 思考模式（默认 `auto`）。
   * - `auto` / `on`：注入 `thinking={type:'enabled'}`（auto 服务端不支持时靠 400 熔断自动降级）
   * - `off`：不注入，且不会覆盖子类已有行为
   */
  thinkingMode?: ThinkingMode;
  /** M1-B · 推理强度（默认 `medium`）；传 `undefined` 则不注入 `reasoning_effort` */
  reasoningEffort?: ReasoningEffort;
}

/**
 * OpenAI 兼容 Provider 抽象基类。
 * 子类必填：`id` / `capabilities` / `contextWindow` / `pricing` / `defaultBaseUrl` / `defaultModel`
 */
export abstract class OpenAICompatibleProvider extends BaseProvider {
  // id 由 BaseProvider getter 提供，子类通过 _defaultId() 提供默认值
  abstract readonly capabilities: readonly Capability[];
  abstract readonly contextWindow: number;
  abstract readonly pricing: Pricing;
  protected abstract readonly defaultBaseUrl: string;
  protected abstract readonly defaultModel: string;

  protected apiKey: string;
  protected readonly baseUrl: string;
  protected readonly model: string;
  /**
   * reasoning 模型 id（W15.5 Auto-Thinking-Router 需公开供 panel 读取）。
   * 仅对具备 reasoning capability 的子类有效（如 DeepSeek 的 deepseek-v4-pro）。
   */
  readonly reasoningModel?: string;
  protected readonly timeoutMs: number;
  protected readonly reasoningTimeoutMs: number;
  /** W15.2 · reasoning 结果缓存 */
  protected readonly reasoningCache: ReasoningCache;
  /** M1-B · 思考模式（auto/on/off） */
  protected readonly thinkingMode: ThinkingMode;
  /** M1-B · 推理强度（undefined = 不注入） */
  protected readonly reasoningEffort?: ReasoningEffort;
  /**
   * M1-B · 兼容熔断：首次因 thinking / reasoning_effort 收到 400 后置位，
   * 后续请求自动省略这两个字段（否则每个请求都要先撞一次 400 再重试）。
   */
  protected thinkingUnsupported = false;

  constructor(cfg: OpenAICompatibleConfig) {
    super();
    if (!cfg.apiKey) {
      throw new AgentError({
        code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
        message: `${this.constructor.name}: apiKey is empty`,
      });
    }
    this.apiKey = cfg.apiKey;
    // baseUrl / model 需延迟到 subclass 字段初始化后才能 fallback
    this.baseUrl = ((cfg.baseUrl ?? '') || '').trim().replace(/\/+$/, '');
    this.model = (cfg.model ?? '').trim();
    this.reasoningModel = cfg.reasoningModel?.trim() || undefined;
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.reasoningTimeoutMs = cfg.reasoningTimeoutMs ?? DEFAULT_REASONING_TIMEOUT_MS;
    this.reasoningCache = new ReasoningCache({ ttlMs: cfg.reasoningCacheTtlMs });
    this.thinkingMode = cfg.thinkingMode ?? 'auto';
    this.reasoningEffort = cfg.reasoningEffort;
  }

  /** M1-B · 是否已因 400 熔断（供日志/诊断读取） */
  isThinkingUnsupported(): boolean {
    return this.thinkingUnsupported;
  }

  /** 真实使用的 baseUrl（延迟 fallback 到子类 defaultBaseUrl） */
  protected resolvedBaseUrl(): string {
    return this.baseUrl || this.defaultBaseUrl.replace(/\/+$/, '');
  }
  protected resolvedModel(): string {
    return this.model || this.defaultModel;
  }

  /** 当前实际模型 id（审计/检查点用）。 */
  get modelId(): string {
    return this.resolvedModel();
  }

  /** 子类可覆盖参数黑名单（默认 reasoning_effort / seed_mode） */
  protected forbiddenKeys(): Set<string> {
    return DEFAULT_FORBIDDEN_KEYS;
  }

  /** 子类可覆盖鉴权头（默认 Bearer） */
  protected buildAuthHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
    };
  }

  /** P1-1: 动态替换 API Key（同级多 Key 轮换） */
  override updateApiKey(apiKey: string): void {
    this.apiKey = apiKey;
  }

  /** 是否是推理模型（超时更长） */
  protected isReasoningModel(model: string): boolean {
    return !!this.reasoningModel && model === this.reasoningModel;
  }

  // ─────────── probe ───────────

  async probe(): Promise<ProbeResult> {
    const started = Date.now();
    try {
      const res = await this.fetchWithTimeout(
        `${this.resolvedBaseUrl()}/models`,
        { method: 'GET', headers: this.buildAuthHeaders() },
        10_000,
      );
      if (!res.ok) {
        const err = await this.responseToAgentError(res);
        return {
          ok: false,
          latencyMs: Date.now() - started,
          error: this.toProviderError(err),
        };
      }
      return { ok: true, latencyMs: Date.now() - started, model: this.resolvedModel() };
    } catch (e) {
      const err = toAgentError(e, ErrorCodes.PROVIDER_NET_UNREACHABLE);
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: this.toProviderError(err),
      };
    }
  }

  // ─────────── createMessage ───────────

  async *createMessage(options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const model = options.modelOverride ?? this.resolvedModel();
    const timeoutMs = this.isReasoningModel(model) ? this.reasoningTimeoutMs : this.timeoutMs;

    const sanitized = sanitizeMessages(options.messages);
    let body: Record<string, unknown>;
    let initialBodyBytes = 0;
    try {
      body = this.prepareRequestBody(sanitized, options, model);
      initialBodyBytes = serializedBytes(body);
    } catch (e) {
      const err = toAgentError(e, ErrorCodes.PROVIDER_STREAM_BROKEN);
      yield { type: 'error', error: this.toProviderError(err) };
      yield { type: 'done', reason: 'error' };
      return;
    }

    // W15.2 · reasoning cache：仅对推理模型启用
    const cacheKey = this.isReasoningModel(model) ? this.reasoningCache.computeKey(sanitized) : undefined;

    let attempt = 0;
    let lastError: AgentError | null = null;
    /** M1-B · thinking 熔断后的重试只允许一次 */
    let thinkingDegradeRetried = false;
    /** v3.6.0 · payload JSON 损坏后的收紧预算重试只允许一次 */
    let payloadRepairRetried = false;
    /**
     * M6-0 · D-01：是否已向消费端交付过可累积内容。
     * 只有为 true 时重发前才需要 stream_restart（重试常发生在 HTTP 层，此时无内容可撤销）。
     */
    let mayHaveEmitted = false;
    const markDelivered = (ev: StreamEvent): void => {
      if (
        ev.type === 'text_delta' ||
        ev.type === 'reasoning_delta' ||
        ev.type === 'tool_start' ||
        ev.type === 'tool_args_delta' ||
        ev.type === 'tool_end'
      ) {
        mayHaveEmitted = true;
      }
    };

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

      // M6-0 · D-01：重发请求前先撤销上一轮已交付的事件，避免正文重复 / 工具重复执行
      if (mayHaveEmitted) {
        yield { type: 'stream_restart', attempt };
        mayHaveEmitted = false;
      }

      try {
        const inner = cacheKey
          ? this.cachedStream(body, timeoutMs, options.signal, cacheKey)
          : this.streamOnce(body, timeoutMs, options.signal);
        for await (const ev of inner) {
          markDelivered(ev);
          yield ev;
        }
        return;
      } catch (e) {
        const err = toAgentError(e, ErrorCodes.PROVIDER_STREAM_BROKEN);
        lastError = err;
        log.warn(
          { providerId: this.id, code: err.code, err: err.message.slice(0, 400) },
          'stream request error',
        );

        // v3.6.0 · 请求体 JSON 损坏/截断：用更严格的字节预算重建 body，同级修复重试一次。
        // v3.9.5 · 系统提示 + 工具 schema + 当前任务是保护性内容，可能本身就超过
        // 收紧后的 64KB：此时不能直接抛 "exceeds maxRequestBytes=65536"（会误导为
        // 成员上下文永久超限），而应发送尽量折叠后的更小 body，且不覆盖原始错误。
        if (!payloadRepairRetried && isPayloadParseError(err.message)) {
          payloadRepairRetried = true;
          const repairLimits = shrinkRequestLimits(options.requestLimits);
          try {
            const repairBody = this.prepareRequestBody(
              sanitized,
              { ...options, requestLimits: repairLimits },
              model,
              { repairMode: true },
            );
            const repairBytes = serializedBytes(repairBody);
            if (repairBytes < initialBodyBytes) {
              body = repairBody;
              log.warn(
                {
                  providerId: this.id,
                  originalBytes: initialBodyBytes,
                  repairBytes,
                  maxRequestBytes: repairLimits.maxRequestBytes,
                },
                'request payload parse error; retrying with compacted body',
              );
              continue;
            }
            log.warn(
              { providerId: this.id, originalBytes: initialBodyBytes, repairBytes },
              'request payload repair could not reduce body; keeping original error',
            );
          } catch (repairErr) {
            lastError = toAgentError(repairErr, ErrorCodes.PROVIDER_REQUEST_TOO_LARGE);
          }
        }

        // M1-B · 400 熔断：端点不支持 thinking / reasoning_effort → 去掉这两项重建 body 重试一次
        if (!thinkingDegradeRetried && this.tryDegradeThinkingOnBadRequest(body, err)) {
          thinkingDegradeRetried = true;
          body = this.buildRequestBody(sanitized, options, model);
          log.info({ providerId: this.id }, 'retrying request without thinking params');
          continue;
        }

        if (!err.retryable || !shouldRetry(err.code, attempt)) break;
        const retryAfterMs =
          typeof err.context?.retryAfterMs === 'number'
            ? (err.context.retryAfterMs as number)
            : undefined;
        const wait = computeBackoff(err.code, attempt, retryAfterMs);
        log.warn(
          { providerId: this.id, code: err.code, attempt: attempt + 1, waitMs: wait },
          'Provider request failed, retrying',
        );
        try {
          await sleepWithAbort(wait, options.signal);
        } catch {
          // 取消在退避期间发生 → 跳出循环以 abort 事件结束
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

    // ── 流式重试全部失败 → 降级为非流式请求（W15.6 STREAM_BROKEN 兜底） ──
    // 典型场景：DeepSeek API 不稳定，SSE 连接在 300-600ms 内反复断开。
    // 非流式请求绕过 SSE 解析，直接获取完整 JSON 响应。
    if (lastError?.code === ErrorCodes.PROVIDER_STREAM_BROKEN) {
      log.info({ providerId: this.id }, 'All streaming retries failed, falling back to non-streaming request');
      // M6-0 · D-01：非流式兜底会重吐整段内容，必须同样先作废上一轮
      if (mayHaveEmitted) {
        yield { type: 'stream_restart', attempt };
        mayHaveEmitted = false;
      }
      try {
        yield* this.nonStreamingRequest(body, timeoutMs, options.signal);
        return;
      } catch (fallbackErr) {
        log.warn(
          { providerId: this.id, err: String(fallbackErr) },
          'Non-streaming fallback also failed',
        );
        // W15.7 · 保留 fallback 的原始错误码（如 PROVIDER_BAD_REQUEST），
        // 不覆盖为 STREAM_BROKEN——HTTP 400 消息格式错误不可重试
        lastError = fallbackErr instanceof AgentError ? fallbackErr : toAgentError(fallbackErr, ErrorCodes.PROVIDER_STREAM_BROKEN);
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
      const url = `${this.resolvedBaseUrl()}/chat/completions`;
      log.info({ providerId: this.id, model: body.model, url }, 'Fetching stream');
      res = await fetch(url, {
        method: 'POST',
        headers: { ...this.buildAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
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
          message: `${this.id} request exceeded ${timeoutMs}ms`,
          cause: e,
        });
      }
      // P0-5: Socket 错误全覆盖（11 种）→ 统一归为 NET_TIMEOUT
      if (isSocketError(e)) {
        const socketCode = (e as any).code ?? (e as any).cause?.code ?? 'UNKNOWN';
        throw new AgentError({
          code: ErrorCodes.PROVIDER_NET_TIMEOUT,
          message: `${this.id} socket error (${socketCode}): connection reset/refused`,
          cause: e,
        });
      }
      throw toAgentError(e, ErrorCodes.PROVIDER_NET_UNREACHABLE);
    }

    if (!res.ok) {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      log.warn({ providerId: this.id, status: res.status, statusText: res.statusText }, 'Stream request failed');
      throw await this.responseToAgentError(res);
    }

    if (!res.body) {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      throw new AgentError({
        code: ErrorCodes.PROVIDER_STREAM_BROKEN,
        message: `${this.id} response has no body`,
      });
    }

    log.info({ providerId: this.id, status: res.status }, 'Stream response received');

    const parser = new StreamParser();
    let chunksReceived = 0;
    // W15.10 · 流式心跳超时：15 秒内没收到任何 chunk 就判定断流。
    // 不使用 controller.abort()（在 Node.js undici 中可能导致 unhandled stream error 崩溃），
    // 改用 chunkTimeout flag + 手动 break 安全退出 for-await 循环。
    const CHUNK_TIMEOUT_MS = 15_000;
    let chunkTimedOut = false;
    let timerId: ReturnType<typeof setTimeout> = setTimeout(() => {
      chunkTimedOut = true;
      // 安全 abort：try-catch 包裹防止 undici 内部错误导致 extension host 崩溃
      try { controller.abort(new Error('chunk_timeout')); } catch { /* ignore */ }
    }, CHUNK_TIMEOUT_MS);
    const refreshChunkTimer = () => {
      clearTimeout(timerId);
      timerId = setTimeout(() => {
        chunkTimedOut = true;
        try { controller.abort(new Error('chunk_timeout')); } catch { /* ignore */ }
      }, CHUNK_TIMEOUT_MS);
    };
    // 收到 finish_reason 后给尾块（usage / [DONE]）一个短暂宽限窗口；
    // 若网关保持长连接不关也不发 [DONE]，宽限到期即按已知 finish_reason 收口，
    // 不再干等 15s chunk 超时并被误判为 STREAM_BROKEN 重试（丢弃已生成的正文）。
    const FINISH_GRACE_MS = 300;
    type SSEChunk = Parameters<StreamParser['consume']>[0];
    const sseIterator: AsyncIterator<SSEChunk> = parseSSEStream(
      res.body as ReadableStream<Uint8Array>,
    )[Symbol.asyncIterator]();
    try {
      while (true) {
        let step: IteratorResult<SSEChunk>;
        if (parser.hasFinishReason()) {
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          const nextPromise = sseIterator.next();
          // 宽限到期后放弃等待；避免随后到达的流错误触发 unhandledRejection
          void nextPromise.catch(() => {});
          const gracePromise = new Promise<IteratorResult<SSEChunk>>((resolve) => {
            graceTimer = setTimeout(() => {
              try { controller.abort(new Error('finish_grace')); } catch { /* ignore */ }
              resolve({ done: true, value: undefined });
            }, FINISH_GRACE_MS);
          });
          try {
            // 连接报错仍按 STREAM_BROKEN 走原有重试契约（不能仅凭 finish_reason 吞错）
            step = await Promise.race([nextPromise, gracePromise]);
          } finally {
            if (graceTimer) clearTimeout(graceTimer);
          }
        } else {
          step = await sseIterator.next();
        }
        if (step.done) break;
        if (chunkTimedOut) break;
        chunksReceived++;
        // 每收到 chunk 就重置超时——连接仍然活跃
        refreshChunkTimer();
        for (const ev of parser.consume(step.value)) {
          yield ev;
        }
      }

      if (chunkTimedOut) {
        // chunk 超时走断流逻辑
        log.warn(
          {
            providerId: this.id,
            chunksReceived,
            toolCallsParsed: parser.snapshotToolCalls().length,
          },
          'STREAM_CHUNK_TIMEOUT: no SSE chunk received within 15s, stream stalled',
        );
        throw new AgentError({
          code: ErrorCodes.PROVIDER_STREAM_BROKEN,
          message: `${this.id} chunk_timeout after ${chunksReceived} chunks`,
        });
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
      // 检测 chunk_timeout（可能从 abort 异常路径进来，也可能从上面 throw 进来）
      if (chunkTimedOut || (e as Error).message?.includes('chunk_timeout')) {
        log.warn(
          {
            providerId: this.id,
            chunksReceived,
            toolCallsParsed: parser.snapshotToolCalls().length,
          },
          'STREAM_CHUNK_TIMEOUT: stream stalled, triggering STREAM_BROKEN retry',
        );
      }
      // W15.6 · 记录断流诊断信息
      const snapshot = parser.snapshotToolCalls();
      log.warn(
        {
          providerId: this.id,
          chunksReceived,
          toolCallsParsed: snapshot.length,
          toolCallNames: snapshot.map((tc) => tc.name),
          originalError: (e as Error)?.message ?? String(e),
        },
        'STREAM_BROKEN: SSE stream interrupted mid-parse',
      );
      throw toAgentError(e, ErrorCodes.PROVIDER_STREAM_BROKEN);
    } finally {
      clearTimeout(timerId);
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  // ─────────── W15.6 · STREAM_BROKEN 非流式兜底 ───────────

  /**
   * 当流式请求全部失败（STREAM_BROKEN）时的降级方案：
   * 用 `stream: false` 发送请求，直接获取完整 JSON 响应，
   * 然后将结果转化为标准 StreamEvent 序列。
   *
   * 优势：绕过 SSE 解析，即使 API 端流式连接不稳定也能拿到完整响应。
   * 劣势：无增量渲染、等待时间更长，但作为兜底可接受。
   */
  private async *nonStreamingRequest(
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
      // 构建 non-streaming body
      const nsBody = { ...body, stream: false };
      delete (nsBody as Record<string, unknown>).stream_options;

      res = await fetch(`${this.resolvedBaseUrl()}/chat/completions`, {
        method: 'POST',
        headers: { ...this.buildAuthHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(nsBody),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (externalSignal?.aborted) {
        yield {
          type: 'error',
          error: this.toProviderError(
            new AgentError({ code: ErrorCodes.TASK_LOOP_ABORTED, message: 'Aborted' }),
          ),
        };
        yield { type: 'done', reason: 'aborted' };
        return;
      }
      if ((e as Error).message === 'timeout') {
        throw new AgentError({
          code: ErrorCodes.PROVIDER_NET_TIMEOUT,
          message: `${this.id} non-streaming request exceeded ${timeoutMs}ms`,
          cause: e,
        });
      }
      // P0-5: Socket 错误全覆盖（11 种）→ 统一归为 NET_TIMEOUT
      if (isSocketError(e)) {
        const socketCode = (e as any).code ?? (e as any).cause?.code ?? 'UNKNOWN';
        throw new AgentError({
          code: ErrorCodes.PROVIDER_NET_TIMEOUT,
          message: `${this.id} socket error (${socketCode}) in non-streaming request`,
          cause: e,
        });
      }
      throw toAgentError(e, ErrorCodes.PROVIDER_NET_UNREACHABLE);
    }

    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);

    if (!res.ok) {
      throw await this.responseToAgentError(res);
    }

    let json: Record<string, unknown>;
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch (e) {
      throw new AgentError({
        code: ErrorCodes.PROVIDER_STREAM_BROKEN,
        message: `${this.id} non-streaming response JSON parse failed: ${String(e)}`,
      });
    }

    // ── 解析非流式响应 → StreamEvent 序列 ──
    const choice = (json.choices as Array<Record<string, unknown>>)?.[0];
    if (!choice) {
      throw new AgentError({
        code: ErrorCodes.PROVIDER_STREAM_BROKEN,
        message: `${this.id} non-streaming response has no choices`,
      });
    }

    const message = (choice.message ?? {}) as Record<string, unknown>;

    // reasoning_content（DeepSeek K1 双路径）
    if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
      yield { type: 'reasoning_delta', text: message.reasoning_content };
    }

    // text content
    if (typeof message.content === 'string' && message.content) {
      yield { type: 'text_delta', text: message.content };
    }

    // tool_calls
    const toolCalls = message.tool_calls as Array<Record<string, unknown>> | undefined;
    if (toolCalls && toolCalls.length > 0) {
      for (const tc of toolCalls) {
        const tcId = (tc.id as string) ?? `call_fallback_${toolCalls.indexOf(tc)}`;
        const func = tc.function as Record<string, unknown> | undefined;
        const tcName = (func?.name as string) ?? '';
        const tcArgs = (func?.arguments as string) ?? '';

        yield { type: 'tool_start', id: tcId, name: tcName };
        if (tcArgs) {
          yield { type: 'tool_args_delta', id: tcId, partial: tcArgs };
        }
        yield { type: 'tool_end', id: tcId };
      }
    }

    // usage
    const usage = json.usage as SSEChunkUsage | undefined;
    if (usage) {
      const promptTokens = (usage.prompt_tokens as number) ?? 0;
      const completionTokens = (usage.completion_tokens as number) ?? 0;
      // M7-0 · 命中数取值链（DeepSeek 的 prompt_cache_hit_tokens 与标准 cached_tokens 都要认）
      const cachedTokens = extractCachedTokens(usage);
      yield {
        type: 'usage',
        promptTokens,
        completionTokens,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      };
    }

    // done
    const finishReason = (choice.finish_reason as string) ?? 'stop';
    const doneReason: string = finishReason === 'tool_calls' ? 'tool_use' : finishReason === 'length' ? 'length' : 'stop';
    yield { type: 'done', reason: doneReason as 'stop' | 'length' | 'tool_use' };
  }

  // ─────────── W15.2 · reasoning cache ───────────

  /**
   * 包装 streamOnce：缓存命中时直接 replay；未命中时边消费边收集，
   * 流成功完成（done 且 reason ≠ error/aborted）后写入缓存。
   */
  private async *cachedStream(
    body: Record<string, unknown>,
    timeoutMs: number,
    externalSignal: AbortSignal | undefined,
    cacheKey: string,
  ): AsyncGenerator<StreamEvent> {
    const cached = this.reasoningCache.get(cacheKey);
    if (cached) {
      log.info({ keyPreview: cacheKey.slice(0, 8) }, 'reasoning cache hit');
      for (const ev of cached) {
        if (externalSignal?.aborted) {
          yield { type: 'done', reason: 'aborted' };
          return;
        }
        yield ev;
      }
      return;
    }

    const events: StreamEvent[] = [];
    for await (const ev of this.streamOnce(body, timeoutMs, externalSignal)) {
      events.push(ev);
      yield ev;
    }

    const last = events[events.length - 1];
    if (last && last.type === 'done' && last.reason !== 'error' && last.reason !== 'aborted') {
      this.reasoningCache.set(cacheKey, events);
      log.info({ keyPreview: cacheKey.slice(0, 8), events: events.length }, 'reasoning cache stored');
    }
  }

  // ─────────── 请求构造 ───────────

  /** 发送前修复不完整 tool pairing；无论是否配置字节预算都执行。 */
  private repairRequestToolPairing(messages: Message[]): {
    messages: Message[];
    removedToolCalls: number;
    removedToolResults: number;
  } {
    const repaired = repairToolPairing(messages);
    if (repaired.removedToolCalls > 0 || repaired.removedToolResults > 0) {
      log.warn(
        {
          providerId: this.id,
          removedToolCalls: repaired.removedToolCalls,
          removedToolResults: repaired.removedToolResults,
        },
        'request history had incomplete tool pairing; repaired before send',
      );
    }
    return repaired;
  }

  /**
   * v3.6.0 · 请求体字节预算。
   *
   * token 压缩不能保证 HTTP body 不超限；这里按真实 JSON UTF-8 字节数裁剪。
   * 预算未配置时保持旧行为。
   */
  private prepareRequestBody(
    messages: Message[],
    options: CreateMessageOptions,
    model: string,
    opts?: { repairMode?: boolean },
  ): Record<string, unknown> {
    const limits = normalizeRequestLimits(options.requestLimits);
    if (!limits) {
      return this.buildRequestBody(this.repairRequestToolPairing(messages).messages, options, model);
    }
    const repairMode = opts?.repairMode === true;

    const measure = (msgs: readonly Message[]): number =>
      serializedBytes(this.buildRequestBody(msgs.slice(), options, model));

    const compacted = compactMessagesToByteBudget({
      messages,
      ...(limits.maxRequestBytes !== undefined ? { maxRequestBytes: limits.maxRequestBytes } : {}),
      ...(limits.maxMessageBytes !== undefined ? { maxMessageBytes: limits.maxMessageBytes } : {}),
      ...(limits.toolResultPruneChars !== undefined
        ? { toolResultPruneChars: limits.toolResultPruneChars }
        : {}),
      ...(limits.toolResultHeadChars !== undefined
        ? { toolResultHeadChars: limits.toolResultHeadChars }
        : {}),
      ...(limits.toolResultTailChars !== undefined
        ? { toolResultTailChars: limits.toolResultTailChars }
        : {}),
      ...(options.taskStartIndex !== undefined
        ? { currentTaskStartIndex: options.taskStartIndex }
        : {}),
      ...(repairMode
        ? {
            protectTurns: 1,
            protectTail: 1,
            preserveSystemContent: true,
          }
        : {}),
      measure,
    });

    // 发送前最后一道配对修复：压缩/恢复后的历史不能留下孤立 tool_calls/tool 结果。
    const repaired = this.repairRequestToolPairing(compacted.messages);
    const body = this.buildRequestBody(repaired.messages, options, model);
    const bodyBytes = serializedBytes(body);
    if (limits.maxRequestBytes !== undefined && bodyBytes > limits.maxRequestBytes) {
      if (repairMode) {
        log.warn(
          {
            providerId: this.id,
            bodyBytes,
            maxRequestBytes: limits.maxRequestBytes,
            messages: repaired.messages.length,
          },
          'payload repair body exceeds tightened budget due to protected content; sending best-effort compacted body',
        );
      } else {
        throw new AgentError({
          code: ErrorCodes.PROVIDER_REQUEST_TOO_LARGE,
          message: `${this.id} request body ${bodyBytes} bytes exceeds maxRequestBytes=${limits.maxRequestBytes}`
            + `（messages=${repaired.messages.length}，可调 devSeeker.agent.maxRequestBytes）`,
        });
      }
    }

    if (compacted.truncated > 0 || compacted.omitted > 0 || compacted.droppedGroups > 0
      || compacted.prunedToolResults > 0 || repaired.removedToolCalls > 0
      || repaired.removedToolResults > 0) {
      log.warn(
        {
          providerId: this.id,
          originalBytes: compacted.originalBytes,
          finalBytes: bodyBytes,
          truncatedMessages: compacted.truncated,
          omittedMessages: compacted.omitted,
          droppedSegments: compacted.droppedGroups,
          prunedToolResults: compacted.prunedToolResults,
          removedToolCalls: repaired.removedToolCalls,
          removedToolResults: repaired.removedToolResults,
          maxRequestBytes: limits.maxRequestBytes,
          maxMessageBytes: limits.maxMessageBytes,
        },
        'request body trimmed to byte budget',
      );
    }
    return body;
  }

  protected buildRequestBody(
    messages: Message[],
    options: CreateMessageOptions,
    model: string,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model,
      messages: messages.map(toOpenAIMessage),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools;
      if (options.toolChoice) body.tool_choice = options.toolChoice;
    }
    if (options.maxTokens != null) {
      // M5-A2 · 上行输出上限不能超过窗口的一半：服务端对 max_tokens > 窗口的请求直接 400，
      // 而旧实现把配置值原样上行（配置区间上限 131072 与模型窗口无关）。
      body.max_tokens = Math.max(1, Math.min(options.maxTokens, Math.floor(this.contextWindow * 0.5)));
    }
    if (options.temperature != null) body.temperature = options.temperature;
    if (options.topP != null) body.top_p = options.topP;

    // 子类可注入 Provider 特定参数（如 DeepSeek 的 thinking / reasoning_effort）
    this.enrichRequestBody(body, model, options);
    // M1-B · 思考档位（在子类钩子之后，保证 auto/on/off + effort 对任意子类生效；
    // 子类已写入同名字段时以子类为准，不覆盖）
    this.applyThinkingParams(body, options);

    const forbidden = this.forbiddenKeys();
    for (const k of Object.keys(body)) {
      if (forbidden.has(k)) delete body[k];
    }
    return body;
  }

  /**
   * M1-B · 注入思考相关参数。
   *
   * - `thinkingMode=off` → 不注入（子类已注入的也删除）
   * - `thinkingMode=auto|on` → `thinking={type:'enabled'}`
   * - `reasoningEffort` 配置存在 → `reasoning_effort`
   * - 熔断后（`thinkingUnsupported`）→ 全部跳过
   *
   * 单次调用可用 `options.thinking` / `options.reasoningEffort` 覆盖。
   */
  protected applyThinkingParams(body: Record<string, unknown>, options: CreateMessageOptions): void {
    if (this.thinkingUnsupported) {
      delete body.thinking;
      delete body.reasoning_effort;
      return;
    }
    const mode = options.thinking ?? this.thinkingMode;
    if (mode === 'off') {
      delete body.thinking;
    } else if (body.thinking == null) {
      body.thinking = { type: 'enabled' };
    }
    const effort = options.reasoningEffort ?? this.reasoningEffort;
    if (effort && body.reasoning_effort == null) {
      body.reasoning_effort = effort;
    }
  }

  /**
   * M5-B2 · 判定 400 是不是「端点不认思考参数」。
   *
   * 旧实现只要 400 且请求体含思考字段就永久熔断，把「max_tokens 超窗口」「上下文超长」
   * 这类真因也误判成「不支持思考」，于是思考能力被永久关掉。
   * 现在要求错误信息**同时**满足：
   * - 提到 thinking / reasoning（说明相关）；
   * - 提到不识别/不支持/无效/未知字段这类语义（说明是参数被拒）；
   * - 且不是上下文长度类错误。
   */
  protected tryDegradeThinkingOnBadRequest(
    body: Record<string, unknown>,
    err: AgentError,
  ): boolean {
    if (this.thinkingUnsupported) return false;
    if (err.code !== ErrorCodes.PROVIDER_BAD_REQUEST) return false;
    if (!('thinking' in body) && !('reasoning_effort' in body)) return false;
    if (!isThinkingRejection(err.message)) {
      log.info(
        { providerId: this.id, err: err.message.slice(0, 300) },
        '400 is not a thinking-parameter rejection — keeping thinking enabled',
      );
      return false;
    }
    this.thinkingUnsupported = true;
    log.warn(
      { providerId: this.id, err: err.message.slice(0, 300) },
      'thinking/reasoning_effort rejected by endpoint (400) — disabling for this provider instance',
    );
    return true;
  }

  /**
   * M5-B2 · 复位思考熔断。
   *
   * 熔断是进程内的粘性状态，换模型/换端点/改配置后必须能复活，否则用户永远看不到思考输出。
   */
  resetThinkingSupport(): void {
    this.thinkingUnsupported = false;
  }

  /**
   * Provider 特定参数注入钩子。
   * 子类可覆盖以注入该 Provider 独有的请求体字段（在 forbiddenKeys 过滤之前调用，
   * 因此注入的字段不受黑名单影响）。
   */
  protected enrichRequestBody(
    _body: Record<string, unknown>,
    _model: string,
    _options: CreateMessageOptions,
  ): void {
    // 默认空操作
  }

  protected async fetchWithTimeout(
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

  protected async responseToAgentError(res: Response): Promise<AgentError> {
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* ignore */
    }
    const snippet = text.slice(0, 500);

    if (res.status === 401 || res.status === 403) {
      return new AgentError({
        code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
        message: `${this.id} auth failed (${res.status}): ${snippet}`,
      });
    }
    if (res.status === 402) {
      return new AgentError({
        code: ErrorCodes.PROVIDER_BILLING_INSUFFICIENT,
        message: `${this.id} insufficient quota: ${snippet}`,
      });
    }
    if (res.status === 404) {
      return new AgentError({
        code: ErrorCodes.PROVIDER_MODEL_NOT_FOUND,
        message: `${this.id} model not found: ${snippet}`,
      });
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get('retry-after');
      const retryAfterMs = parseRetryAfter(retryAfter);
      // 检测每日配额耗尽（如 OpenRouter free-models-per-day）
      // 这类 429 不可重试，应立即 failover 而非浪费 5 次退避等待
      const isDailyQuota = /free-models-per-day|daily.*quota|daily.*limit|X-RateLimit-Remaining.*0/i.test(snippet);
      if (isDailyQuota) {
        log.warn(
          { providerId: this.id, snippet: snippet.slice(0, 200) },
          '429 detected as daily quota exhaustion — not retryable, will failover immediately',
        );
        return new AgentError({
          code: ErrorCodes.PROVIDER_DAILY_QUOTA_EXCEEDED,
          message: `${this.id} daily quota exhausted: ${snippet}`,
          context: retryAfterMs !== undefined ? { retryAfter, retryAfterMs } : { retryAfter },
        });
      }
      return new AgentError({
        code: ErrorCodes.PROVIDER_RATE_LIMITED,
        message: `${this.id} rate limited (retry-after=${retryAfter ?? 'n/a'}): ${snippet}`,
        context: retryAfterMs !== undefined ? { retryAfter, retryAfterMs } : { retryAfter },
      });
    }
    // P2-1: 529 overloaded（部分 OpenAI 兼容 API 如 DeepSeek 可能返回）
    if (res.status === 529) {
      return new AgentError({
        code: ErrorCodes.PROVIDER_SERVER_OVERLOADED,
        message: `${this.id} server overloaded (529): ${snippet}`,
      });
    }
    if (res.status >= 500) {
      return new AgentError({
        code: ErrorCodes.PROVIDER_SERVER_5XX,
        message: `${this.id} server error ${res.status}: ${snippet}`,
      });
    }
    if (res.status === 400) {
      // v3.6.0 · 服务端 JSON parser 报错：请求体被截断/转义损坏，优先按 payload 错误处理
      if (isPayloadParseError(text)) {
        return new AgentError({
          code: ErrorCodes.PROVIDER_REQUEST_PAYLOAD_INVALID,
          message: `${this.id} request payload invalid: ${snippet}`,
        });
      }
      if (/context.*length|max.*tokens|too.*long/i.test(text)) {
        return new AgentError({
          code: ErrorCodes.PROVIDER_RESP_CONTEXT_OVERFLOW,
          message: `${this.id} context overflow: ${snippet}`,
        });
      }
      if (/content.*filter|safety/i.test(text)) {
        return new AgentError({
          code: ErrorCodes.PROVIDER_RESP_CONTENT_FILTERED,
          message: `${this.id} content filtered: ${snippet}`,
        });
      }
      // W15.6b: HTTP 400 消息格式错误（如 tool_calls 缺少对应 tool 回复）不可重试
      return new AgentError({
        code: ErrorCodes.PROVIDER_BAD_REQUEST,
        message: `${this.id} HTTP 400: ${snippet}`,
      });
    }
    return new AgentError({
      code: ErrorCodes.PROVIDER_STREAM_BROKEN,
      message: `${this.id} HTTP ${res.status}: ${snippet}`,
    });
  }
}

// ─────────── 公共 helpers ───────────

/** 上下文长度类错误的特征（这类 400 与「端点不认思考参数」无关） */
const CONTEXT_LENGTH_HINT = /context|length|token(s)?\s*(limit|exceed)|too many tokens|maximum context|超出|超长/i;
/** 参数被拒的特征（服务端不认识 / 不支持 / 字段非法） */
const UNSUPPORTED_HINT =
  /unsupported|not support(ed)?|unrecognize[ds]?|unknown|invalid|unexpected|extra (field|key)|not permitted|不支持|无法识别|未知|无效|非法|多余/i;
/** 思考参数的特征 */
const THINKING_HINT = /thinking|reasoning(_effort|_content)?/i;

/**
 * M5-B2 · 判断 400 错误信息是否表示「服务端不认思考参数」。
 *
 * 只有在「提到思考参数」且「明确说该参数不被支持/不认识/非法」时返回 true；
 * 上下文超长、max_tokens 过大等真因必须返回 false —— 否则思考会被永久熔断。
 * 纯函数，供白盒用例直接锁定。
 */
export function isThinkingRejection(message: string): boolean {
  if (!message) return false;
  if (CONTEXT_LENGTH_HINT.test(message) && !UNSUPPORTED_HINT.test(message)) return false;
  return THINKING_HINT.test(message) && UNSUPPORTED_HINT.test(message);
}

/**
 * K2: assistant.content == null → ""
 * K3: 清理不完整的 tool_calls 配对 — 如果 assistant 消息有 tool_calls
 *     但后续缺少对应的 tool 回复（SSE 断裂场景），去掉 tool_calls 只保留文本。
 * 兼容 OpenAI/DeepSeek/Qwen 等所有 OpenAI-compatible Provider
 */
export function sanitizeMessages(messages: Message[]): Message[] {
  // K3: 收集所有已有 tool 回复的 toolCallId
  const answeredToolIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId) {
      answeredToolIds.add(m.toolCallId);
    }
  }

  return messages.map((m, idx) => {
    if (m.role === 'assistant' && m.content == null) {
      m = { ...m, content: '' };
    }
    // K3: 如果 assistant 有 tool_calls 但部分/全部缺少 tool 回复 → 去掉 tool_calls
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const unanswered = m.toolCalls.filter((tc) => !answeredToolIds.has(tc.id));
      if (unanswered.length > 0) {
        // 有未回复的 tool_call → 移除所有 tool_calls，只保留文本
        log.warn(
          {
            idx,
            totalToolCalls: m.toolCalls.length,
            unansweredToolCalls: unanswered.length,
            unansweredNames: unanswered.map((tc) => tc.name),
          },
          'sanitizeMessages: removing unanswered tool_calls from assistant message',
        );
        const { toolCalls, ...rest } = m;
        return rest;
      }
    }
    return m;
  });
}

/**
 * Message → OpenAI chat/completions wire-format
 */
export function toOpenAIMessage(m: Message): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, content: m.content };
  if (m.toolCalls && m.toolCalls.length > 0) {
    out.tool_calls = m.toolCalls.map((tc: ToolCall) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.argsRaw },
    }));
  }
  if (m.toolCallId) out.tool_call_id = m.toolCallId;
  if (m.name) out.name = m.name;
  return out;
}
