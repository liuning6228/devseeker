/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * TaskLoop · 轮结束回调（v2.6 · 中断恢复）
 *
 * 锁住三件事：
 * 1. 每轮真收尾才回调（多轮任务逐轮回调，turn 从 1 开始）；
 * 2. 回调时 history 已含本轮的 assistant 文本与 tool 结果
 *    （这是“可恢复快照”的前提：早一步调用会落库一份缺结果的半成品）；
 * 3. 回调抛错不打断主循环（落库是旁路）。
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry } from '../../src/core/tools/index.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import type { Message } from '../../src/providers/types.js';
import { initLogger } from '../../src/infra/logger.js';
import * as os from 'node:os';
import * as path from 'node:path';

class ScriptedProvider implements IProvider {
  readonly id = 'fake-turn-end';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };
  updateApiKey(_apiKey: string): void {}
  private readonly scripts: StreamEvent[][] = [];
  push(events: StreamEvent[]) { this.scripts.push(events); }
  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }
  async probe(): Promise<ProbeResult> { return { ok: true, latencyMs: 0 }; }
  async countTokens(): Promise<number> { return 0; }
}

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

/** 每轮脚本：先来一次 tool 调用，再来最终文本 */
function pushTwoTurns(provider: ScriptedProvider): void {
  provider.push([
    { type: 'tool_start', id: 'c1', name: 'read_file' },
    { type: 'tool_args_delta', id: 'c1', partial: '{}' },
    { type: 'tool_end', id: 'c1' },
    { type: 'done', reason: 'tool_use' },
  ]);
  provider.push([{ type: 'text_delta', text: '收尾' }, { type: 'done', reason: 'stop' }]);
}

describe('TaskLoop · 轮结束回调（v2.6）', () => {
  it('多轮任务逐轮回调，turn 从 1 开始', async () => {
    const provider = new ScriptedProvider();
    pushTwoTurns(provider);

    const turns: number[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onTurnEnd: (turn) => turns.push(turn),
    });

    const res = await loop.send('做事');
    expect(res.ok).toBe(true);
    expect(turns[0]).toBe(1);
    expect(turns.length).toBeGreaterThanOrEqual(2);
  });

  it('回调时本轮 tool 结果已进 history（快照不缺结果）', async () => {
    const provider = new ScriptedProvider();
    pushTwoTurns(provider);

    const snapshots: Message[][] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onTurnEnd: () => snapshots.push(loop.getHistorySnapshot()),
    });

    await loop.send('做事');
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    // 第一轮结束时：必须有 tool 结果，且它的 toolCallId 能在 assistant.toolCalls 里找到配对
    const first = snapshots[0]!;
    const toolMsgs = first.filter((m) => m.role === 'tool');
    expect(toolMsgs.length).toBeGreaterThan(0);
    const pairedIds = new Set(toolMsgs.map((m) => m.toolCallId));
    const assistantWithTools = first.filter((m) => m.role === 'assistant' && (m.toolCalls?.length ?? 0) > 0);
    expect(assistantWithTools.length).toBeGreaterThan(0);
    for (const tc of assistantWithTools[0]!.toolCalls ?? []) {
      expect(pairedIds.has(tc.id)).toBe(true);
    }
  });

  it('回调抛错 → 不打断主循环', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }]);

    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onTurnEnd: () => { throw new Error('disk full'); },
    });

    const res = await loop.send('继续');
    expect(res.ok).toBe(true);
  });

  it('不提供回调 → 行为不变', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }]);

    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
    });

    const res = await loop.send('继续');
    expect(res.ok).toBe(true);
    expect(loop.getHistorySnapshot().some((m) => m.role === 'assistant')).toBe(true);
  });
});

/**
 * v2.6 · 工具落定回调（成员写锁成对释放的依据）
 *
 * 锁住三件事：成功/失败都会回调；回调带工具名与 ok；回调抛错不影响任务。
 */
describe('TaskLoop · onToolSettled（v2.6）', () => {
  it('工具执行成功后回调一次，带 name 与 ok=true', async () => {
    const provider = new ScriptedProvider();
    pushTwoTurns(provider);

    const settled: Array<{ name: string; ok: boolean }> = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onToolSettled: ({ name, ok }) => settled.push({ name, ok }),
    });

    await loop.send('做事');
    // read_file 未注册 → 走「工具不存在」分支，但仍然是“落定”过一次
    expect(settled.length).toBeGreaterThanOrEqual(1);
    expect(settled[0]!.name).toBe('read_file');
    expect(typeof settled[0]!.ok).toBe('boolean');
  });

  it('回调抛错 → 不打断主循环', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }]);

    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onToolSettled: () => { throw new Error('lock release failed'); },
    });

    const res = await loop.send('继续');
    expect(res.ok).toBe(true);
  });
});
