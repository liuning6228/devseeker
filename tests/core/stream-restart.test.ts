/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * tests/core/stream-restart.test.ts
 *
 * M6-0 · D-01 白盒用例：流式重试重放的撤销语义（`stream_restart`）。
 *
 * 覆盖：
 * 1. Provider 侧：已交付部分内容后断流重试 → 重发前发出 `stream_restart`（attempt 正确）
 * 2. Provider 侧：HTTP 层失败（从未交付内容）→ 不发 `stream_restart`（不制造噪音）
 * 3. Provider 侧：非流式兜底前同样撤销上一轮
 * 4. TaskLoop 侧：收到 `stream_restart` 后清空文本/推理/工具累积，历史无重复、工具不执行
 * 5. StreamingFileWriter：`discardPartialWrites()` 删除临时文件并复位状态
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─────────── 退避拦截：让重试立即发生（其余 export 保留真实实现）───────────
vi.mock('../../src/core/retry/backoff.js', async (orig) => {
  const real = await orig<typeof import('../../src/core/retry/backoff.js')>();
  return { ...real, computeBackoff: vi.fn(() => 1) };
});

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpenAIProvider } from '../../src/providers/openai.js';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry } from '../../src/core/tools/index.js';
import { StreamingFileWriter } from '../../src/core/tools/streaming-file-writer.js';
import { initLogger } from '../../src/infra/logger.js';
import { makeTempDir } from '../helpers/tmp.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ─────────── 辅助 ───────────

