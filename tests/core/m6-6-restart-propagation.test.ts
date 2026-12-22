/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M6-6 白盒回归 · 补全评审 N-01 / V-01
 *
 * N-01：`stream_restart` 撤销协议此前只落在 TaskLoop 内部累积上，旁路与直接消费者
 * 仍把作废内容拼进来。本用例逐点覆盖：
 * 1. TaskLoop 必须把撤销**广播**成 TaskEvent（webview / 子代理 / 工具卡才有机会清空）
 * 2. 语义压缩取到的是**新的**摘要，不是作废的那一份
 * 3. webview reducer：清空 fallback 正文 / 推理 / 本轮工具卡
 * 4. StreamController.reset：清 DOM 与 buffer，但保留锚点
 * 5. 子代理事件桥：丢弃缓冲并通知卡片清空 textTail
 * 6. PDF 批量翻译：重试后只保留新一批译文
 * V-01：WorkerEmbedder 的 `worker.send()` 同步抛错后必须清理 pending 与定时器
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as os from 'node:os';
import * as path from 'node:path';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry } from '../../src/core/tools/index.js';
import { compactWithSummary, summarizeMessagesWithProvider } from '../../src/core/context/manager.js';
import { createSubagentEventBridge } from '../../src/core/subagent/event-bridge.js';
import { StreamController } from '../../webview-ui/src/stream/StreamController.js';
import { reducer, initialState } from '../../webview-ui/src/state/reducer.js';
import { initLogger } from '../../src/infra/logger.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import type { Message } from '../../src/providers/types.js';
import type { MessageTurn } from '../../src/core/context/manager.js';
import type { TaskEvent } from '../../src/shared/protocol.js';
import type { AppState } from '../../webview-ui/src/state/reducer.js';

// ─────────── WorkerEmbedder 的 fork 桩（V-01）───────────

const forkState = vi.hoisted(() => ({ sendThrows: false, sent: [] as Array<{ type: string }> }));

vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  const { EventEmitter: EE } = await import('node:events');
  const { PassThrough: PT } = await import('node:stream');

  class FakeChild extends EE {
    stdout = new PT();
    stderr = new PT();
    stdin = new PT();
    killed = false;
    connected = true;
    send(msg: { type: string }, cb?: (err: Error | null) => void): boolean {
      if (forkState.sendThrows) throw new Error('ERR_IPC_CHANNEL_CLOSED');
      forkState.sent.push(msg);
      if (msg.type === 'init') {
        setImmediate(() => this.emit('message', { type: 'ready', dimension: 8, modelId: 'fake-model' }));
      }
      cb?.(null);
      return true;
    }
    kill(): boolean {
      this.killed = true;
      this.emit('exit', 0, null);
      return true;
    }
    disconnect(): void {
      this.connected = false;
    }
  }

  return { ...real, fork: () => new FakeChild() as unknown as ReturnType<typeof real.fork> };
});

beforeEach(() => {
  initLogger({ logDir: path.join(os.tmpdir(), 'devseeker-test-logs'), level: 'error', dev: false });
  forkState.sendThrows = false;
  forkState.sent = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─────────── 通用 Provider 桩 ───────────

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  constructor(private readonly scripts: StreamEvent[][]) {}

  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }

  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }
  updateApiKey(): void {
    /* 测试桩 */
  }
  async countTokens(): Promise<number> {
    return 0;
  }
}

// ─────────── 1. TaskLoop 广播 ───────────

