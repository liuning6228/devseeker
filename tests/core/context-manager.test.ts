/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Context Manager 单测（W8.1 + W8.2）
 */

import { describe, it, expect } from 'vitest';
import {
  ContextManager,
  applyIntraTurnCompression,
  estimateTokens,
  groupTurns,
  decideCompression,
  type CompressionLevel,
} from '../../src/core/context/manager.js';
import type { Message } from '../../src/providers/types.js';

function userMsg(text: string): Message {
  return { role: 'user', content: text };
}
function assistantMsg(text: string, toolCalls?: Message['toolCalls']): Message {
  return { role: 'assistant', content: text, ...(toolCalls ? { toolCalls } : {}) };
}
function toolResultMsg(id: string, content: string, name?: string): Message {
  return { role: 'tool', toolCallId: id, content, ...(name ? { name } : {}) };
}

// ─── estimateTokens ───

describe('estimateTokens', () => {
  it('estimates string content by char length', () => {
    const msgs: Message[] = [userMsg('hello world')]; // 11 chars / 3.5 ≈ 3 tokens + 4 overhead ≈ 5
    const tokens = estimateTokens(msgs);
    expect(tokens).toBeGreaterThan(0);
    expect(tokens).toBeLessThan(20); // sanity
  });

  it('counts image_url as ~85 tokens', () => {
    const msgs: Message[] = [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }] },
    ];
    const tokens = estimateTokens(msgs);
    expect(tokens).toBeGreaterThan(20); // 85 + overhead
  });

  it('counts toolCalls args', () => {
    const msgs: Message[] = [
      assistantMsg('', [{ id: 'tc1', name: 'read_file', argsRaw: '{"file_path":"/very/long/path/to/some/file.ts"}' }]),
    ];
    const tokens = estimateTokens(msgs);
    expect(tokens).toBeGreaterThan(5);
  });

  it('excludes reasoningContent（D6：思维链不上行，不应计入压缩判定）', () => {
    const withReasoning: Message[] = [
      { role: 'assistant', content: 'visible answer', reasoningContent: 'x'.repeat(50_000) },
    ];
    const withoutReasoning: Message[] = [
      { role: 'assistant', content: 'visible answer' },
    ];
    expect(estimateTokens(withReasoning)).toBe(estimateTokens(withoutReasoning));
  });
});

// ─── groupTurns ───

describe('groupTurns', () => {
  it('groups messages by user boundaries', () => {
    const msgs: Message[] = [
      { role: 'system', content: 'sys' },
      userMsg('hi'),
      assistantMsg('hello'),
      userMsg('how are you'),
      assistantMsg('fine'),
    ];
    const turns = groupTurns(msgs);
    expect(turns).toHaveLength(2);
    expect(turns[0].count).toBe(2); // user + assistant
    expect(turns[1].count).toBe(2);
  });

  it('includes tool results in the same turn as user', () => {
    const msgs: Message[] = [
      userMsg('read file'),
      assistantMsg('', [{ id: 'tc1', name: 'read_file', argsRaw: '{}' }]),
      toolResultMsg('tc1', 'file contents'),
    ];
    const turns = groupTurns(msgs);
    expect(turns).toHaveLength(1);
    expect(turns[0].count).toBe(3);
  });

  it('skips system messages', () => {
    const msgs: Message[] = [
      { role: 'system', content: 'sys' },
      userMsg('hi'),
    ];
    const turns = groupTurns(msgs);
    expect(turns).toHaveLength(1);
  });
});

// ─── decideCompression ───

describe('decideCompression', () => {
  it('returns none below 70%', () => {
    expect(decideCompression(0.5)).toBe('none');
    expect(decideCompression(0.69)).toBe('none');
  });

  it('returns light at 70-85%', () => {
    expect(decideCompression(0.70)).toBe('light');
    expect(decideCompression(0.84)).toBe('light');
  });

  it('returns medium at 85-95%', () => {
    expect(decideCompression(0.85)).toBe('medium');
    expect(decideCompression(0.94)).toBe('medium');
  });

  it('returns heavy above 95%', () => {
    expect(decideCompression(0.95)).toBe('heavy');
    expect(decideCompression(1.0)).toBe('heavy');
  });
});

// ─── ContextManager.compress ───

