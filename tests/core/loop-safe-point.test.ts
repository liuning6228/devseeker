/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * TaskLoop · SP-1 轮边界安全点（v2.1.3 · 设计 §6.3）
 *
 * 锁住三件事：
 * 1. 回调返回文本时，文本真的进了 history（进 LLM 上下文，而不只是 UI）；
 * 2. 回调抛错不打断主循环；
 * 3. 不提供回调时零开销（关闭态零变化）。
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
import type { TaskEvent } from '../../src/shared/protocol.js';
import { initLogger } from '../../src/infra/logger.js';
import * as os from 'node:os';
import * as path from 'node:path';

class ScriptedProvider implements IProvider {
  readonly id = 'fake-safe-point';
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

function historyText(loop: TaskLoop): string {
  return loop
    .getHistorySnapshot()
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n');
}

describe('TaskLoop · SP-1 安全点', () => {
  it('回调返回文本 → 写入 history 并 emit steering_applied', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }]);

    const events: TaskEvent[] = [];
    const turns: number[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
      onSafePoint: (turn) => {
        turns.push(turn);
        return turn === 1 ? '<chat_injection>邮箱消息</chat_injection>' : null;
      },
    });

    await loop.send('继续');

    expect(turns).toEqual([1]);
    expect(historyText(loop)).toContain('邮箱消息');
    expect(events.some((e) => e.type === 'steering_applied')).toBe(true);
  });

  it('回调抛错 → 不打断主循环，任务照常完成', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }]);

    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onSafePoint: () => { throw new Error('mailbox down'); },
    });

    const res = await loop.send('继续');
    expect(res.ok).toBe(true);
    expect(historyText(loop)).toContain('继续');
  });

  it('不提供回调 → 零注入（关闭态零变化）', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }]);

    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
    });

    const res = await loop.send('继续');
    expect(res.ok).toBe(true);
    expect(historyText(loop)).not.toContain('chat_injection');
  });

  it('每轮都调用一次安全点（多轮任务）', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'tool_start', id: 'c1', name: 'read_file' },
      { type: 'tool_args_delta', id: 'c1', partial: '{}' },
      { type: 'tool_end', id: 'c1' },
      { type: 'done', reason: 'tool_use' },
    ]);
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const turns: number[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onSafePoint: (turn) => { turns.push(turn); return null; },
    });

    await loop.send('做事');
    expect(turns.length).toBeGreaterThanOrEqual(2);
    expect(turns[0]).toBe(1);
  });
});
