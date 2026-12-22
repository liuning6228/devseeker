/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * TaskLoop 单测（最小闭环）
 *
 * 覆盖：
 * - 无工具调用：text_delta → assistant 消息 → task_end completed
 * - 工具调用：tool_use → ToolRunner.run → tool 消息回填 → 再一轮 → completed
 * - Provider error 事件：task_end error
 * - abort：task_end aborted
 * - max_turns 兜底
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TaskLoop } from '../../src/core/task/loop.js';
import type { TaskEvent } from '../../src/core/task/events.js';
import { ContextManager } from '../../src/core/context/index.js';
import { estimateTokens } from '../../src/core/context/manager.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Message,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import {
  ToolRegistry,
  type ITool,
  type ToolResult,
  type ToolContext,
} from '../../src/core/tools/index.js';
import { initLogger } from '../../src/infra/logger.js';
import { ErrorCodes } from '../../src/core/errors/index.js';
import * as os from 'node:os';
import * as path from 'node:path';

// ─────────── 可脚本化的假 Provider ───────────

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  /** 每次 createMessage 被调用时出队一组事件 */
  private readonly scripts: StreamEvent[][] = [];
  public calls: CreateMessageOptions[] = [];

  push(events: StreamEvent[]) {
    this.scripts.push(events);
  }

  createMessage(options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    this.calls.push(options);
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) {
        yield ev;
      }
    })();
  }

  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }

  updateApiKey(): void {
    // no-op：测试 provider 不维护 key 池
  }

  async countTokens(): Promise<number> {
    return 0;
  }
}

class EchoTool implements ITool<{ text: string }, ToolResult> {
  readonly name = 'echo';
  readonly description = 'returns the text back';
  readonly parameters = {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  };
  readonly safetyLevel = 'read_only' as const;
  async execute(args: { text: string }): Promise<ToolResult> {
    return { ok: true, content: `ECHO: ${args.text}` };
  }
}

/** v3.1.1 · 捕获 ToolContext.agentId，验证 TaskLoop → ToolRunner 透传 */
class CaptureAgentTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly name = 'capture_agent';
  readonly description = 'captures agentId';
  readonly parameters = { type: 'object', properties: {} };
  readonly safetyLevel = 'read_only' as const;
  readonly seen: Array<string | undefined> = [];
  async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    this.seen.push(ctx.agentId);
    return { ok: true, content: 'captured' };
  }
}

class CaptureRootTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly name = 'capture_root';
  readonly description = 'captures workspaceRoot';
  readonly parameters = { type: 'object', properties: {} };
  readonly safetyLevel = 'read_only' as const;
  readonly seen: Array<string | undefined> = [];
  async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    this.seen.push(ctx.workspaceRoot);
    return { ok: true, content: 'captured' };
  }
}

/** 每次调用返回 30k 字符的大输出（模拟 bash 打印大日志） */
class BigOutputTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly name = 'bash';
  readonly description = 'returns a huge output';
  readonly parameters = { type: 'object', properties: {} };
  readonly safetyLevel = 'read_only' as const;
  async execute(): Promise<ToolResult> {
    return { ok: true, content: 'z'.repeat(30_000) };
  }
}

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

afterEach(() => {});

// ─────────── 测试 ───────────

describe('TaskLoop - 外部上下文注入（后台子代理回报闭环）', () => {
  it('injectContextNote：便签在第一轮请求前进入 LLM 上下文（history）', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', reason: 'stop' },
    ]);
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'you are helpful',
    });

    loop.injectContextNote('<background_subagent_result>后台结论</background_subagent_result>');
    await loop.send('hi');

    const history = loop.getHistorySnapshot();
    const joined = JSON.stringify(history);
    expect(joined).toContain('background_subagent_result');
    expect(joined).toContain('后台结论');
  });

  it('injectContextNote：空便签静默忽略', async () => {
    const provider = new ScriptedProvider();
    provider.push([{ type: 'done', reason: 'stop' }]);
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'you are helpful',
    });

    loop.injectContextNote('   ');
    await loop.send('hi');

    const joined = JSON.stringify(loop.getHistorySnapshot());
    expect(joined).not.toContain('background_subagent_result');
  });
});

