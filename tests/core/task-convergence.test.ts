/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Phase 2 · 任务级预算与无进展收敛
 */

import { describe, it, expect } from 'vitest';
import {
  TaskProgressTracker,
  checkTaskBudget,
  formatTaskBudgetViolation,
} from '../../src/core/task/task-convergence.js';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import type { IProvider } from '../../src/providers/base.js';
import type { CreateMessageOptions, StreamEvent } from '../../src/providers/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';
import type { TaskEvent } from '../../src/core/task/events.js';

class SimpleTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly description = 'test tool';
  readonly parameters = { type: 'object', properties: {}, additionalProperties: true };
  readonly safetyLevel = 'read_only' as const;
  constructor(readonly name: string) {}
  async execute(): Promise<ToolResult> {
    return { ok: true, content: 'ok' };
  }
}

function makeProvider(turns: number, usage?: { promptTokens: number; completionTokens: number }): {
  provider: IProvider;
  calls: CreateMessageOptions[];
} {
  const calls: CreateMessageOptions[] = [];
  let n = 0;
  const provider: IProvider = {
    id: 'fake:llm',
    modelId: 'fake',
    capabilities: ['text', 'tool-use'],
    contextWindow: 32_000,
    pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' },
    probe: async () => ({ ok: true, latencyMs: 0 }),
    countTokens: async () => 0,
    updateApiKey: () => undefined,
    createMessage(options: CreateMessageOptions): AsyncIterable<StreamEvent> {
      calls.push(options);
      n += 1;
      const idx = n;
      return (async function* (): AsyncGenerator<StreamEvent> {
        if (usage) yield { type: 'usage', ...usage };
        if (idx > turns) {
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'done', reason: 'stop' };
          return;
        }
        const id = `call_${idx}`;
        yield { type: 'tool_start', id, name: 'echo' };
        yield { type: 'tool_args_delta', id, partial: '{}' };
        yield { type: 'tool_end', id };
        yield { type: 'done', reason: 'tool_use' };
      })();
    },
  };
  return { provider, calls };
}

describe('TaskProgressTracker', () => {
  it('首次读取新路径/编辑成功/新测试通过算进展；重复读取与非编辑成功不算', () => {
    const t = new TaskProgressTracker();
    t.beginTurn();
    t.observe({ name: 'read_file', args: { file_path: 'a.ts' }, ok: true });
    expect(t.endTurn()).toBe(0);

    t.beginTurn();
    t.observe({ name: 'read_file', args: { file_path: './a.ts' }, ok: true });
    expect(t.endTurn()).toBe(1);

    t.beginTurn();
    t.observe({ name: 'write_file', args: { file_path: 'a.ts' }, ok: true });
    expect(t.endTurn()).toBe(0);

    t.beginTurn();
    t.observe({ name: 'echo', args: {}, ok: true });
    expect(t.endTurn()).toBe(1);

    t.beginTurn();
    t.observe({ name: 'bash', args: { command: 'npm test' }, ok: true, verificationPassed: true });
    expect(t.endTurn()).toBe(0);
  });

  it('v3.9.3 · 新 bash 命令/协作状态推进/编辑后重读算进展，重复命令不算', () => {
    const t = new TaskProgressTracker();
    t.beginTurn();
    t.observe({ name: 'bash', args: { command: 'grep -n foo src/a.ts' }, ok: true });
    expect(t.endTurn()).toBe(0);

    t.beginTurn();
    t.observe({ name: 'bash', args: { command: '  grep   -n foo src/a.ts ' }, ok: true });
    expect(t.endTurn()).toBe(1);

    t.beginTurn();
    t.observe({ name: 'verify_task', args: { taskId: 't1', runTests: true }, ok: true });
    expect(t.endTurn()).toBe(0);

    t.beginTurn();
    t.observe({ name: 'read_file', args: { file_path: 'src/a.ts' }, ok: true });
    t.observe({ name: 'write_file', args: { file_path: 'src/a.ts' }, ok: true });
    expect(t.endTurn()).toBe(0);

    // 编辑后再读同一路径应重新算进展
    t.beginTurn();
    t.observe({ name: 'read_file', args: { file_path: 'src/a.ts' }, ok: true });
    expect(t.endTurn()).toBe(0);

    // resetStreak 清零连续无进展
    t.beginTurn();
    t.observe({ name: 'echo', args: {}, ok: true });
    expect(t.endTurn()).toBe(1);
    t.resetStreak();
    t.beginTurn();
    t.observe({ name: 'echo', args: {}, ok: true });
    expect(t.endTurn()).toBe(1);
  });

  it('checkTaskBudget 命中 token / duration 限制', () => {
    expect(checkTaskBudget({ maxTokens: 100, usedTokens: 100, elapsedMs: 10 })).toEqual({
      kind: 'tokens',
      used: 100,
      limit: 100,
    });
    expect(checkTaskBudget({ maxDurationMs: 500, usedTokens: 1, elapsedMs: 500 })).toEqual({
      kind: 'duration',
      elapsedMs: 500,
      limitMs: 500,
    });
    expect(checkTaskBudget({ maxTokens: 0, maxDurationMs: 0, usedTokens: 999, elapsedMs: 999 })).toBeUndefined();
    expect(formatTaskBudgetViolation({ kind: 'no_progress', turns: 3, limit: 3 })).toContain('连续 3 轮');
  });
});