describe('N-01 · TaskLoop 必须广播 stream_restart', () => {
  it('重试撤销 → TaskEvent 顺序为「旧正文 → stream_restart → 新正文」', async () => {
    const provider = new ScriptedProvider([
      [
        { type: 'text_delta', text: 'Hel' },
        { type: 'stream_restart', attempt: 1 },
        { type: 'text_delta', text: 'Hello World' },
        { type: 'done', reason: 'stop' },
      ],
    ]);
    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'you are helpful',
      onEvent: (ev) => events.push(ev),
    });

    await loop.send('hi');

    const kinds = events.map((e) => e.type);
    const restartIdx = kinds.indexOf('stream_restart');
    expect(restartIdx).toBeGreaterThan(0);
    expect(events[restartIdx]).toEqual({ type: 'stream_restart', taskId: expect.any(String), attempt: 1 });
    // 撤销点之前只允许出现旧正文
    expect(events.slice(0, restartIdx).filter((e) => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', taskId: expect.any(String), text: 'Hel' },
    ]);
    // 撤销点之后是新正文
    expect(events.slice(restartIdx + 1).filter((e) => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', taskId: expect.any(String), text: 'Hello World' },
    ]);
  });
});

// ─────────── 2. 语义压缩 ───────────

describe('N-01 · 语义压缩只能采用重试后的摘要', () => {
  it('OLD → stream_restart → NEW 时返回 NEW', async () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
      { role: 'user', content: '新问题' },
      { role: 'assistant', content: '新回答' },
    ];
    const turns: MessageTurn[] = [
      { startIdx: 1, count: 2 },
      { startIdx: 3, count: 2 },
    ];
    const oldXml = '<compacted_turns>OLD</compacted_turns>';
    const newXml = '<compacted_turns>NEW</compacted_turns>';
    const provider = {
      createMessage: () =>
        (async function* () {
          yield { type: 'text_delta', text: oldXml };
          yield { type: 'stream_restart' };
          yield { type: 'text_delta', text: newXml };
        })(),
    };

    const out = await compactWithSummary({
      messages,
      turns,
      compactableTurnCount: 1,
      protectedCount: 1,
      provider,
    });

    expect(out).not.toBeNull();
    expect(out![1].content).toBe(newXml);
  });
});

describe('语义摘要调用可靠性', () => {
  it('带上 system prompt 和 maxTokens，并返回 usage', async () => {
    let captured: {
      messages: Array<{ role: string; content: unknown }>;
      maxTokens?: number;
    } | undefined;
    const provider = {
      id: 'test-provider',
      createMessage: (opts: {
        messages: Array<{ role: string; content: unknown }>;
        maxTokens?: number;
      }) => {
        captured = opts;
        return (async function* () {
          yield { type: 'text_delta', text: '<compacted_turns>摘要</compacted_turns>' };
          yield { type: 'usage', promptTokens: 100, completionTokens: 20, cachedTokens: 30 };
          yield { type: 'done', reason: 'stop' };
        })();
      },
    };

    const result = await summarizeMessagesWithProvider({
      messages: [{ role: 'user', content: '旧任务' }],
      provider,
      systemPrompt: '你是编码助手',
      maxTokens: 1234,
    });

    expect(captured?.messages[0]).toMatchObject({ role: 'system', content: '你是编码助手' });
    expect(captured?.maxTokens).toBe(1234);
    expect(result).toMatchObject({
      summary: '<compacted_turns>摘要</compacted_turns>',
      providerId: 'test-provider',
      usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 30 },
    });
  });

  it('摘要被 max-tokens 截断时丢弃并上报错误', async () => {
    const errors: unknown[] = [];
    const provider = {
      createMessage: () => (async function* () {
        yield { type: 'text_delta', text: '<compacted_turns>半截' };
        yield { type: 'done', reason: 'length' };
      })(),
    };
    const result = await summarizeMessagesWithProvider({
      messages: [{ role: 'user', content: '旧任务' }],
      provider,
      onError: (err) => errors.push(err),
    });
    expect(result).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it('压缩切点会切断 tool pairing 时拒绝语义摘要', async () => {
    const errors: unknown[] = [];
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: '旧任务' },
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [{ id: 'a', name: 'bash', argsRaw: '{}' }],
      },
      { role: 'user' as const, content: '当前任务' },
    ];
    let called = false;
    const provider = {
      createMessage: () => {
        called = true;
        return (async function* () {
          yield { type: 'text_delta', text: '<compacted_turns>不该发生</compacted_turns>' };
        })();
      },
    };
    const out = await compactWithSummary({
      messages,
      turns: [
        { startIdx: 1, count: 2 },
        { startIdx: 3, count: 1 },
      ],
      compactableTurnCount: 1,
      protectedCount: 1,
      provider,
      onError: (err) => errors.push(err),
    });
    expect(out).toBeNull();
    expect(called).toBe(false);
    expect(errors).toHaveLength(1);
  });

  it('摘要超时/中止时不能返回半截摘要', async () => {
    const errors: unknown[] = [];
    const controller = new AbortController();
    controller.abort();
    const provider = {
      createMessage: () => (async function* () {
        yield { type: 'text_delta', text: '<compacted_turns>半截' };
      })(),
    };
    const result = await summarizeMessagesWithProvider({
      messages: [{ role: 'user', content: '旧任务' }],
      provider,
      signal: controller.signal,
      onError: (err) => errors.push(err),
    });
    expect(result).toBeNull();
    expect(errors).toHaveLength(1);
  });
});