describe('TaskLoop', () => {
  it('completes single turn without tool calls', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'Hello' },
      { type: 'text_delta', text: ' World' },
      { type: 'usage', promptTokens: 5, completionTokens: 2 },
      { type: 'done', reason: 'stop' },
    ]);

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'you are helpful',
      onEvent: (e) => events.push(e),
    });

    await loop.send('hi');

    const deltas = events.filter((e) => e.type === 'text_delta');
    expect(deltas).toHaveLength(2);

    const end = events[events.length - 1];
    expect(end).toMatchObject({ type: 'task_end', reason: 'completed' });

    const history = loop.getHistorySnapshot();
    expect(history[0]).toMatchObject({ role: 'system', content: 'you are helpful' });
    expect(history[1]).toMatchObject({ role: 'user', content: 'hi' });
    expect(history[2]).toMatchObject({ role: 'assistant', content: 'Hello World' });
  });

  it('executes tool call and loops back', async () => {
    const provider = new ScriptedProvider();
    // turn 1: 发起工具调用
    provider.push([
      { type: 'tool_start', id: 'call_1', name: 'echo' },
      { type: 'tool_args_delta', id: 'call_1', partial: '{"text":"hi"}' },
      { type: 'tool_end', id: 'call_1' },
      { type: 'done', reason: 'tool_use' },
    ]);
    // turn 2: 最终回答
    provider.push([
      { type: 'text_delta', text: 'Tool said: ECHO: hi' },
      { type: 'done', reason: 'stop' },
    ]);

    const registry = new ToolRegistry();
    registry.register(new EchoTool());

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
    });

    await loop.send('call echo');

    // Provider 应被调用两次
    expect(provider.calls).toHaveLength(2);

    // 第二次 Provider 调用时，历史中应包含 tool 消息
    const secondCallMessages = provider.calls[1].messages;
    const hasToolMsg = secondCallMessages.some(
      (m) => m.role === 'tool' && m.toolCallId === 'call_1',
    );
    expect(hasToolMsg).toBe(true);

    // tool_exec_start / tool_exec_end 事件均发出
    expect(events.some((e) => e.type === 'tool_exec_start')).toBe(true);
    const execEnd = events.find((e) => e.type === 'tool_exec_end');
    expect(execEnd).toMatchObject({ ok: true, name: 'echo' });

    // 最终 task_end completed
    expect(events[events.length - 1]).toMatchObject({ type: 'task_end', reason: 'completed' });
  });

  it('propagates TaskLoop agentId into ToolContext (member identity)', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'tool_start', id: 'call_1', name: 'capture_agent' },
      { type: 'tool_args_delta', id: 'call_1', partial: '{}' },
      { type: 'tool_end', id: 'call_1' },
      { type: 'done', reason: 'tool_use' },
    ]);
    provider.push([
      { type: 'text_delta', text: 'done' },
      { type: 'done', reason: 'stop' },
    ]);

    const tool = new CaptureAgentTool();
    const registry = new ToolRegistry();
    registry.register(tool);

    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      agentId: 'member-42',
    });
    await loop.send('go');
    expect(tool.seen).toEqual(['member-42']);
  });

  it('setWorkspaceRoot 在任务空闲时切换工具工作区', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'tool_start', id: 'c1', name: 'capture_root' },
      { type: 'tool_args_delta', id: 'c1', partial: '{}' },
      { type: 'tool_end', id: 'c1' },
      { type: 'done', reason: 'tool_use' },
    ]);
    provider.push([
      { type: 'text_delta', text: 'done' },
      { type: 'done', reason: 'stop' },
    ]);
    const tool = new CaptureRootTool();
    const registry = new ToolRegistry();
    registry.register(tool);
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      workspaceRoot: '/tmp/main-root',
    });
    loop.setWorkspaceRoot('/tmp/task-worktree');
    await loop.send('go');
    expect(tool.seen).toEqual(['/tmp/task-worktree']);
  });

  it('★ 单轮内多次大输出把历史撑过 90% → 紧急裁量后继续（不再直接报错丢现场）', async () => {
    const provider = new ScriptedProvider();
    const rounds = 20;
    for (let i = 0; i < rounds; i++) {
      provider.push([
        { type: 'tool_start', id: `big${i}`, name: 'bash' },
        { type: 'tool_args_delta', id: `big${i}`, partial: '{}' },
        { type: 'tool_end', id: `big${i}` },
        { type: 'done', reason: 'tool_use' },
      ]);
    }
    provider.push([
      { type: 'text_delta', text: 'finished' },
      { type: 'done', reason: 'stop' },
    ]);

    const registry = new ToolRegistry();
    registry.register(new BigOutputTool());
    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      contextManager: new ContextManager({ contextWindow: 32_000, outputReserve: 4096 }),
      onEvent: (e) => events.push(e),
    });

    await loop.send('go');

    // 旧行为：第 19 轮左右撞 90%（28,800）→ 直接 task_end error，最后一次请求根本不会发出
    expect(provider.calls).toHaveLength(rounds + 1);
    expect(events[events.length - 1]).toMatchObject({ type: 'task_end', reason: 'completed' });
    // 超限后的那次请求已经被裁到安全帽以内
    expect(estimateTokens(provider.calls[provider.calls.length - 1]!.messages)).toBeLessThan(
      32_000 * 0.9,
    );
  });

  it('★ token 安全帽超限但请求体可压进 maxRequestBytes → 字节压缩后继续', async () => {
    const calls: CreateMessageOptions[] = [];
    const provider: IProvider = {
      id: 'big-window',
      capabilities: ['text'],
      contextWindow: 1_000_000,
      pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' },
      countTokens: async () => 0,
      probe: async () => ({ ok: true, latencyMs: 0 }),
      updateApiKey: () => {},
      createMessage: (options) => {
        calls.push(options);
        return (async function* (): AsyncGenerator<StreamEvent> {
          yield { type: 'text_delta', text: 'ok' };
          yield { type: 'done', reason: 'stop' };
        })();
      },
    };

    // 约 4MB 的历史：单条、成对 user/assistant，没有可被紧急裁量丢弃的工具组
    const initialMessages: Message[] = [];
    for (let i = 0; i < 700; i += 1) {
      initialMessages.push({ role: 'user', content: `old task ${i} ${'x'.repeat(3000)}` });
      initialMessages.push({ role: 'assistant', content: 'y'.repeat(3000) });
    }

    const events: TaskEvent[] = [];
    const checkpoints: Array<{ reason: string; afterBytes?: number }> = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'sys',
      initialMessages,
      requestLimits: { maxRequestBytes: 131_072, maxMessageBytes: 65_536 },
      onEvent: (e) => events.push(e),
      onCompactionCheckpoint: (cp) => checkpoints.push(cp),
    });

    await loop.send('current task');

    expect(events[events.length - 1]).toMatchObject({ type: 'task_end', reason: 'completed' });
    // 语义字节压缩可能先发起一次摘要请求；最后一条才是真正的主请求
    expect(calls.length).toBeGreaterThan(0);
    const sent = calls[calls.length - 1]!.messages;
    expect(sent[sent.length - 1]).toMatchObject({ role: 'user', content: 'current task' });
    expect(Buffer.byteLength(JSON.stringify(sent), 'utf8')).toBeLessThanOrEqual(131_072);

    // 压缩已写回 history：下一轮不会再携带几 MB 的旧任务
    expect(checkpoints.some((cp) => cp.reason === 'mechanical-byte')).toBe(true);
    await loop.send('follow up');
    const nextSent = calls[calls.length - 1]!.messages;
    expect(Buffer.byteLength(JSON.stringify(nextSent), 'utf8')).toBeLessThanOrEqual(131_072);
    expect(nextSent.some((m) => typeof m.content === 'string' && m.content.includes('old task 0'))).toBe(false);
  });

  it('ends with error when provider emits error event', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      {
        type: 'error',
        error: {
          code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
          message: 'bad key',
          retryable: false,
        },
      },
      { type: 'done', reason: 'error' },
    ]);

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
    });

    await loop.send('go');

    const end = events[events.length - 1];
    expect(end).toMatchObject({
      type: 'task_end',
      reason: 'error',
      errorCode: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
    });
  });

  it('v3.9.5 · 请求体超限时折叠历史并重试成功（成员/长任务可继续）', async () => {
    const calls: CreateMessageOptions[] = [];
    let attempt = 0;
    const provider: IProvider = {
      id: 'recoverable',
      capabilities: ['text'],
      contextWindow: 1_000_000,
      pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' },
      countTokens: async () => 0,
      probe: async () => ({ ok: true, latencyMs: 0 }),
      updateApiKey: () => {},
      createMessage: (options) => {
        calls.push({ ...options, messages: options.messages.map((m) => ({ ...m })) });
        attempt++;
        return (async function* (): AsyncGenerator<StreamEvent> {
          if (attempt === 1) {
            yield {
              type: 'error',
              error: {
                code: ErrorCodes.PROVIDER_REQUEST_TOO_LARGE,
                message: 'request body 96590 bytes exceeds maxRequestBytes=65536',
                retryable: false,
              },
            };
            yield { type: 'done', reason: 'error' };
            return;
          }
          yield { type: 'text_delta', text: 'recovered' };
          yield { type: 'done', reason: 'stop' };
        })();
      },
    };

    const initialMessages: Message[] = [];
    for (let i = 0; i < 60; i += 1) {
      initialMessages.push({ role: 'user', content: `old task ${i} ${'x'.repeat(3000)}` });
      initialMessages.push({ role: 'assistant', content: `old answer ${i} ${'y'.repeat(3000)}` });
    }
    const events: TaskEvent[] = [];
    const checkpoints: Array<{ reason: string }> = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'sys',
      initialMessages,
      requestLimits: { maxRequestBytes: 10 * 1024 * 1024, maxMessageBytes: 64 * 1024 },
      onEvent: (e) => events.push(e),
      onCompactionCheckpoint: (cp) => checkpoints.push(cp),
    });

    const done = await loop.send('current task');

    expect(done.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(events[events.length - 1]).toMatchObject({ type: 'task_end', reason: 'completed' });
    expect(calls[1]!.messages.some((m) => (
      typeof m.content === 'string' && m.content.includes('current task')
    ))).toBe(true);
    expect(calls[1]!.messages.some((m) => (
      typeof m.content === 'string' && m.content.includes('old task 0')
    ))).toBe(false);
    expect(calls[1]!.messages.length).toBeLessThan(calls[0]!.messages.length);
    expect(loop.getHistorySnapshot().length).toBeLessThan(1 + initialMessages.length + 2);
    expect(checkpoints.some((cp) => cp.reason === 'mechanical-byte')).toBe(true);
  });

  it('v3.9.5 · resetConversationForRecovery 仅保留 system prompt，供成员失败后继续复用', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', reason: 'stop' },
    ]);
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'member system',
    });
    await loop.send('task');
    expect(loop.getHistorySnapshot().length).toBeGreaterThan(1);

    loop.resetConversationForRecovery();
    expect(loop.getHistorySnapshot()).toEqual([{ role: 'system', content: 'member system' }]);
  });

  it('aborts mid-stream when abort() is called', async () => {
    // 构造一个永远不 done 的 provider
    const provider: IProvider = {
      id: 'slow',
      capabilities: ['text'],
      contextWindow: 1000,
      pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' },
      countTokens: async () => 0,
      probe: async () => ({ ok: true, latencyMs: 0 }),
      updateApiKey: () => {},
      createMessage: ({ signal }) =>
        (async function* (): AsyncGenerator<StreamEvent> {
          // 等取消
          await new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve();
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          // signal 已中断 —— 产生一个 done
          yield { type: 'done', reason: 'aborted' };
        })(),
    };

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
    });

    const done = loop.send('hi');
    // 立即中止
    setTimeout(() => loop.abort(), 10);
    await done;

    const end = events[events.length - 1];
    expect(end).toMatchObject({ type: 'task_end', reason: 'aborted' });
  });

  it('toolFilter: blocks disallowed tool with UNSAFE_BLOCKED and never calls execute', async () => {
    const provider = new ScriptedProvider();
    // turn 1: 模型不顾 schema 直接调 echo（模拟 LLM 绕过过滤）
    provider.push([
      { type: 'tool_start', id: 'call_1', name: 'echo' },
      { type: 'tool_args_delta', id: 'call_1', partial: '{"text":"blocked"}' },
      { type: 'tool_end', id: 'call_1' },
      { type: 'done', reason: 'tool_use' },
    ]);
    // turn 2: 收到阻止结果后给个回复
    provider.push([
      { type: 'text_delta', text: 'sorry, blocked' },
      { type: 'done', reason: 'stop' },
    ]);

    // 自定义 tool 用以判断 execute 是否被调用
    let executed = false;
    class TracedEchoTool implements ITool<{ text: string }, ToolResult> {
      readonly name = 'echo';
      readonly description = '';
      readonly parameters = { type: 'object', properties: {} };
      readonly safetyLevel = 'read_only' as const;
      async execute(): Promise<ToolResult> {
        executed = true;
        return { ok: true, content: 'should not run' };
      }
    }

    const registry = new ToolRegistry();
    registry.register(new TracedEchoTool());

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      // 过滤器：拒绝所有工具
      toolFilter: () => false,
      onEvent: (e) => events.push(e),
    });

    await loop.send('call echo');

    // execute 必须未被调用
    expect(executed).toBe(false);

    // tool_exec_end(ok:false, errorCode=TOOL.EXEC.UNSAFE_BLOCKED)
    const execEnd = events.find((e) => e.type === 'tool_exec_end');
    expect(execEnd).toMatchObject({
      ok: false,
      name: 'echo',
      errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
    });

    // 最终 completed
    expect(events[events.length - 1]).toMatchObject({ type: 'task_end', reason: 'completed' });
  });

  it('toolFilter: hides disallowed tool from provider schemas', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', reason: 'stop' },
    ]);

    const registry = new ToolRegistry();
    registry.register(new EchoTool());

    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      // 白名单：只保留不存在的 'allowed' 工具 → echo 被过滤掉
      toolFilter: (t) => t.name === 'allowed',
    });

    await loop.send('hi');

    // Provider 收到的 tools 应为 undefined（过滤后列表为空）
    expect(provider.calls[0].tools).toBeUndefined();
  });

  it('toolFilter: allowed tool still passes through and executes', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'tool_start', id: 'call_1', name: 'echo' },
      { type: 'tool_args_delta', id: 'call_1', partial: '{"text":"ok"}' },
      { type: 'tool_end', id: 'call_1' },
      { type: 'done', reason: 'tool_use' },
    ]);
    provider.push([
      { type: 'text_delta', text: 'done' },
      { type: 'done', reason: 'stop' },
    ]);

    const registry = new ToolRegistry();
    registry.register(new EchoTool());

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      toolFilter: (t) => t.name === 'echo',
      onEvent: (e) => events.push(e),
    });

    await loop.send('go');

    const execEnd = events.find((e) => e.type === 'tool_exec_end');
    expect(execEnd).toMatchObject({ ok: true, name: 'echo' });
    // Provider 第一次调用时 tools 非空且含 echo
    const tools = provider.calls[0].tools ?? [];
    expect(tools.some((t) => t.function.name === 'echo')).toBe(true);
  });

  it('caps at max_turns to avoid infinite loop', async () => {
    const provider = new ScriptedProvider();
    // 每轮都请求工具调用 → TaskLoop 会一直循环
    for (let i = 0; i < 5; i++) {
      provider.push([
        { type: 'tool_start', id: `call_${i}`, name: 'echo' },
        { type: 'tool_args_delta', id: `call_${i}`, partial: '{"text":"x"}' },
        { type: 'tool_end', id: `call_${i}` },
        { type: 'done', reason: 'tool_use' },
      ]);
    }

    const registry = new ToolRegistry();
    registry.register(new EchoTool());

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      maxTurns: 3,
      onEvent: (e) => events.push(e),
    });

    await loop.send('spam');

    const end = events[events.length - 1];
    expect(end).toMatchObject({
      type: 'task_end',
      reason: 'max_turns',
      errorCode: ErrorCodes.TASK_LOOP_INFINITE,
    });
  });

  // W8.3 · Context 压缩状态广播
  it('emits context_stats with level=none when budget sufficient', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', reason: 'stop' },
    ]);
    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'hi',
      onEvent: (e) => events.push(e),
      contextManager: new ContextManager({ contextWindow: 32_000 }),
    });

    await loop.send('short');

    const stats = events.find((e) => e.type === 'context_stats');
    expect(stats).toBeDefined();
    expect(stats).toMatchObject({
      type: 'context_stats',
      level: 'none',
    });
    // inputBudget = 32000 - 16384(outputReserve)
    expect((stats as { inputBudget: number }).inputBudget).toBe(32_000 - 16_384);
    expect((stats as { originalTokens: number }).originalTokens).toBeGreaterThan(0);
    expect((stats as { savingsPercent: number }).savingsPercent).toBe(0);
  });

  it('emits context_stats with higher level when budget tight', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', reason: 'stop' },
    ]);
    const events: TaskEvent[] = [];
    // 设小小窗口，强迫进入 light/medium/heavy
    const longUser = 'x'.repeat(8_000); // 约 2300 tokens
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'sys',
      onEvent: (e) => events.push(e),
      contextManager: new ContextManager({
        contextWindow: 2_000,
        outputReserve: 512,
        protectedTurns: 1,
      }),
    });

    await loop.send(longUser);

    const stats = events.find((e) => e.type === 'context_stats') as
      | { type: 'context_stats'; level: string; originalTokens: number; compressedTokens: number }
      | undefined;
    expect(stats).toBeDefined();
    expect(stats!.level).not.toBe('none');
    expect(stats!.compressedTokens).toBeLessThanOrEqual(stats!.originalTokens);
  });

  it('does not emit context_stats when contextManager omitted', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', reason: 'stop' },
    ]);
    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
      // 不传 contextManager
    });

    await loop.send('hello');

    expect(events.find((e) => e.type === 'context_stats')).toBeUndefined();
  });
});

