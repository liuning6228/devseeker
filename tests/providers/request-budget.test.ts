/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../../src/providers/types.js';
import {
  capMessageContents,
  compactMessagesToByteBudget,
  isPayloadParseError,
  isToolPairingBalancedBefore,
  normalizeRequestLimits,
  pruneLargeToolResults,
  repairToolPairing,
  serializedBytes,
  shrinkRequestLimits,
  splitForSemanticCompaction,
  truncateUtf8Bytes,
} from '../../src/providers/request-budget.js';

const measure = (msgs: readonly Message[]): number => serializedBytes(msgs);

describe('request-budget', () => {
  it('truncateUtf8Bytes 按 UTF-8 字节截断并加标记', () => {
    const text = '中文'.repeat(1000);
    const r = truncateUtf8Bytes(text, 100);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.text, 'utf8')).toBeLessThanOrEqual(100);
    expect(r.text).toContain('内容已截断');
  });

  it('capMessageContents 只截断超限 content，不改其它消息', () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '中'.repeat(5000) },
      { role: 'assistant', content: 'ok' },
    ];
    const r = capMessageContents(messages, 2000);
    expect(r.truncated).toBe(1);
    expect(Buffer.byteLength(String(r.messages[1]!.content), 'utf8')).toBeLessThanOrEqual(2000);
    expect(r.messages[2]!.content).toBe('ok');
  });

  it('capMessageContents 按整条 ContentPart 序列化字节截断，而不是每个 text part 各自限制', () => {
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '甲'.repeat(3000) },
          { type: 'text', text: '乙'.repeat(3000) },
        ],
      },
    ];
    const r = capMessageContents(messages, 2000);
    expect(r.truncated).toBe(1);
    expect(serializedBytes(r.messages[0]!.content)).toBeLessThanOrEqual(2000);
    expect(Array.isArray(r.messages[0]!.content)).toBe(true);
  });

  it('capMessageContents 保留 image_url part，仅裁剪文本', () => {
    const image = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } };
    const messages: Message[] = [
      {
        role: 'user',
        content: [{ type: 'text', text: '说明'.repeat(3000) }, image],
      },
    ];
    const r = capMessageContents(messages, 1500);
    expect(r.truncated).toBe(1);
    const parts = r.messages[0]!.content as Array<{ type: string; image_url?: unknown }>;
    expect(parts.some((p) => p.type === 'image_url')).toBe(true);
    expect(serializedBytes(parts)).toBeLessThanOrEqual(1500);
    expect(parts.find((p) => p.type === 'image_url')).toEqual(image);
  });

  it('repairToolPairing 移除未完成的 toolCalls 和孤立 tool 结果', () => {
    const r = repairToolPairing([
      { role: 'user', content: '任务' },
      {
        role: 'assistant',
        content: '调用两个工具',
        toolCalls: [
          { id: 'a', name: 'read_file', argsRaw: '{}' },
          { id: 'b', name: 'bash', argsRaw: '{}' },
        ],
      },
      { role: 'tool', content: '只有 a 的结果', toolCallId: 'a' },
      { role: 'user', content: '继续' },
      { role: 'tool', content: '孤立结果', toolCallId: 'orphan' },
    ]);
    expect(r.removedToolCalls).toBe(2);
    expect(r.removedToolResults).toBe(2);
    expect(r.messages.some((m) => m.role === 'tool')).toBe(false);
    expect(r.messages.find((m) => m.role === 'assistant')?.content).toBe('调用两个工具');
  });

  it('isToolPairingBalancedBefore 识别被 toolCalls 切裂的边界', () => {
    const messages: Message[] = [
      { role: 'user', content: '任务' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'a', name: 'bash', argsRaw: '{}' }],
      },
      { role: 'tool', content: 'ok', toolCallId: 'a' },
    ];
    expect(isToolPairingBalancedBefore(messages, 1)).toBe(true);
    expect(isToolPairingBalancedBefore(messages, 2)).toBe(false);
    expect(isToolPairingBalancedBefore(messages, 3)).toBe(true);
    expect(isToolPairingBalancedBefore(messages, 4)).toBe(false);
  });

  it('compactMessagesToByteBudget 在尾部预算极紧时仍保留当前任务 steering', () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '当前任务：修复 OOM' },
    ];
    for (let i = 0; i < 20; i++) {
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `cur-${i}`, name: 'bash', argsRaw: '{"command":"echo x"}' }],
      });
      messages.push({ role: 'tool', content: `输出 ${i} `.repeat(80), toolCallId: `cur-${i}` });
    }
    messages.push({ role: 'user', content: '[用户追加指令] 不要回滚' });
    messages.push({ role: 'assistant', content: '收到' });

    const r = compactMessagesToByteBudget({
      messages,
      currentTaskStartIndex: 1,
      maxRequestBytes: 8000,
      maxMessageBytes: 2000,
      measure,
      protectTurns: 0,
    });
    expect(r.messages.some((m) => m.content === '当前任务：修复 OOM')).toBe(true);
    expect(r.messages.some((m) => String(m.content).includes('不要回滚'))).toBe(true);
  });

  it('compactMessagesToByteBudget 优先省略旧消息并保留 system/尾部', () => {
    const messages: Message[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '旧'.repeat(4000) },
      { role: 'assistant', content: '旧回答'.repeat(4000) },
      { role: 'user', content: '最近问题' },
      { role: 'assistant', content: '最近回答' },
    ];
    const r = compactMessagesToByteBudget({
      messages,
      maxRequestBytes: 3000,
      maxMessageBytes: 1200,
      measure,
      protectTail: 2,
    });
    expect(r.finalBytes).toBeLessThanOrEqual(3000);
    expect(r.messages[0]!.content).toBe('system prompt');
    expect(r.messages[3]!.content).toBe('最近问题');
    expect(r.messages[4]!.content).toBe('最近回答');
    expect(r.truncated + r.omitted).toBeGreaterThan(0);
  });

  it('消息条数过多时整段丢弃旧轮次，而不是只清空内容', () => {
    const messages: Message[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 600; i++) {
      messages.push({ role: 'user', content: `用户问题 ${i}` });
      messages.push({ role: 'assistant', content: `回答 ${i}` });
    }
    const r = compactMessagesToByteBudget({
      messages,
      maxRequestBytes: 8000,
      maxMessageBytes: 2000,
      measure,
      protectTurns: 2,
    });
    expect(r.droppedGroups).toBeGreaterThan(0);
    expect(r.finalBytes).toBeLessThanOrEqual(8000);
    // 最近一轮必须保留
    expect(r.messages.some((m) => m.content === '用户问题 599')).toBe(true);
    expect(r.messages.some((m) => m.content === '回答 599')).toBe(true);
    expect(r.messages.length).toBeLessThan(messages.length);
  });

  it('过滤历史累积的预算压缩注记，避免 system 注记挤满上下文', () => {
    const messages: Message[] = [{ role: 'system', content: 'system prompt' }];
    for (let i = 0; i < 30; i++) {
      messages.push({
        role: 'system',
        content: `[当前任务较早的 ${i + 1} 段工具交换已压缩；工具：bash×2]`,
      });
    }
    messages.push({ role: 'user', content: '当前问题' });
    messages.push({ role: 'assistant', content: '当前回答' });
    const r = compactMessagesToByteBudget({
      messages,
      maxRequestBytes: 3000,
      maxMessageBytes: 1200,
      measure,
      protectTail: 2,
    });
    const notes = r.messages.filter((m) => (
      m.role === 'system' && String(m.content).includes('已压缩')
    ));
    expect(notes.length).toBeLessThanOrEqual(1);
    expect(r.messages[0]!.content).toBe('system prompt');
  });

  it('单个 user 轮次内大量 tool 交换也能丢弃旧交换并保留当前任务', () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '修复这个长任务' },
    ];
    for (let i = 0; i < 400; i++) {
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `call-${i}`, name: 'bash', argsRaw: '{"command":"echo x"}' }],
      });
      messages.push({ role: 'tool', content: `工具输出 ${i}`, toolCallId: `call-${i}` });
    }
    const r = compactMessagesToByteBudget({
      messages,
      maxRequestBytes: 8000,
      maxMessageBytes: 2000,
      measure,
      protectTurns: 4,
    });
    expect(r.droppedGroups).toBeGreaterThan(0);
    expect(r.finalBytes).toBeLessThanOrEqual(8000);
    expect(r.messages.some((m) => m.content === '修复这个长任务')).toBe(true);
    expect(r.messages.some((m) => m.content === '工具输出 399')).toBe(true);
    // 不能留下没有 tool 回复的孤立 tool_calls：最后一个 assistant 必须连同 call-399 保留
    expect(r.messages.some((m) => m.toolCalls?.some((tc) => tc.id === 'call-399'))).toBe(true);
  });

  it('当前任务能放下时只丢旧任务，完整保留当前任务', () => {
    const messages: Message[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 80; i++) {
      messages.push({ role: 'user', content: `旧任务 ${i}` });
      messages.push({ role: 'assistant', content: `旧任务结论 ${i}` });
    }
    messages.push({ role: 'user', content: '当前任务：修复 OOM' });
    for (let i = 0; i < 5; i++) {
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `cur-${i}`, name: 'bash', argsRaw: '{"command":"echo x"}' }],
      });
      messages.push({ role: 'tool', content: `当前工具输出 ${i}`, toolCallId: `cur-${i}` });
    }
    const r = compactMessagesToByteBudget({
      messages,
      maxRequestBytes: 8000,
      maxMessageBytes: 2000,
      measure,
      protectTurns: 4,
    });
    expect(r.droppedGroups).toBeGreaterThan(0);
    expect(r.finalBytes).toBeLessThanOrEqual(8000);
    expect(r.messages.some((m) => m.content === '当前任务：修复 OOM')).toBe(true);
    for (let i = 0; i < 5; i++) {
      expect(r.messages.some((m) => m.content === `当前工具输出 ${i}`)).toBe(true);
    }
  });

  it('超预算时先修剪超大工具结果 head/tail', () => {
    const big = 'A'.repeat(20000);
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '任务' },
      { role: 'tool', content: big, toolCallId: 'c1' },
    ];
    const r = compactMessagesToByteBudget({
      messages,
      maxRequestBytes: 6000,
      maxMessageBytes: 20000,
      measure,
    });
    expect(r.prunedToolResults).toBe(1);
    const tool = r.messages.find((m) => m.role === 'tool');
    expect(String(tool?.content)).toContain('tool result middle pruned');
    expect(String(tool?.content).length).toBeLessThan(9000);
    expect(r.finalBytes).toBeLessThanOrEqual(6000);
  });

  it('旧任务被省略时保留任务标题提示', () => {
    const messages: Message[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 30; i++) {
      messages.push({ role: 'user', content: `旧任务标题 ${i}` });
      messages.push({ role: 'assistant', content: `结果 ${i}` });
    }
    messages.push({ role: 'user', content: '当前任务' });
    const r = compactMessagesToByteBudget({
      messages,
      maxRequestBytes: 1200,
      maxMessageBytes: 1000,
      measure,
      protectTurns: 2,
    });
    expect(r.messages.some((m) => String(m.content).includes('涉及任务'))).toBe(true);
  });

  it('显式 taskStartIndex 下 steering 仍属于当前任务', () => {
    const messages: Message[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 60; i++) {
      messages.push({ role: 'user', content: `旧任务 ${i}` });
      messages.push({ role: 'assistant', content: `旧结论 ${i}` });
    }
    const taskStart = messages.length;
    messages.push({ role: 'user', content: '当前任务：修复 OOM' });
    for (let i = 0; i < 3; i++) {
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `cur-${i}`, name: 'bash', argsRaw: '{"command":"echo x"}' }],
      });
      messages.push({ role: 'tool', content: `当前输出 ${i}`, toolCallId: `cur-${i}` });
    }
    messages.push({ role: 'user', content: '[用户追加指令] 继续，不要回滚' });
    messages.push({ role: 'assistant', content: '收到，继续修复' });

    const r = compactMessagesToByteBudget({
      messages,
      currentTaskStartIndex: taskStart,
      maxRequestBytes: 8000,
      maxMessageBytes: 2000,
      measure,
      protectTurns: 2,
    });
    expect(r.finalBytes).toBeLessThanOrEqual(8000);
    expect(r.messages.some((m) => m.content === '当前任务：修复 OOM')).toBe(true);
    expect(r.messages.some((m) => String(m.content).includes('继续，不要回滚'))).toBe(true);
    for (let i = 0; i < 3; i++) {
      expect(r.messages.some((m) => m.content === `当前输出 ${i}`)).toBe(true);
    }
  });

  it('splitForSemanticCompaction 保留当前任务 prompt 和最近交换', () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '旧任务' },
      { role: 'assistant', content: '旧结论' },
      { role: 'user', content: '当前任务' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'bash', argsRaw: '{}' }] },
      { role: 'tool', content: '旧工具输出', toolCallId: 'a' },
      { role: 'assistant', content: '最近结论' },
    ];
    const split = splitForSemanticCompaction({
      messages,
      currentTaskStartIndex: 3,
      protectTurns: 1,
    });
    expect(split.summarize.some((m) => m.content === '旧任务')).toBe(true);
    expect(split.summarize.some((m) => m.content === '旧工具输出')).toBe(true);
    expect(split.keep.some((m) => m.content === '当前任务')).toBe(true);
    expect(split.keep.some((m) => m.content === '最近结论')).toBe(true);
  });

  it('工具剪枝支持自定义阈值/head/tail', () => {
    const big = 'B'.repeat(3000);
    const r = pruneLargeToolResults([
      { role: 'tool', content: big, toolCallId: 'c' },
    ], { thresholdChars: 1000, headChars: 300, tailChars: 100 });
    expect(r.pruned).toBe(1);
    const content = String(r.messages[0]!.content);
    expect(content).toContain('tool result middle pruned');
    expect(content.startsWith('B'.repeat(300))).toBe(true);
    expect(content.endsWith('B'.repeat(100))).toBe(true);
    const thresholdOnly = normalizeRequestLimits({ toolResultPruneChars: 1000 });
    expect(thresholdOnly).toMatchObject({ toolResultPruneChars: 1000 });
    // 只配阈值时不应悄悄改写运行时默认 head/tail
    expect(thresholdOnly).not.toHaveProperty('toolResultHeadChars');
    expect(thresholdOnly).not.toHaveProperty('toolResultTailChars');
  });

  it('阈值小于 marker 时放弃字符串修剪，不返回超阈值内容', () => {
    const r = pruneLargeToolResults([
      { role: 'tool', content: 'D'.repeat(200), toolCallId: 'c' },
    ], { thresholdChars: 10, headChars: 5, tailChars: 5 });
    expect(r.pruned).toBe(0);
    expect(r.messages[0]!.content).toBe('D'.repeat(200));
  });

  it('工具剪枝支持 ContentPart[] 并保留图片顺序', () => {
    const image = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } };
    const r = pruneLargeToolResults([
      {
        role: 'tool',
        toolCallId: 'c',
        content: [
          { type: 'text', text: 'H'.repeat(2000) },
          image,
          { type: 'text', text: 'T'.repeat(2000) },
        ],
      },
    ], { thresholdChars: 800, headChars: 300, tailChars: 100 });
    expect(r.pruned).toBe(1);
    const parts = r.messages[0]!.content as Array<{ type: string; text?: string }>;
    expect(parts[1]).toEqual(image);
    expect(parts.map((p) => p.type).join(',')).toBe('text,image_url,text');
    const textChars = parts
      .filter((p) => p.type === 'text')
      .reduce((sum, p) => sum + Array.from(p.text ?? '').length, 0);
    expect(textChars).toBeLessThanOrEqual(800);
    expect(parts.some((p) => p.text?.includes('tool result middle pruned'))).toBe(true);
  });

  it('normalizeRequestLimits 把 head/tail 夹到阈值内', () => {
    const limits = normalizeRequestLimits({
      toolResultPruneChars: 500,
      toolResultHeadChars: 4000,
      toolResultTailChars: 4000,
    });
    expect((limits?.toolResultHeadChars ?? 0) + (limits?.toolResultTailChars ?? 0))
      .toBeLessThanOrEqual(500 - 64);
  });

  it('第一个任务 taskStartIndex=0 时 steering 仍属于当前任务', () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '原始任务' },
      { role: 'assistant', content: '处理中' },
      { role: 'user', content: '[用户追加指令] 继续' },
      { role: 'assistant', content: '继续处理' },
    ];
    const r = compactMessagesToByteBudget({
      messages,
      currentTaskStartIndex: 0,
      maxRequestBytes: 800,
      maxMessageBytes: 200,
      measure,
      protectTurns: 2,
    });
    expect(r.messages.some((m) => m.content === '原始任务')).toBe(true);
    expect(r.messages.some((m) => String(m.content).includes('继续'))).toBe(true);
  });

  it('工具剪枝 head+tail 超过阈值时仍不超过阈值', () => {
    const r = pruneLargeToolResults([
      { role: 'tool', content: 'C'.repeat(5000), toolCallId: 'c' },
    ], { thresholdChars: 500, headChars: 4000, tailChars: 4000 });
    expect(r.pruned).toBe(1);
    const chars = Array.from(String(r.messages[0]!.content));
    expect(chars.length).toBeLessThanOrEqual(500);
  });

  it('normalize/shrink 预算', () => {
    expect(normalizeRequestLimits({ maxRequestBytes: 0, maxMessageBytes: 0 })).toBeUndefined();
    const s = shrinkRequestLimits({ maxRequestBytes: 512 * 1024, maxMessageBytes: 256 * 1024 });
    expect(s.maxRequestBytes).toBe(64 * 1024);
    expect(s.maxMessageBytes).toBe(32 * 1024);
  });

  it('识别 payload JSON parse/truncation 错误', () => {
    expect(isPayloadParseError('Failed to parse the request body as JSON: messages[69].content: unexpected end of hex escape')).toBe(true);
    expect(isPayloadParseError('Unexpected end of JSON input')).toBe(true);
    expect(isPayloadParseError('context length exceeded')).toBe(false);
    expect(isPayloadParseError('invalid tool schema')).toBe(false);
  });
});