// ─────────── 3. webview reducer ───────────

/** 按 App.tsx 的消息投递顺序回放一轮：turn_start → text/reasoning/tool → restart */
function applyEvents(state: AppState, events: TaskEvent[]): AppState {
  return events.reduce((acc, event) => reducer(acc, { type: 'TASK_EVENT', event }), state);
}

describe('N-01 · reducer 撤销本轮 attempt', () => {
  const base: TaskEvent[] = [
    { type: 'task_start', taskId: 't1', userInput: 'hi' },
    { type: 'turn_start', taskId: 't1', turn: 1 },
    { type: 'text_delta', taskId: 't1', text: 'Hel' },
    { type: 'reasoning_delta', taskId: 't1', text: '想一想' },
    { type: 'tool_start', taskId: 't1', toolCallId: 'call_1', name: 'read_file' },
    { type: 'tool_args_delta', taskId: 't1', toolCallId: 'call_1', partial: '{"f":1}' },
  ];

  it('清空 fallback 正文、推理与本轮工具卡，并保留流式锚点 part', () => {
    const before = applyEvents(initialState, base);
    const msg = before.messages[before.messages.length - 1]!;
    expect(msg.parts.some((p) => p.kind === 'tool')).toBe(true);
    expect(msg.reasoning).toBe('想一想');

    const after = reducer(before, {
      type: 'TASK_EVENT',
      event: { type: 'stream_restart', taskId: 't1', attempt: 1 },
    });
    const reset = after.messages[after.messages.length - 1]!;
    expect(reset.parts).toHaveLength(1);
    expect(reset.parts[0]).toMatchObject({ kind: 'text', text: '', isStreaming: true });
    expect(reset.reasoning).toBe('');
    expect(after.toolCallIndex.has('call_1')).toBe(false);
    // 消息条数不变（只在原容器上清空，不新建/删除消息）
    expect(after.messages).toHaveLength(before.messages.length);
  });

  it('撤销后新累积的正文从零开始（不残留旧前缀）', () => {
    const before = applyEvents(initialState, base);
    const after = applyEvents(before, [
      { type: 'stream_restart', taskId: 't1', attempt: 1 },
      { type: 'text_delta', taskId: 't1', text: 'Hello World' },
    ]);
    const last = after.messages[after.messages.length - 1]!;
    const text = last.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
    expect(text).toBe('Hello World');
  });
});

// ─────────── 4. StreamController.reset ───────────