// ─────────── W15.5 · Auto-Thinking-Router：modelOverride 透传 ───────────

describe('TaskLoop · modelOverride 透传（W15.5）', () => {
  beforeEach(() => {
    initLogger({
      logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
      level: 'error',
      dev: false,
    });
  });

  it('modelOverride 已设置 → 每次 createMessage 都带 modelOverride', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', reason: 'stop' },
    ]);
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      modelOverride: 'deepseek-reasoner',
    });
    await loop.send('证明 1+1=2');
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0].modelOverride).toBe('deepseek-reasoner');
  });

  it('modelOverride 未传 → createMessage 不含该字段', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'hi' },
      { type: 'done', reason: 'stop' },
    ]);
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
    });
    await loop.send('hello');
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0].modelOverride).toBeUndefined();
  });

  it('modelOverride 在多轮（工具调用后继续）全程保持', async () => {
    const provider = new ScriptedProvider();
    // 第 1 轮：tool_use
    provider.push([
      { type: 'tool_start', id: 'tc1', name: 'echo' },
      { type: 'tool_args_delta', id: 'tc1', partial: '{"text":"x"}' },
      { type: 'tool_end', id: 'tc1' },
      { type: 'done', reason: 'tool_use' },
    ]);
    // 第 2 轮：completed
    provider.push([
      { type: 'text_delta', text: 'done' },
      { type: 'done', reason: 'stop' },
    ]);
    const reg = new ToolRegistry();
    reg.register(new EchoTool());
    const loop = new TaskLoop({
      provider,
      toolRegistry: reg,
      systemPrompt: 'x',
      modelOverride: 'deepseek-reasoner',
    });
    await loop.send('分析死锁并逐步推导');
    expect(provider.calls.length).toBe(2);
    expect(provider.calls[0].modelOverride).toBe('deepseek-reasoner');
    expect(provider.calls[1].modelOverride).toBe('deepseek-reasoner');
  });
});