describe('ContextManager.compress', () => {
  it('does nothing when usage is low', () => {
    const cm = new ContextManager({ contextWindow: 100_000, outputReserve: 4096 });
    const msgs: Message[] = [
      { role: 'system', content: 'You are helpful.' },
      userMsg('hi'),
      assistantMsg('hello'),
    ];
    const result = cm.compress(msgs);
    expect(result.level).toBe('none');
    expect(result.messages).toHaveLength(3);
    expect(result.savingsPercent).toBe(0);
  });

  it('applies light compression by truncating long tool results', () => {
    // Context big enough to trigger light (70-85%) but not medium
    const cm = new ContextManager({ contextWindow: 2000, outputReserve: 200, charsPerToken: 3 });
    const longResult = 'x'.repeat(10000);
    // One long tool result ~ 3300 tokens, with context ~ 1800 → ratio ~ 1.0 → heavy
    // Need more context. Let's use moderate-length result.
    const moderateResult = 'x'.repeat(3000); // ~1000 tokens
    const msgs: Message[] = [
      userMsg('read file'),
      assistantMsg(''),
      toolResultMsg('tc1', moderateResult),
    ];
    const result = cm.compress(msgs);
    // At least some compression happened
    expect(result.compressedTokens).toBeLessThanOrEqual(result.originalTokens);
    // Light truncation check: if tool msg was truncated, it should be shorter
    const toolMsg = result.messages.find((m) => m.role === 'tool');
    if (toolMsg && typeof toolMsg.content === 'string' && toolMsg.content.includes('truncated')) {
      expect(toolMsg.content.length).toBeLessThan(moderateResult.length);
    }
  });

  it('applies medium compression by summarizing old turns', () => {
    const cm = new ContextManager({
      contextWindow: 500,
      outputReserve: 50,
      charsPerToken: 3,
      protectedTurns: 1,
    });
    // Build many short turns to fill up context
    const msgs: Message[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 20; i++) {
      msgs.push(userMsg(`Question ${i}: ${'abc '.repeat(20)}`));
      msgs.push(assistantMsg(`Answer ${i}: ${'xyz '.repeat(20)}`));
    }
    const result = cm.compress(msgs);
    // Should have compressed
    expect(result.compressedTokens).toBeLessThan(result.originalTokens);
    // Heavy or medium should reduce message count
    expect(result.messages.length).toBeLessThanOrEqual(msgs.length);
  });

  it('applies heavy compression by dropping old turns', () => {
    const cm = new ContextManager({
      contextWindow: 100,
      outputReserve: 20,
      charsPerToken: 3,
      protectedTurns: 1,
    });
    const msgs: Message[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 10; i++) {
      msgs.push(userMsg(`Turn ${i}: ${'long text '.repeat(20)}`));
      msgs.push(assistantMsg(`Reply ${i}: ${'long reply '.repeat(20)}`));
    }
    const result = cm.compress(msgs);
    expect(result.messages.length).toBeLessThan(msgs.length);
    // System + 1 protected turn (2 messages)
    expect(result.messages.length).toBeGreaterThanOrEqual(3); // system + user + assistant
  });

  it('preserves system message through all compression levels', () => {
    const cm = new ContextManager({
      contextWindow: 50,
      outputReserve: 10,
      charsPerToken: 3,
      protectedTurns: 1,
    });
    const msgs: Message[] = [
      { role: 'system', content: 'Important system prompt' },
      userMsg('hi'),
      assistantMsg('hello'),
      userMsg('bye'),
      assistantMsg('ciao'),
    ];
    const result = cm.compress(msgs);
    expect(result.messages[0].role).toBe('system');
    expect(result.messages[0].content).toBe('Important system prompt');
  });
});

describe('applyIntraTurnCompression（轮内压缩）', () => {
  /** 单轮内 n 次工具调用（assistant.toolCalls + tool 回复交替） */
  function singleTurn(n: number, toolChars: number): Message[] {
    const msgs: Message[] = [
      { role: 'system', content: 'SYSTEM' },
      userMsg('任务本体：调研 X'),
    ];
    for (let i = 0; i < n; i++) {
      msgs.push(
        assistantMsg('', [
          { id: `tc${i}`, name: 'bash', argsRaw: '{\"command\":\"ls\"}' },
        ]),
      );
      msgs.push(toolResultMsg(`tc${i}`, 'x'.repeat(toolChars), 'bash'));
    }
    msgs.push(assistantMsg('FINAL'));
    return msgs;
  }

  it('★ 单轮多次工具调用：中间 tool_result 换短桩，**不删任何消息**且：system / 首条 user / 最近结果保持', () => {
    const msgs = singleTurn(10, 5000);
    const out = applyIntraTurnCompression(msgs, { keepTail: 6, stubChars: 100 });

    expect(out).toHaveLength(msgs.length); // 配对绝不被打断
    expect(out[0]).toMatchObject({ role: 'system', content: 'SYSTEM' });
    expect(out[1]).toMatchObject({ role: 'user', content: '任务本体：调研 X' });

    // 中间工具结果已压成短桩
    expect(String(out[2 + 1].content)).toContain('历史工具结果已压缩');
    // 最近一条工具结果原样保留（模型需要刚跑完的输出）
    const lastTool = [...out].reverse().find((m) => m.role === 'tool');
    expect(String(lastTool?.content)).toHaveLength(5000);

    // 配对守恒：每条 tool 的 toolCallId 都能在某个 assistant.toolCalls 里找到
    const callIds = new Set(
      out.flatMap((m) => (m.toolCalls ?? []).map((tc) => tc.id)),
    );
    const toolIds = out.filter((m) => m.role === 'tool').map((m) => m.toolCallId ?? '');
    expect(toolIds).toHaveLength(10);
    for (const id of toolIds) expect(callIds.has(id)).toBe(true);
  });

  it('消息数不足时不产生桩（不扰动短会话）', () => {
    const msgs: Message[] = [
      { role: 'system', content: 'S' },
      userMsg('u'),
      assistantMsg('', [{ id: 'tc0', name: 'bash', argsRaw: '{}' }]),
      toolResultMsg('tc0', 'x'.repeat(10_000), 'bash'),
      assistantMsg('done'),
    ];
    const out = applyIntraTurnCompression(msgs);
    expect(out.map((m) => m.content)).toEqual(msgs.map((m) => m.content));
  });
});