function runLoop(opts: {
  turns: number;
  maxTurns?: number;
  taskBudget: { maxTokens?: number; maxDurationMs?: number; noProgressTurns?: number };
  usage?: { promptTokens: number; completionTokens: number };
  toolName?: string;
}): Promise<{ events: TaskEvent[]; calls: CreateMessageOptions[]; result: Awaited<ReturnType<TaskLoop['send']>> }> {
  const { provider, calls } = makeProvider(opts.turns, opts.usage);
  const registry = new ToolRegistry();
  registry.register(new SimpleTool(opts.toolName ?? 'echo'));
  const events: TaskEvent[] = [];
  const loop = new TaskLoop({
    provider,
    toolRegistry: registry,
    systemPrompt: 'sys',
    maxTurns: opts.maxTurns ?? 10,
    taskBudget: opts.taskBudget,
    onEvent: (e) => events.push(e),
  });
  return loop.send('task').then((result) => ({ events, calls, result }));
}

describe('TaskLoop · 任务级预算与无进展收敛', () => {
  it('连续无进展达到阈值后以 TASK_NO_PROGRESS 收敛终止', async () => {
    const { events, calls, result } = await runLoop({
      turns: 5,
      taskBudget: { noProgressTurns: 2 },
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.TASK_NO_PROGRESS);
    expect(result.errorMessage).toContain('连续 2 轮');
    expect(calls).toHaveLength(2);
    expect(events[events.length - 1]).toMatchObject({
      type: 'task_end',
      reason: 'error',
      errorCode: ErrorCodes.TASK_NO_PROGRESS,
    });
  });

  it('token 预算用尽后下一轮开始前终止', async () => {
    const { calls, result } = await runLoop({
      turns: 3,
      taskBudget: { maxTokens: 150, noProgressTurns: 0 },
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.TASK_BUDGET_EXCEEDED);
    expect(result.errorMessage).toContain('token 预算');
    expect(calls).toHaveLength(1);
  });
});

describe('TaskLoop · tool_exec_output 合并', () => {
  it('工具高频 onOutput 合并为单条事件推送（不逐 chunk postMessage）', async () => {
    const producer: ITool<Record<string, unknown>, ToolResult> = {
      name: 'producer',
      description: 'emits many chunks',
      parameters: { type: 'object', properties: {} },
      safetyLevel: 'read_only',
      async execute(_args, ctx) {
        for (let i = 0; i < 100; i++) ctx.emitOutput?.(`chunk-${i};`);
        return { ok: true, content: 'done' };
      },
    };
    const { provider } = makeProvider(1);
    const registry = new ToolRegistry();
    registry.register(producer);
    // makeProvider 固定调用 echo；注册 echo 让本轮工具执行成功，但改用 producer 名
    const calls: StreamEvent[][] = [];
    const provider2: IProvider = {
      ...provider,
      createMessage: () => {
        const idx = calls.length;
        calls.push([]);
        return (async function* (): AsyncGenerator<StreamEvent> {
          if (idx > 0) {
            yield { type: 'text_delta', text: 'done' };
            yield { type: 'done', reason: 'stop' };
            return;
          }
          yield { type: 'tool_start', id: 'c1', name: 'producer' };
          yield { type: 'tool_args_delta', id: 'c1', partial: '{}' };
          yield { type: 'tool_end', id: 'c1' };
          yield { type: 'done', reason: 'tool_use' };
        })();
      },
    };
    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider: provider2,
      toolRegistry: registry,
      systemPrompt: 'sys',
      taskBudget: { noProgressTurns: 0 },
      onEvent: (e) => events.push(e),
    });
    const result = await loop.send('task');
    expect(result.ok).toBe(true);
    const outputs = events.filter((e) => e.type === 'tool_exec_output');
    expect(outputs).toHaveLength(1);
    expect((outputs[0] as { contentPreview: string }).contentPreview).toContain('chunk-0;');
    expect((outputs[0] as { contentPreview: string }).contentPreview).toContain('chunk-99;');
  });
});