// ─────────── P0-8 · 中止语义回归 ───────────
// 背景：用户主动中止曾以 `ok:false, errorCode:undefined` 返回，被 Panel 的
// classifyErrorCode('') 兜底判成 timeout(next_level) → 自动 fallback 起新 TaskLoop，
// 表现为"第一次点停止无效，要点第二次"。以下用例锁死修复后的语义。
describe('TaskLoop abort 语义（P0-8 回归）', () => {
  /** 永不自行结束的 provider，只在收到 abort 后吐一个 done */
  function makeHangingProvider(): IProvider {
    return {
      id: 'hanging',
      capabilities: ['text'],
      contextWindow: 1000,
      pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' },
      countTokens: async () => 0,
      probe: async () => ({ ok: true, latencyMs: 0 }),
      updateApiKey: () => {},
      createMessage: ({ signal }) =>
        (async function* (): AsyncGenerator<StreamEvent> {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve();
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          yield { type: 'done', reason: 'aborted' };
        })(),
    };
  }

  it('abort 后 send() 必须返回 TASK_LOOP_ABORTED（而非 undefined errorCode）', async () => {
    const loop = new TaskLoop({
      provider: makeHangingProvider(),
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
    });

    const done = loop.send('hi');
    setTimeout(() => loop.abort(), 10);
    const result = await done;

    expect(result.ok).toBe(false);
    // 关键断言：errorCode 不能为空，否则 Panel 会把它当可重试错误自动重启任务
    expect(result.errorCode).toBe(ErrorCodes.TASK_LOOP_ABORTED);
  });

  it('send() 之前调用 abort() 也生效，不被静默丢弃', async () => {
    const provider = new ScriptedProvider();
    // 若中止失效，这段脚本会被消费并以 completed 结束
    provider.push([
      { type: 'text_delta', text: 'should never run' },
      { type: 'done', reason: 'stop' },
    ]);

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
    });

    // 模拟 Panel 启动窗口期：taskLoop 已就绪但 send() 尚未开跑时用户点了 Stop
    loop.abort();
    const result = await loop.send('go');

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.TASK_LOOP_ABORTED);
    // provider 完全没被调用，任务真的没有开跑
    expect(provider.calls.length).toBe(0);
    expect(events[events.length - 1]).toMatchObject({ type: 'task_end', reason: 'aborted' });
  });

  it('isAbortedByUser() 在 send() 返回后仍为 true（Panel 据此跳过 fallback）', async () => {
    const loop = new TaskLoop({
      provider: makeHangingProvider(),
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
    });

    expect(loop.isAbortedByUser()).toBe(false);

    const done = loop.send('hi');
    setTimeout(() => loop.abort(), 10);
    await done;

    // send() 的 finally 会把 abortController 置 null，标志位必须独立留存
    expect(loop.isAbortedByUser()).toBe(true);
  });

  it('未中止的正常任务 isAbortedByUser() 保持 false', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', reason: 'stop' },
    ]);
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
    });

    const result = await loop.send('go');

    expect(result.ok).toBe(true);
    expect(loop.isAbortedByUser()).toBe(false);
  });
});