function sseOk(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/**
 * 吐完给定帧后让连接报错（模拟 SSE 中途断开）。
 * `pull` 只在队列被消费空后才被调用 → 保证已入队的内容先被消费端看到。
 */
function sseThenBreak(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
    },
    pull(controller) {
      controller.error(new Error('ECONNRESET'));
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function textResponse(status: number, text: string): Response {
  return new Response(text, { status });
}

function textFrame(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n`;
}

async function drain(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  private readonly scripts: StreamEvent[][] = [];
  public calls: CreateMessageOptions[] = [];

  push(events: StreamEvent[]): void {
    this.scripts.push(events);
  }

  createMessage(options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    this.calls.push(options);
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }

  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }

  updateApiKey(): void {
    // 测试 provider 不维护 key 池
  }

  async countTokens(): Promise<number> {
    return 0;
  }
}

// ─────────── 1~3. Provider 侧：发不发 stream_restart ───────────

describe('Provider · stream_restart 契约（M6-0 / D-01）', () => {
  it('已交付部分文本后断流重试 → 重发前发出 stream_restart（attempt=1）', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sseThenBreak([textFrame('he')]))
      .mockResolvedValueOnce(sseOk([textFrame('hello'), 'data: [DONE]\n\n']));
    vi.stubGlobal('fetch', fetchMock);

    const p = new OpenAIProvider({ apiKey: 'sk-x' });
    const events = await drain(p.createMessage({ messages: [{ role: 'user', content: 'q' }] }));

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const restartIdx = events.findIndex((e) => e.type === 'stream_restart');
    expect(restartIdx).toBeGreaterThan(0);
    expect(events[restartIdx]).toEqual({ type: 'stream_restart', attempt: 1 });

    // 撤销点之前只有第一轮的半截内容，之后才是完整内容
    expect(events.slice(0, restartIdx)).toEqual([{ type: 'text_delta', text: 'he' }]);
    expect(events.slice(restartIdx + 1).filter((e) => e.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: 'hello' },
    ]);
    expect(events[events.length - 1]).toEqual({ type: 'done', reason: 'stop' });
  });

  it('HTTP 层失败（从未交付内容）→ 不发 stream_restart', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(textResponse(500, 'boom'))
      .mockResolvedValueOnce(sseOk([textFrame('ok'), 'data: [DONE]\n\n']));
    vi.stubGlobal('fetch', fetchMock);

    const p = new OpenAIProvider({ apiKey: 'sk-x' });
    const events = await drain(p.createMessage({ messages: [{ role: 'user', content: 'q' }] }));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.type === 'stream_restart')).toBe(false);
    expect(events.filter((e) => e.type === 'text_delta')).toEqual([{ type: 'text_delta', text: 'ok' }]);
  });

  it('非流式兜底前撤销上一轮（重试全断流 → 兜底重吐整段）', async () => {
    const nonStreaming = new Response(
      JSON.stringify({
        choices: [{ message: { content: 'fallback ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    // 前 6 次：次次交付半截后断流（STREAM_BROKEN attempts=5 → 6 次流式请求）
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls <= 6) return sseThenBreak([textFrame('h')]);
      return nonStreaming;
    });
    vi.stubGlobal('fetch', fetchMock);

    const p = new OpenAIProvider({ apiKey: 'sk-x' });
    const events = await drain(p.createMessage({ messages: [{ role: 'user', content: 'q' }] }));

    const restarts = events.filter((e) => e.type === 'stream_restart');
    // 每次重发前都撤销一次（第 1 次请求前无内容可撤销）
    expect(restarts.length).toBe(6);
    // 最后一个撤销点必须紧邻兜底正文之前
    const lastRestartIdx = events.map((e) => e.type).lastIndexOf('stream_restart');
    expect(events[lastRestartIdx + 1]).toEqual({ type: 'text_delta', text: 'fallback ok' });
    expect(events[events.length - 1]).toEqual({ type: 'done', reason: 'stop' });
  });
});

// ─────────── 4. 消费端：TaskLoop 丢弃累积 ───────────

describe('TaskLoop · stream_restart 消费侧（M6-0 / D-01）', () => {
  it('清空文本与工具累积 → 历史无重复内容、被撤销的工具不执行', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'text_delta', text: 'Hel' },
      { type: 'tool_start', id: 'call_1', name: 'echo' },
      { type: 'tool_args_delta', id: 'call_1', partial: '{"text":"x"}' },
      { type: 'tool_end', id: 'call_1' },
      { type: 'stream_restart', attempt: 1 },
      { type: 'text_delta', text: 'Hello World' },
      { type: 'done', reason: 'stop' },
    ]);

    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'you are helpful',
    });

    const result = await loop.send('hi');
    expect(result.ok).toBe(true);

    // 只请求了一轮：被撤销的工具调用不应进入执行阶段
    expect(provider.calls).toHaveLength(1);

    const history = loop.getHistorySnapshot();
    expect(history[2]).toMatchObject({ role: 'assistant', content: 'Hello World' });
    expect((history[2] as { toolCalls?: unknown }).toolCalls).toBeUndefined();
    expect(history.some((m) => m.role === 'tool')).toBe(false);
  });

  it('推理内容同样被撤销（reasoningText 从零重新累积）', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'reasoning_delta', text: '想一下' },
      { type: 'stream_restart', attempt: 1 },
      { type: 'reasoning_delta', text: '重新想' },
      { type: 'text_delta', text: 'done' },
      { type: 'done', reason: 'stop' },
    ]);

    const loop = new TaskLoop({
      provider,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'you are helpful',
    });
    await loop.send('hi');

    const assistant = loop.getHistorySnapshot()[2] as { reasoningContent?: string; content: string };
    expect(assistant.reasoningContent).toBe('重新想');
    expect(assistant.content).toBe('done');
  });
});

// ─────────── 5. StreamingFileWriter：丢弃部分稿 ───────────

describe('StreamingFileWriter · discardPartialWrites（M6-0 / D-01）', () => {
  it('删除临时文件并复位状态（重试重新交付完整内容）', async () => {
    const root = await makeTempDir('ds-stream-restart-');
    const writer = new StreamingFileWriter(root);
    await writer.onToolStart('call_1', 'write_file');
    await writer.onToolArgsDelta('call_1', '{"file_path":"a.txt","content":"hello"}');

    const tmpPath = writer.getTmpFilePath('call_1');
    expect(tmpPath).toBeTruthy();
    await expect(fs.access(tmpPath as string)).resolves.toBeUndefined();

    await writer.discardPartialWrites();

    expect(writer.getTmpFilePath('call_1')).toBeUndefined();
    expect(writer.getTargetFilePath('call_1')).toBeUndefined();
    await expect(fs.access(tmpPath as string)).rejects.toThrow();
  });

  it('无活跃写入时是安全空操作', async () => {
    const writer = new StreamingFileWriter(await makeTempDir('ds-stream-restart-'));
    await expect(writer.discardPartialWrites()).resolves.toBeUndefined();
  });
});
