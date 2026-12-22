/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · 语义 turn 摘要参数与失败熔断
 *
 * - 摘要请求必须带 thinking:'off' 与 maxTokens=16384（避免 length 截断循环失败）
 * - 连续失败达到阈值（semanticTurnSummaryFailures>=2）后，本任务直接走机械压缩，不再调用摘要 LLM
 */

import { describe, it, expect } from 'vitest';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ContextManager } from '../../src/core/context/manager.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import type { IProvider } from '../../src/providers/base.js';
import type { CreateMessageOptions, StreamEvent } from '../../src/providers/types.js';

class HugeEchoTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly name = 'echo';
  readonly description = 'returns huge output';
  readonly parameters = { type: 'object', properties: {}, additionalProperties: false };
  readonly safetyLevel = 'read_only' as const;
  async execute(): Promise<ToolResult> {
    return { ok: true, content: 'X'.repeat(3_000) };
  }
}

function makeProvider(): { provider: IProvider; summaryCalls: CreateMessageOptions[] } {
  let mainCall = 0;
  const summaryCalls: CreateMessageOptions[] = [];
  const provider: IProvider = {
    id: 'fake:llm:L1',
    modelId: 'fake-model',
    capabilities: ['text', 'tool-use'],
    contextWindow: 8_000,
    pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' },
    probe: async () => ({ ok: true, latencyMs: 0 }),
    countTokens: async () => 0,
    updateApiKey: () => undefined,
    createMessage(options: CreateMessageOptions): AsyncIterable<StreamEvent> {
      const isSummary = options.messages.some(
        (m) => typeof m.content === 'string' && m.content.includes('请对以下对话轮次做语义摘要'),
      );
      if (isSummary) {
        summaryCalls.push(options);
        return (async function* (): AsyncGenerator<StreamEvent> {
          yield { type: 'text_delta', text: '<compacted_turns>partial' };
          yield { type: 'done', reason: 'length' };
        })();
      }
      mainCall += 1;
      const callId = `call_${mainCall}`;
      const finish = mainCall >= 4;
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (finish) {
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'done', reason: 'stop' };
          return;
        }
        yield { type: 'tool_start', id: callId, name: 'echo' };
        yield { type: 'tool_args_delta', id: callId, partial: '{}' };
        yield { type: 'tool_end', id: callId };
        yield { type: 'done', reason: 'tool_use' };
      })();
    },
  };
  return { provider, summaryCalls };
}

function makeLoop(provider: IProvider, contentChars = 500): TaskLoop {
  const registry = new ToolRegistry();
  registry.register(new HugeEchoTool());
  const initialMessages = Array.from({ length: 6 }, (_, i) => [
    { role: 'user' as const, content: `old user ${i} ` + 'a'.repeat(contentChars) },
    { role: 'assistant' as const, content: `old assistant ${i} ` + 'b'.repeat(contentChars) },
  ]).flat();
  return new TaskLoop({
    provider,
    toolRegistry: registry,
    systemPrompt: 'sys',
    initialMessages,
    maxTurns: 6,
    contextManager: new ContextManager({
      contextWindow: 6_000,
      outputReserve: 2_000,
      softThreshold: 0,
      hardThreshold: 0,
      protectedTurns: 1,
    }),
  });
}

describe('回归 · 语义摘要熔断与参数', () => {
  it('摘要请求 thinking=off 且 maxTokens=16384', async () => {
    const { provider, summaryCalls } = makeProvider();
    const loop = makeLoop(provider);
    const result = await loop.send('current task');
    expect(result.ok).toBe(true);
    expect(summaryCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of summaryCalls) {
      expect(call.thinking).toBe('off');
      expect(call.maxTokens).toBe(16_384);
    }
  }, 15_000);

  it('连续失败≥2 后熔断打开，本任务后续 heavy 压缩不再调用摘要模型', async () => {
    const { provider, summaryCalls } = makeProvider();
    // 超长任务本体不会被压缩：每轮都处于 heavy，确保若未熔断会持续重试摘要
    const loop = makeLoop(provider, 20);
    const result = await loop.send('current task ' + 'c'.repeat(16_000));
    expect(result.ok).toBe(true);
    expect(summaryCalls).toHaveLength(2);
  }, 15_000);
});