describe('N-01 · StreamController.reset', () => {
  function fakeEl(): HTMLElement & { children: unknown[] } {
    const children: unknown[] = [];
    const el = {
      children,
      firstChild: undefined as unknown,
      hasAttribute: () => children.length > 0,
      setAttribute: () => undefined,
      removeAttribute: () => undefined,
      appendChild: (node: unknown) => {
        children.push(node);
        el.firstChild = children[0];
        return node;
      },
      removeChild: (node: unknown) => {
        const i = children.indexOf(node);
        if (i >= 0) children.splice(i, 1);
        el.firstChild = children[0];
        return node;
      },
      get innerHTML() {
        return '';
      },
    };
    return el as unknown as HTMLElement & { children: unknown[] };
  }

  it('清空已渲染节点与 buffer，但保留会话与 DOM 锚点', () => {
    vi.stubGlobal('document', { createTextNode: (t: string) => ({ text: t }) });
    const c = new StreamController();
    c.register('s1');
    const el = fakeEl();
    c.ref('s1')(el);

    c.append('s1', 'Hel');
    expect(el.children).toHaveLength(1);
    expect(c.getBuffer('s1')).toBe('Hel');

    c.reset('s1');
    expect(el.children).toHaveLength(0);
    expect(c.getBuffer('s1')).toBe('');
    expect(c.activeCount).toBe(1); // 会话仍在：后续 delta 继续写同一锚点

    c.append('s1', 'Hello');
    expect(c.getBuffer('s1')).toBe('Hello');
    expect(el.children).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it('未注册的 streamId 是安全空操作', () => {
    const c = new StreamController();
    expect(() => c.reset('nope')).not.toThrow();
  });
});

// ─────────── 5. 子代理事件桥 ───────────

describe('N-01 · 子代理事件桥丢弃作废正文', () => {
  it('缓冲中的旧正文不吐出，且随后只上报新正文', () => {
    vi.useFakeTimers();
    const out: Array<{ type: string } & Record<string, unknown>> = [];
    const bridge = createSubagentEventBridge({
      taskId: 't1',
      parentToolCallId: 'call_agent',
      agentType: 'Implement',
      description: '改代码',
      emit: (ev) => {
        if (ev.type === 'subagent_event') out.push(ev.progress as never);
      },
    });

    // 旧正文还在 100ms 合并窗口里没吐出去
    bridge.onEvent({ type: 'text_delta', taskId: 't1', text: 'OLD' });
    bridge.onEvent({ type: 'stream_restart', taskId: 't1', attempt: 1 });
    bridge.onEvent({ type: 'text_delta', taskId: 't1', text: 'NEW' });
    vi.advanceTimersByTime(200);

    const kinds = out.map((p) => p.type);
    expect(kinds).toContain('subagent_restart');
    const texts = out.filter((p) => p.type === 'subagent_text').map((p) => p['text']);
    expect(texts).toEqual(['NEW']);
    bridge.dispose();
    vi.useRealTimers();
  });
});

// ─────────── 6. PDF 批量翻译 ───────────

describe('N-01 · PDF 批量翻译只保留重试后的译文', () => {
  it('OLD → stream_restart → NEW：解析结果为 NEW', async () => {
    const { translateBatch } = await import('../../src/core/pdf/pdf-translate.js');
    const provider = new ScriptedProvider([
      [
        { type: 'text_delta', text: '["旧"]' },
        { type: 'stream_restart', attempt: 1 },
        { type: 'text_delta', text: '["新"]' },
        { type: 'done', reason: 'stop' },
      ],
    ]);

    const out = await translateBatch(provider, ['hello'], new AbortController().signal, false);
    expect(out).toEqual(['新']);
  });
});

// ─────────── 7. V-01 ───────────

describe('V-01 · WorkerEmbedder 发送失败清理 pending', () => {
  it('worker.send 同步抛错 → embed 立即拒绝且不残留 pending / 定时器', async () => {
    const { WorkerEmbedder } = await import('../../src/core/index/worker-embedder.js');
    const embedder = await WorkerEmbedder.create({ modelDir: 'm', extensionPath: 'e' });
    const pending = (embedder as unknown as { pendingRequests: Map<string, unknown> }).pendingRequests;

    forkState.sendThrows = true;
    await expect(embedder.embed(['hello'])).rejects.toThrow(/发送失败|IPC_CHANNEL_CLOSED/);
    expect(pending.size).toBe(0);

    embedder.dispose();
  });
});