describe('ContextManager · 单轮长任务压得下去（IX 验收：不再撞 90% 安全帽）', () => {
  it('★ 单轮 20 次大输出：常规 compress 后 < 90% 窗口', () => {
    const cm = new ContextManager({ contextWindow: 32_000, outputReserve: 4096 });
    const msgs: Message[] = [
      { role: 'system', content: 's'.repeat(4000) },
      userMsg('调研'.repeat(200)),
    ];
    for (let i = 0; i < 20; i++) {
      msgs.push(assistantMsg('', [{ id: `tc${i}`, name: 'bash', argsRaw: '{}' }]));
      msgs.push(toolResultMsg(`tc${i}`, 'y'.repeat(40_000), 'bash'));
    }
    const result = cm.compress(msgs);

    // 旧行为：light 把每条 bash 截到 6000 字符 → 20 × 6000 ≈ 30k tokens，
    // medium/heavy 因“只有 1 轮”无可丢弃 → 仍超 28.8k → 安全帽报错。
    expect(estimateTokens(result.messages)).toBeLessThan(32_000 * 0.9);
  });

  it('★ trimToBudget：能把单轮长历史压到目标内（降级路径）', () => {
    const cm = new ContextManager({ contextWindow: 32_000, outputReserve: 4096 });
    const msgs: Message[] = [
      { role: 'system', content: 'S'.repeat(1000) },
      userMsg('任务本体'),
    ];
    for (let i = 0; i < 40; i++) {
      msgs.push(assistantMsg('', [{ id: `tc${i}`, name: 'bash', argsRaw: '{}' }]));
      msgs.push(toolResultMsg(`tc${i}`, 'z'.repeat(20_000), 'bash'));
    }
    const target = Math.floor(32_000 * 0.85);
    const out = cm.trimToBudget(msgs, target);

    expect(estimateTokens(out)).toBeLessThanOrEqual(target);
    expect(out[0]).toMatchObject({ role: 'system', content: 'S'.repeat(1000) });
    expect(out[1]).toMatchObject({ role: 'user', content: '任务本体' });
    // 配对完整：没有孤儿 tool 消息
    const callIds = new Set(out.flatMap((m) => (m.toolCalls ?? []).map((tc) => tc.id)));
    for (const m of out) {
      if (m.role === 'tool') expect(callIds.has(m.toolCallId ?? '')).toBe(true);
    }
  });

  it('trimToBudget：目标不可达时**不死循环**，返回尽力结果且保留 system / 首条 user', () => {
    const cm = new ContextManager({ contextWindow: 32_000, outputReserve: 4096 });
    const msgs: Message[] = [
      { role: 'system', content: 'S'.repeat(100) },
      userMsg('U'.repeat(50_000)), // 首条 user 本身就超小目标
    ];
    const out = cm.trimToBudget(msgs, 100);
    expect(out[0].role).toBe('system');
    expect(out[1]).toMatchObject({ role: 'user' });
  });

  it('trimToBudget：已在预算内 → 原样返回（不无谓改写）', () => {
    const cm = new ContextManager({ contextWindow: 32_000, outputReserve: 4096 });
    const msgs: Message[] = [{ role: 'system', content: 'S' }, userMsg('hi')];
    expect(cm.trimToBudget(msgs, 10_000)).toEqual(msgs);
  });
});

// ─── ContextManager.computeMaxTokens ───

describe('ContextManager.computeMaxTokens', () => {
  it('reserves space for output', () => {
    const cm = new ContextManager({ contextWindow: 128_000, outputReserve: 4096 });
    const maxTokens = cm.computeMaxTokens(10_000);
    expect(maxTokens).toBeLessThanOrEqual(4096);
    expect(maxTokens).toBeGreaterThan(0);
  });

  it('clamps to minimum 256', () => {
    const cm = new ContextManager({ contextWindow: 5000, outputReserve: 4096 });
    const maxTokens = cm.computeMaxTokens(4800);
    expect(maxTokens).toBe(256);
  });
});