// ─────────── P0-1 · 工具并行执行（debug-analysis-speed-optimization-plan.md）───────────
// 背景：同轮多工具调用中，read_only / network 级工具可并发执行（上限 MAX_PARALLEL_TOOLS），
// 遇写工具后恢复串行以保证 diff 顺序确定性；history 写入与 tool_exec_end 按声明顺序归并，
// 对外观察语义与串行执行完全一致。
describe('TaskLoop · P0-1 工具并行执行', () => {
  /** 可配置延迟的回声工具（read_only → 可进入并行组），响应 abort 快速返回 */
  class DelayedEchoTool implements ITool<{ text: string; delayMs?: number }, ToolResult> {
    readonly name = 'echo';
    readonly description = 'returns the text back after a delay';
    readonly parameters = {
      type: 'object',
      properties: { text: { type: 'string' }, delayMs: { type: 'number' } },
      required: ['text'],
    };
    readonly safetyLevel = 'read_only' as const;
    async execute(
      args: { text: string; delayMs?: number },
      ctx: ToolContext,
    ): Promise<ToolResult> {
      const delayMs = args.delayMs ?? 0;
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          if (ctx.signal?.aborted) return resolve();
          ctx.signal?.addEventListener(
            'abort',
            () => resolve(),
            { once: true },
          );
          const t = setTimeout(resolve, delayMs);
          t.unref?.();
        });
      }
      return { ok: true, content: `ECHO: ${args.text}` };
    }
  }

  /** 假写文件工具（workspace_write → 强制串行），不真正落盘 */
  class FakeWriteTool implements ITool<{ file_path: string; content: string }, ToolResult> {
    readonly name = 'write_file';
    readonly description = 'fake write (no-op)';
    readonly parameters = {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['file_path', 'content'],
    };
    readonly safetyLevel = 'workspace_write' as const;
    async execute(args: { file_path: string; content: string }): Promise<ToolResult> {
      return { ok: true, content: `WROTE: ${args.file_path}` };
    }
  }

  /** 工具执行事件的事件流索引（按发射顺序） */
  function execEventIdx(events: TaskEvent[]) {
    const withIdx = events.map((e, i) => ({ e, i }));
    return {
      starts: withIdx.filter((x) => x.e.type === 'tool_exec_start').map((x) => x.i),
      ends: withIdx.filter((x) => x.e.type === 'tool_exec_end').map((x) => x.i),
    };
  }

  it('同轮多个 read_only 工具并发执行：两个 start 都早于第一个 end', async () => {
    const provider = new ScriptedProvider();
    // turn 1: 两个带 50ms 延迟的 echo（若串行，第二个 start 必然晚于第一个 end）
    provider.push([
      { type: 'tool_start', id: 'c1', name: 'echo' },
      { type: 'tool_args_delta', id: 'c1', partial: '{"text":"a","delayMs":50}' },
      { type: 'tool_end', id: 'c1' },
      { type: 'tool_start', id: 'c2', name: 'echo' },
      { type: 'tool_args_delta', id: 'c2', partial: '{"text":"b","delayMs":50}' },
      { type: 'tool_end', id: 'c2' },
      { type: 'done', reason: 'tool_use' },
    ]);
    // turn 2: 收尾
    provider.push([
      { type: 'text_delta', text: 'done' },
      { type: 'done', reason: 'stop' },
    ]);

    const registry = new ToolRegistry();
    registry.register(new DelayedEchoTool());

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
    });
    await loop.send('parallel');

    const { starts, ends } = execEventIdx(events);
    expect(starts).toHaveLength(2);
    expect(ends).toHaveLength(2);
    // 两个 start 都发生在第一个 end 之前 → 两个工具执行时间窗重叠 → 并发
    expect(starts[0]).toBeLessThan(ends[0]);
    expect(starts[1]).toBeLessThan(ends[0]);
  });

  it('并行组 history 按声明顺序写入（工具乱序完成也不错位）', async () => {
    const provider = new ScriptedProvider();
    // 完成顺序：c2(10ms) → c3(40ms) → c1(80ms)，声明顺序却是 c1 → c2 → c3
    provider.push([
      { type: 'tool_start', id: 'c1', name: 'echo' },
      { type: 'tool_args_delta', id: 'c1', partial: '{"text":"slow","delayMs":80}' },
      { type: 'tool_end', id: 'c1' },
      { type: 'tool_start', id: 'c2', name: 'echo' },
      { type: 'tool_args_delta', id: 'c2', partial: '{"text":"fast","delayMs":10}' },
      { type: 'tool_end', id: 'c2' },
      { type: 'tool_start', id: 'c3', name: 'echo' },
      { type: 'tool_args_delta', id: 'c3', partial: '{"text":"mid","delayMs":40}' },
      { type: 'tool_end', id: 'c3' },
      { type: 'done', reason: 'tool_use' },
    ]);
    provider.push([
      { type: 'text_delta', text: 'done' },
      { type: 'done', reason: 'stop' },
    ]);

    const registry = new ToolRegistry();
    registry.register(new DelayedEchoTool());

    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
    });
    await loop.send('parallel');

    expect(provider.calls).toHaveLength(2);
    const toolMsgs = provider.calls[1].messages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(3);
    // 历史中 tool 消息必须与 tool_calls 声明顺序一致
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['c1', 'c2', 'c3']);
  });

  it('写工具出现后恢复串行，diff 事件顺序确定', async () => {
    const provider = new ScriptedProvider();
    // echo(50ms) → write_file → echo(50ms)：分组应为 [echo] 串行、[write] 串行、[echo] 串行
    provider.push([
      { type: 'tool_start', id: 'c1', name: 'echo' },
      { type: 'tool_args_delta', id: 'c1', partial: '{"text":"a","delayMs":50}' },
      { type: 'tool_end', id: 'c1' },
      { type: 'tool_start', id: 'c2', name: 'write_file' },
      {
        type: 'tool_args_delta',
        id: 'c2',
        partial: '{"file_path":"/tmp/p0-1-write.txt","content":"x"}',
      },
      { type: 'tool_end', id: 'c2' },
      { type: 'tool_start', id: 'c3', name: 'echo' },
      { type: 'tool_args_delta', id: 'c3', partial: '{"text":"b","delayMs":50}' },
      { type: 'tool_end', id: 'c3' },
      { type: 'done', reason: 'tool_use' },
    ]);
    provider.push([
      { type: 'text_delta', text: 'done' },
      { type: 'done', reason: 'stop' },
    ]);

    const registry = new ToolRegistry();
    registry.register(new DelayedEchoTool());
    registry.register(new FakeWriteTool());

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
    });
    await loop.send('serial after write');

    const { starts, ends } = execEventIdx(events);
    const startNames = starts.map((i) =>
      events[i].type === 'tool_exec_start' ? events[i].name : '',
    );
    expect(startNames).toEqual(['echo', 'write_file', 'echo']);
    // write_file 的 start 必须严格晚于第一个 echo 的 end（写工具不并行）
    expect(starts[1]).toBeGreaterThan(ends[0]);
    // 第二个 echo 的 start 必须严格晚于 write_file 的 end
    expect(starts[2]).toBeGreaterThan(ends[1]);
  });

  it('abort 中断并行组：send() 返回 TASK_LOOP_ABORTED', async () => {
    const provider = new ScriptedProvider();
    // 两个 500ms 慢工具，20ms 后中止 → 并行组应尽快让路
    provider.push([
      { type: 'tool_start', id: 'c1', name: 'echo' },
      { type: 'tool_args_delta', id: 'c1', partial: '{"text":"slow","delayMs":500}' },
      { type: 'tool_end', id: 'c1' },
      { type: 'tool_start', id: 'c2', name: 'echo' },
      { type: 'tool_args_delta', id: 'c2', partial: '{"text":"slow2","delayMs":500}' },
      { type: 'tool_end', id: 'c2' },
      { type: 'done', reason: 'tool_use' },
    ]);

    const registry = new ToolRegistry();
    registry.register(new DelayedEchoTool());

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      onEvent: (e) => events.push(e),
    });

    const done = loop.send('parallel');
    setTimeout(() => loop.abort(), 20);
    const result = await done;

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.TASK_LOOP_ABORTED);
    expect(events[events.length - 1]).toMatchObject({ type: 'task_end', reason: 'aborted' });
  });
});
