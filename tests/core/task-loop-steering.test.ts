/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-1 白盒回归 · 运行中 steering（追加指令队列）
 *
 * 缺陷复现（修复前）：任务还在跑时用户再发一句话，`panel.startTask()` 会
 * 无条件 `abort()` 旧 loop 再开新任务 —— 已经完成的检索/编辑全部作废，
 * 用户以为"补充一句约束"，实际得到的是"从头重来"。Qoder 的做法是入队，
 * 在紧接着的下一轮生效。
 *
 * 本文件钉住的行为契约：
 *   ① 入队不打断：`steerUser()` 后当前任务照常跑到收尾，LLM 调用次数不因入队而重开；
 *   ② 下一轮生效：追加指令以 `[用户追加指令]` 前缀进入 history，出现在紧接着那次请求里；
 *   ③ 每轮最多 3 条，余下的留到后续轮次，一条不丢，并且明示还剩几条；
 *   ④ 事件可观测：`steering_queued` / `steering_applied` 各自带正确计数；
 *   ⑤ 缓存纪律不破：追加指令是**新增消息**，绝不改动 system 或已发送的消息；
 *   ⑥ 空输入静默忽略；`takePendingSteering()` 供 panel 在任务结束时兜底转交。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';

import { TaskLoop } from '../../src/core/task/loop.js';
import type { TaskEvent } from '../../src/core/task/events.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Message,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import { initLogger } from '../../src/infra/logger.js';

class ScriptedProvider implements IProvider {
  readonly id = 'fake-steer';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  private readonly scripts: StreamEvent[][] = [];
  readonly calls: CreateMessageOptions[] = [];

  push(events: StreamEvent[]): void {
    this.scripts.push(events);
  }

  createMessage(options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    this.calls.push(options);
    const events = this.scripts.shift() ?? [{ type: 'done', reason: 'stop' }];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }

  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }
  updateApiKey(): void {
    /* 无 key 池 */
  }
  async countTokens(): Promise<number> {
    return 0;
  }
}

class EchoTool implements ITool<{ text: string }, ToolResult> {
  readonly name = 'echo';
  readonly description = 'returns the text back';
  readonly parameters = { type: 'object', properties: {} };
  readonly safetyLevel = 'read_only' as const;
  async execute(): Promise<ToolResult> {
    return { ok: true, content: 'ECHO' };
  }
}

function toolTurn(id: string): StreamEvent[] {
  return [
    { type: 'tool_start', id, name: 'echo' },
    { type: 'tool_args_delta', id, partial: '{"text":"x"}' },
    { type: 'tool_end', id },
    { type: 'done', reason: 'tool_use' },
  ];
}

function textOf(m: Message): string {
  return typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
}

function systemOf(messages: readonly Message[]): string {
  const first = messages[0];
  return first && first.role === 'system' ? textOf(first) : '';
}

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'devseeker-m7-steering-logs'),
    level: 'error',
    dev: false,
  });
});

/**
 * 建一个"第 N 轮开始时投喂 steering"的 loop。
 * afterTurn=1 → 在第 2 轮开头入队（第 2 轮即生效）。
 */
async function runWithSteering(
  steerAtTurnStart: number,
  texts: string[],
): Promise<{
  loop: TaskLoop;
  provider: ScriptedProvider;
  events: TaskEvent[];
}> {
  const provider = new ScriptedProvider();
  provider.push(toolTurn('c1'));
  provider.push(toolTurn('c2'));
  provider.push(toolTurn('c3'));
  provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

  const registry = new ToolRegistry();
  registry.register(new EchoTool());

  const events: TaskEvent[] = [];
  let loopRef: TaskLoop | null = null;
  const loop = new TaskLoop({
    provider,
    toolRegistry: registry,
    systemPrompt: 'you are helpful',
    onEvent: (e) => {
      events.push(e);
      if (e.type === 'turn_start' && e.turn === steerAtTurnStart + 1 && loopRef) {
        for (const t of texts) loopRef.steerUser(t);
      }
    },
  });
  loopRef = loop;
  await loop.send('开始任务');
  return { loop, provider, events };
}

describe('M7-1 · steerUser 入队语义', () => {
  it('空输入 / 纯空白返回 false 且不产生事件', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }]);
    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'sys',
      onEvent: (e) => events.push(e),
    });

    expect(loop.steerUser('')).toBe(false);
    expect(loop.steerUser('   \n ')).toBe(false);
    await loop.send('hi');

    expect(events.some((e) => e.type === 'steering_queued')).toBe(false);
    expect(events.some((e) => e.type === 'steering_applied')).toBe(false);
    expect(loop.hasPendingSteering()).toBe(false);
  });

  it('入队即发 steering_queued，队列长度逐条累加', async () => {
    const { events } = await runWithSteering(1, ['改用 UTC', '补一个单测']);
    const queued = events.filter((e) => e.type === 'steering_queued') as Array<
      Extract<TaskEvent, { type: 'steering_queued' }>
    >;
    expect(queued.map((e) => e.queued)).toEqual([1, 2]);
    expect(queued[0]!.text).toBe('改用 UTC');
  });

  it('① 入队不打断当前任务：轮次与工具调用照常跑完', async () => {
    const { loop, provider, events } = await runWithSteering(1, ['补充约束']);
    const end = events.find((e) => e.type === 'task_end') as
      | Extract<TaskEvent, { type: 'task_end' }>
      | undefined;
    expect(end?.reason).toBe('completed');
    // 4 轮：3 个工具轮 + 1 个收尾；若 steering 退化成"中止重开"，这里会看到 aborted
    expect(provider.calls.length).toBe(4);
    expect(provider.calls.length).toBeLessThanOrEqual(4);
    expect(loop.isRunning()).toBe(false);
  });
});

