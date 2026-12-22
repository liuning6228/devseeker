/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { ContextManager } from '../../src/core/context/manager.js';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry } from '../../src/core/tools/index.js';
import type { IProvider } from '../../src/providers/base.js';
import type { Message, StreamEvent } from '../../src/providers/types.js';

function makeProvider(): IProvider {
  return {
    id: 'test:llm:L1',
    modelId: 'test-model',
    capabilities: ['text'],
    contextWindow: 10_000,
    pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' },
    createMessage: () => (async function* (): AsyncIterable<StreamEvent> {
      yield { type: 'text_delta', text: '<compacted_turns>旧轮次摘要</compacted_turns>' };
      yield { type: 'usage', promptTokens: 100, completionTokens: 10 };
      yield { type: 'done', reason: 'stop' };
    })(),
    probe: async () => ({ ok: true, latencyMs: 0 }),
    countTokens: async () => 0,
    updateApiKey: () => undefined,
  };
}

describe('TaskLoop.compactNow', () => {
  it('空闲时优先语义摘要并写回 history/checkpoint', async () => {
    const messages: Message[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 8; i++) {
      messages.push({ role: 'user', content: `任务 ${i}` });
      messages.push({ role: 'assistant', content: `回答 ${i}` });
    }
    const checkpoints: Array<{ reason: string; summary: string }> = [];
    const loop = new TaskLoop({
      provider: makeProvider(),
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'sys',
      initialMessages: messages,
      contextManager: new ContextManager({
        contextWindow: 10_000,
        outputReserve: 1000,
        protectedTurns: 2,
      }),
      onCompactionCheckpoint: (draft) => checkpoints.push({
        reason: draft.reason,
        summary: draft.summary,
      }),
    });

    const result = await loop.compactNow();
    expect(result.ok).toBe(true);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      reason: 'semantic-turn',
      summary: '<compacted_turns>旧轮次摘要</compacted_turns>',
    });
    const history = loop.getHistorySnapshot();
    expect(history.some((m) => m.content === '任务 7')).toBe(true);
    expect(history.some((m) => m.content === '任务 0')).toBe(false);
  });

  it('轮次不足时拒绝压缩', async () => {
    const loop = new TaskLoop({
      provider: makeProvider(),
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'sys',
      contextManager: new ContextManager({
        contextWindow: 10_000,
        outputReserve: 1000,
        protectedTurns: 2,
      }),
    });
    const result = await loop.compactNow();
    expect(result.ok).toBe(false);
  });
});
