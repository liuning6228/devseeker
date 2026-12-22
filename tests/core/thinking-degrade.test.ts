/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-B2 白盒回归 · 思考参数熔断只能由「端点明确不认思考参数」触发。
 *
 * 缺陷复现（修复前必失败）：
 * 旧实现只要 HTTP 400 且请求体含 `thinking` / `reasoning_effort` 就永久熔断，
 * 于是「max_tokens 超窗口」「上下文超长」这类**与思考无关**的 400 也会把
 * 思考能力永久关掉（同一 Provider 实例后续请求再也不会带 thinking）。
 *
 * 现在 `isThinkingRejection()` 要求错误信息同时命中：
 *   ① 思考参数（thinking / reasoning）
 *   ② 不支持 / 无法识别 / 非法 语义
 *   ③ 且不是纯上下文长度错误
 * 并提供 `resetThinkingSupport()` 让熔断可复活。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { isThinkingRejection } from '../../src/providers/openai-compatible.js';
import { DeepSeekProvider } from '../../src/providers/deepseek.js';
import { AgentError, ErrorCodes } from '../../src/core/errors/index.js';
import type { Message } from '../../src/providers/types.js';

describe('M5-B2 · isThinkingRejection（纯判定）', () => {
  it('端点明确不认思考参数 → true', () => {
    const cases = [
      "Unsupported parameter: 'thinking' is not supported with this model.",
      'unknown field "reasoning_effort"',
      'invalid parameter: thinking.type',
      "unrecognized request argument supplied: reasoning_effort",
      '不支持的参数：thinking',
      '无法识别字段 reasoning_effort',
    ];
    for (const msg of cases) expect(isThinkingRejection(msg), msg).toBe(true);
  });

  it('上下文超长 / max_tokens 超限 → false（修复前会被误判为不支持思考）', () => {
    const cases = [
      "This model's maximum context length is 8192 tokens, however you requested 16384",
      'context length exceeded',
      'too many tokens, please reduce the length of the messages',
      'max_tokens 16384 exceeds the maximum context length',
      'prompt is too long: 20000 tokens',
      '请求超出上下文长度限制',
    ];
    for (const msg of cases) expect(isThinkingRejection(msg), msg).toBe(false);
  });

  it('提到思考但不含「不支持」语义 → false（不能因为一次限流/超限就熔断）', () => {
    expect(isThinkingRejection('thinking budget exceeded')).toBe(false);
    expect(isThinkingRejection('reasoning timeout after 600s')).toBe(false);
    expect(isThinkingRejection('thinking is enabled')).toBe(false);
  });

  it('无关注错误与空串 → false', () => {
    expect(isThinkingRejection('')).toBe(false);
    expect(isThinkingRejection('content filter triggered')).toBe(false);
    expect(isThinkingRejection('server error 500')).toBe(false);
  });
});

describe('M5-B2 · Provider 实例熔断与复位', () => {
  type Gate = {
    tryDegradeThinkingOnBadRequest(body: Record<string, unknown>, err: AgentError): boolean;
  };

  let provider: DeepSeekProvider & Gate;

  beforeEach(() => {
    provider = new DeepSeekProvider({ apiKey: 'sk-test' }) as DeepSeekProvider & Gate;
    provider.resetThinkingSupport();
  });

  function badRequest(message: string): AgentError {
    return new AgentError({ code: ErrorCodes.PROVIDER_BAD_REQUEST, message });
  }

  it('上下文超长的 400 不会熔断思考（回归核心）', () => {
    const body = { model: 'deepseek-chat', thinking: { type: 'enabled' } };
    const degraded = provider.tryDegradeThinkingOnBadRequest(
      body,
      badRequest("This model's maximum context length is 8192 tokens"),
    );
    expect(degraded).toBe(false);
    expect(provider.isThinkingUnsupported()).toBe(false);
  });

  it('端点明确不支持 thinking 的 400 会熔断', () => {
    const body = { model: 'deepseek-chat', thinking: { type: 'enabled' } };
    const degraded = provider.tryDegradeThinkingOnBadRequest(
      body,
      badRequest("Unsupported parameter: 'thinking' is not supported"),
    );
    expect(degraded).toBe(true);
    expect(provider.isThinkingUnsupported()).toBe(true);
  });

  it('请求体里没有思考字段时不做任何尝试', () => {
    const degraded = provider.tryDegradeThinkingOnBadRequest(
      { model: 'deepseek-chat' },
      badRequest("Unsupported parameter: 'thinking'"),
    );
    expect(degraded).toBe(false);
    expect(provider.isThinkingUnsupported()).toBe(false);
  });

  it('非 400 错误不熔断', () => {
    const err = new AgentError({ code: ErrorCodes.PROVIDER_SERVER_5XX, message: 'unsupported thinking' });
    expect(provider.tryDegradeThinkingOnBadRequest({ thinking: {} }, err)).toBe(false);
  });

  it('resetThinkingSupport() 让熔断复活（换模型/换端点后必须能重新思考）', () => {
    provider.tryDegradeThinkingOnBadRequest(
      { thinking: { type: 'enabled' } },
      badRequest('unknown field thinking'),
    );
    expect(provider.isThinkingUnsupported()).toBe(true);
    provider.resetThinkingSupport();
    expect(provider.isThinkingUnsupported()).toBe(false);
    // 复位后再次遇到真拒绝仍能熔断
    expect(
      provider.tryDegradeThinkingOnBadRequest({ thinking: {} }, badRequest('invalid thinking field')),
    ).toBe(true);
  });
});

describe('M5-A2 · 上行 max_tokens 不超过窗口一半', () => {
  type Builder = {
    buildRequestBody(
      messages: Message[],
      options: { maxTokens?: number },
      model: string,
    ): Record<string, unknown>;
  };

  it('配置 131072 时按窗口一半上行（修复前原样发送必然 400）', () => {
    const provider = new DeepSeekProvider({ apiKey: 'sk-test' }) as unknown as Builder & {
      contextWindow: number;
    };
    const body = provider.buildRequestBody(
      [{ role: 'user', content: 'hi' }],
      { maxTokens: 131_072 },
      'deepseek-chat',
    );
    expect(typeof body.max_tokens).toBe('number');
    expect(body.max_tokens as number).toBeLessThanOrEqual(Math.floor(provider.contextWindow * 0.5));
  });

  it('未超窗口时原样保留用户配置', () => {
    const provider = new DeepSeekProvider({ apiKey: 'sk-test' }) as unknown as Builder;
    const body = provider.buildRequestBody(
      [{ role: 'user', content: 'hi' }],
      { maxTokens: 2048 },
      'deepseek-chat',
    );
    expect(body.max_tokens).toBe(2048);
  });
});