describe('M7-1 · 下一轮生效与批次上限', () => {
  it('② 追加指令以 [用户追加指令] 进入 history，并出现在紧接着那次请求里', async () => {
    const { loop, provider, events } = await runWithSteering(1, ['记得加错误处理']);

    const applied = events.filter((e) => e.type === 'steering_applied') as Array<
      Extract<TaskEvent, { type: 'steering_applied' }>
    >;
    expect(applied).toHaveLength(1);
    expect(applied[0]!.count).toBe(1);
    expect(applied[0]!.text).toBe('记得加错误处理');

    const history = loop.getHistorySnapshot();
    const steering = history.filter(
      (m) => m.role === 'user' && textOf(m).startsWith('[用户追加指令]'),
    );
    expect(steering).toHaveLength(1);
    expect(textOf(steering[0]!)).toContain('记得加错误处理');

    // 第 2 轮（index 1）的请求就该带上它 —— 不是等到下一用户输入
    expect(JSON.stringify(provider.calls[1]!.messages)).toContain('记得加错误处理');
    expect(JSON.stringify(provider.calls[0]!.messages)).not.toContain('记得加错误处理');
  });

  it('③ 单轮最多生效 3 条，余 2 条留到下一轮且明示剩余数量（一条不丢）', async () => {
    const five = ['指令一', '指令二', '指令三', '指令四', '指令五'];
    const { loop, provider, events } = await runWithSteering(1, five);

    const applied = events.filter((e) => e.type === 'steering_applied') as Array<
      Extract<TaskEvent, { type: 'steering_applied' }>
    >;
    expect(applied.map((e) => e.count)).toEqual([3, 2]);
    expect(applied[0]!.text).toContain('另有 2 条追加指令将在后续轮次继续生效');
    expect(applied[1]!.text).not.toContain('另有');

    const joined = JSON.stringify(loop.getHistorySnapshot());
    for (const text of five) expect(joined).toContain(text);

    // 分批落位：第 2 轮带前三条，第 3 轮带后两条
    const turn2 = JSON.stringify(provider.calls[1]!.messages);
    expect(turn2).toContain('指令一');
    expect(turn2).toContain('指令三');
    expect(turn2).not.toContain('指令四');
    const turn3 = JSON.stringify(provider.calls[2]!.messages);
    expect(turn3).toContain('指令四');
    expect(turn3).toContain('指令五');
  });

  it('⑤ steering 不破坏缓存纪律：system 跨轮全等，已发送消息只增不改', async () => {
    const { provider } = await runWithSteering(1, ['约束 A', '约束 B']);
    const systems = provider.calls.map((c) => systemOf(c.messages ?? []));
    expect(new Set(systems).size).toBe(1);

    for (let i = 1; i < provider.calls.length; i++) {
      const prev = provider.calls[i - 1]!.messages ?? [];
      const cur = provider.calls[i]!.messages ?? [];
      expect(cur.slice(0, prev.length)).toEqual(prev);
    }
  });
});

describe('M7-1 · 收尾兜底与运行状态', () => {
  it('⑥ takePendingSteering() 取走并清空（panel 用于任务结束后转交）', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }]);
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'sys',
    });

    expect(loop.takePendingSteering()).toEqual([]);
    expect(loop.steerUser('任务已结束后才补充的指令')).toBe(true);
    expect(loop.hasPendingSteering()).toBe(true);
    expect(loop.takePendingSteering()).toEqual(['任务已结束后才补充的指令']);
    expect(loop.hasPendingSteering()).toBe(false);
    expect(loop.takePendingSteering()).toEqual([]);
  });

  it('isRunning()：send 前 false、运行中 true、结束后 false', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolTurn('c1'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const loop = new TaskLoop({
      provider,
      toolRegistry: (() => {
        const r = new ToolRegistry();
        r.register(new EchoTool());
        return r;
      })(),
      systemPrompt: 'sys',
    });
    expect(loop.isRunning()).toBe(false);

    let runningMidTask = false;
    const origCreate = provider.createMessage.bind(provider);
    (provider as unknown as { createMessage: IProvider['createMessage'] }).createMessage = (
      options: CreateMessageOptions,
    ) => {
      runningMidTask = loop.isRunning();
      return origCreate(options);
    };

    await loop.send('hi');
    expect(runningMidTask).toBe(true);
    expect(loop.isRunning()).toBe(false);
  });
});
