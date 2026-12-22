/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-0 白盒回归 · 前缀缓存纪律（Prompt Cache Discipline）
 *
 * 缺陷复现（修复前必失败）：
 * `loop.ts` 的 §8.15.1 每轮把 `<edit_context>` 用 `addSystemSuffix()` 焊进首条 system，
 * 于是**每个含编辑工具的轮次**都改写上行前缀 → Anthropic/OpenAI 的前缀缓存整段失效。
 * bench 实测：多文件重构任务（b03）前缀可复用率只有 48.9%，纯检索任务能到 97%+。
 *
 * 现在的设计不变量（本文件逐条钉住）：
 *   ① system 在任务内逐字节冻结（跨轮全等，且不含 `<edit_context>`）；
 *   ② 动态内容只写进"本轮新产生、尚未发送"的消息尾部 → 上一轮已发送的消息是本轮消息的前缀；
 *   ③ Anthropic 请求体在 system 块与 tools 末元素打 `cache_control`，关闭后退回旧形状；
 *   ④ 端点拒绝缓存形状 → 熔断去断点重发一次；无关 400（上下文超长）不得误熔断；
 *   ⑤ usage 口径：Anthropic 的 `input_tokens` 不含命中部分，必须合并后上报，
 *      否则成本与 `cacheHitRate` 同时失真。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { TaskLoop } from '../../src/core/task/loop.js';
import { MessageHistory } from '../../src/core/task/history.js';
import type { TaskEvent } from '../../src/core/task/events.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Message,
  Pricing,
  ProbeResult,
  StreamEvent,
  ToolSchema,
} from '../../src/providers/types.js';
import { AnthropicProvider, isCacheControlRejection } from '../../src/providers/anthropic.js';
import { extractCachedTokens } from '../../src/providers/stream-parser.js';
import { AgentError, ErrorCodes } from '../../src/core/errors/index.js';
import { initLogger } from '../../src/infra/logger.js';
import { makeTempDir } from '../helpers/tmp.js';

// ─────────── 脚本化 Provider（记录每轮上行请求） ───────────

class RecordingProvider implements IProvider {
  readonly id = 'fake-cache';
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

// ─────────── 编辑工具桩 ───────────

class FakeEditTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly name = 'search_replace';
  readonly description = 'stub edit tool';
  readonly parameters = { type: 'object', properties: {} };
  readonly safetyLevel = 'workspace_write' as const;
  async execute(): Promise<ToolResult> {
    return { ok: true, content: 'edit applied\n' + 'y'.repeat(200) };
  }
}

/** 约 8KB 的 system 桩：按生产量级建模，玩具长度会让"前缀失效"看起来无关痛痒 */
const SYSTEM_STUB = [
  '你是 DevSeeker，一个在 VS Code 内工作的编码代理。',
  Array.from(
    { length: 150 },
    (_, i) => `§${String(i + 1).padStart(3, '0')} 工具纪律：先检索再修改；修改后必须验证。`,
  ).join('\n'),
].join('\n\n');

function textOf(m: Message): string {
  return typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
}

function systemOf(messages: readonly Message[]): string {
  const first = messages[0];
  return first && first.role === 'system' ? textOf(first) : '';
}

function countOccurrences(haystack: string, needle: RegExp): number {
  return (haystack.match(needle) ?? []).length;
}

let logDir = '';

beforeEach(() => {
  logDir = path.join(os.tmpdir(), 'devseeker-m7-logs');
  initLogger({ logDir, level: 'error', dev: false });
  // 与 bench harness 同口径：关闭编辑后 LSP 诊断注入通道（§8.13 走 vscode-bridge，
  // 测试宿主里没有真实 extension host，会让编辑轮直接报错终止）
  process.env.VSCODE_IN_TEST = '1';
});

afterEach(() => {
  delete process.env.VSCODE_IN_TEST;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ─────────── ① ② · loop 侧缓存纪律 ───────────

describe('M7-0 · TaskLoop 前缀缓存纪律', () => {
  it('含编辑轮次的多轮任务：system 跨轮逐字节全等，且不含 <edit_context>', async () => {
    const root = await makeTempDir('m7-cache-');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'date.ts'), 'export function dateFormat() {}\n', 'utf-8');
    await fs.writeFile(path.join(root, 'src', 'report.ts'), 'export const REPORT = 1;\n', 'utf-8');

    const provider = new RecordingProvider();
    provider.push([
      { type: 'tool_start', id: 'c1', name: 'search_replace' },
      { type: 'tool_args_delta', id: 'c1', partial: '{"file_path":"src/date.ts"}' },
      { type: 'tool_end', id: 'c1' },
      { type: 'done', reason: 'tool_use' },
    ]);
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const registry = new ToolRegistry();
    registry.register(new FakeEditTool());

    const events: TaskEvent[] = [];
    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: SYSTEM_STUB,
      workspaceRoot: root,
      // 索引桩返回空命中：edit_context 仍会由同级导出扫描产出（真实文件已在临时目录落盘）
      codebaseIndex: { search: async () => [] },
      onEvent: (e) => events.push(e),
    });
    await loop.send('把 dateFormat 的时区改为本地时区');

    expect(provider.calls.length).toBeGreaterThanOrEqual(2);

    // ① system 逐字节冻结
    const systems = provider.calls.map((c) => systemOf(c.messages ?? []));
    expect(new Set(systems).size).toBe(1);
    expect(systems[0]).toBe(SYSTEM_STUB);
    expect(systems[0]).not.toContain('<edit_context');

    // ② 已发送的消息是下一轮的前缀（动态内容只追加在未发送的新消息上）
    for (let i = 1; i < provider.calls.length; i++) {
      const prev = provider.calls[i - 1]!.messages ?? [];
      const cur = provider.calls[i]!.messages ?? [];
      expect(cur.length).toBeGreaterThanOrEqual(prev.length);
      expect(cur.slice(0, prev.length)).toEqual(prev);
    }

    // 落位：`<edit_context>` 进了历史，但一条都不在 system 里
    const history = loop.getHistorySnapshot();
    const total = countOccurrences(JSON.stringify(history), /<edit_context/g);
    expect(total).toBeGreaterThan(0);
    const inSystem = history.filter(
      (m) => m.role === 'system' && textOf(m).includes('<edit_context'),
    ).length;
    expect(inSystem).toBe(0);
    for (const m of history) {
      if (!textOf(m).includes('<edit_context')) continue;
      // 只能是本轮刚产生的 tool 结果尾部（或退化后的 user），绝不可能是 system
      expect(['tool', 'user']).toContain(m.role);
      if (m.role === 'tool') {
        // 挂在尾部：工具自身的输出在前
        expect(textOf(m).indexOf('<edit_context')).toBeGreaterThan(0);
      }
    }
  });

  it('MessageHistory.appendToLastToolResult：末条不是 tool 结果时返回 false（退化开关可观测）', () => {
    const h = new MessageHistory();
    h.addSystem('sys');
    h.addUser('hi');
    expect(h.appendToLastToolResult('\n\n<edit_context>x</edit_context>')).toBe(false);

    h.addAssistant({
      content: 'let me edit',
      toolCalls: [{ id: 'c1', name: 'search_replace', argsRaw: '{}' }],
    });
    h.addToolResult('c1', 'edit applied');
    expect(h.appendToLastToolResult('\n\n<edit_context>x</edit_context>')).toBe(true);

    const last = h.snapshot()[h.snapshot().length - 1]!;
    expect(last.role).toBe('tool');
    expect(textOf(last)).toMatch(/edit applied[\s\S]*<edit_context>/);
    // 幂等性检查：同一条 appendix 再挂一次会追加（调用方负责每轮只挂一次）
    expect(countOccurrences(textOf(last), /<edit_context/g)).toBe(1);
  });
});

// ─────────── ③ · Anthropic 请求体形状 ───────────

type BodyBuilder = {
  buildRequestBody(options: CreateMessageOptions, model: string): Record<string, unknown>;
};
type Degrader = {
  tryDegradePromptCaching(err: AgentError): boolean;
  isPromptCachingEnabled(): boolean;
  resetPromptCachingSupport(): void;
};

const TOOLS: ToolSchema[] = [
  { type: 'function', function: { name: 'read_file', description: 'r', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'search_replace', description: 's', parameters: { type: 'object', properties: {} } } },
];

function sampleOptions(): CreateMessageOptions {
  return {
    messages: [
      { role: 'system', content: 'frozen system' },
      { role: 'user', content: 'hi' },
    ],
    tools: TOOLS,
  };
}

describe('M7-0 · Anthropic 缓存断点形状', () => {
  it('默认开启：system 为块数组且带断点，tools 末元素带断点', () => {
    const p = new AnthropicProvider({ apiKey: 'sk-ant' }) as AnthropicProvider & BodyBuilder;
    const body = p.buildRequestBody(sampleOptions(), 'claude-sonnet-4');

    expect(body.system).toEqual([
      { type: 'text', text: 'frozen system', cache_control: { type: 'ephemeral' } },
    ]);
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[0]).not.toHaveProperty('cache_control');
    expect(tools[1]!.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('promptCaching=false：退回纯字符串 system，请求体不含任何 cache_control', () => {
    const p = new AnthropicProvider({ apiKey: 'sk-ant', promptCaching: false }) as AnthropicProvider &
      BodyBuilder &
      Degrader;
    expect(p.isPromptCachingEnabled()).toBe(false);
    const body = p.buildRequestBody(sampleOptions(), 'claude-sonnet-4');
    expect(body.system).toBe('frozen system');
    expect(JSON.stringify(body)).not.toContain('cache_control');
  });
});

// ─────────── ④ · 熔断判定与重发 ───────────

describe('M7-0 · isCacheControlRejection（纯判定）', () => {
  it('端点明确不认缓存形状 → true', () => {
    const cases = [
      'Invalid request: cache_control not supported for this model',
      'unexpected extra fields: `cache_control` is not a valid field',
      'prompt caching is unsupported by this gateway',
      'ephemeral: unrecognized field',
      'unsupported value for system block: cache_control',
    ];
    for (const msg of cases) expect(isCacheControlRejection(msg), msg).toBe(true);
  });

  it('上下文超长 / 与被拒无关的表述 → false（不能误关缓存）', () => {
    const cases = [
      "This model's maximum context length is 8192 tokens",
      'prompt is too long: 200000 tokens',
      'cache_control is set but the request is fine',
      'invalid api key',
      '',
    ];
    for (const msg of cases) expect(isCacheControlRejection(msg), msg).toBe(false);
  });
});

describe('M7-0 · Provider 实例熔断与复位', () => {
  function badRequest(message: string): AgentError {
    return new AgentError({ code: ErrorCodes.PROVIDER_BAD_REQUEST, message });
  }

  it('400 指向 cache_control → 熔断生效值', () => {
    const p = new AnthropicProvider({ apiKey: 'sk-ant' }) as AnthropicProvider & Degrader;
    expect(p.tryDegradePromptCaching(badRequest('cache_control is not supported'))).toBe(true);
    expect(p.isPromptCachingEnabled()).toBe(false);
  });

  it('上下文超长的 400 不熔断（否则唯一的成本回收来源被静默永久关闭）', () => {
    const p = new AnthropicProvider({ apiKey: 'sk-ant' }) as AnthropicProvider & Degrader;
    expect(
      p.tryDegradePromptCaching(badRequest('This model maximum context length is 8192 tokens')),
    ).toBe(false);
    expect(p.isPromptCachingEnabled()).toBe(true);
  });

  it('非 400 不熔断；已熔断后再调用是 no-op；reset 后复活', () => {
    const p = new AnthropicProvider({ apiKey: 'sk-ant' }) as AnthropicProvider & Degrader;
    expect(
      p.tryDegradePromptCaching(
        new AgentError({ code: ErrorCodes.PROVIDER_SERVER_5XX, message: 'unsupported cache_control' }),
      ),
    ).toBe(false);
    expect(p.isPromptCachingEnabled()).toBe(true);

    expect(p.tryDegradePromptCaching(badRequest('cache_control unsupported'))).toBe(true);
    expect(p.tryDegradePromptCaching(badRequest('cache_control unsupported'))).toBe(false);

    p.resetPromptCachingSupport();
    expect(p.isPromptCachingEnabled()).toBe(true);
  });

  it('配置显式关闭时 reset 回到的仍是关闭（配置期望值优先）', () => {
    const p = new AnthropicProvider({
      apiKey: 'sk-ant',
      promptCaching: false,
    }) as AnthropicProvider & Degrader;
    p.resetPromptCachingSupport();
    expect(p.isPromptCachingEnabled()).toBe(false);
  });
});

// ─────────── SSE / usage 口径 ───────────

function sseStreamResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function drain(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe('M7-0 · createMessage 命中 400 后去断点重发一次', () => {
  const okFrames = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];

  it('首个请求带断点被拒 → 第二个请求体不含 cache_control 且任务正常收尾', async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      if (bodies.length === 1) {
        return new Response('{"error":{"type":"invalid_request_error","message":"cache_control is not supported"}}', {
          status: 400,
        });
      }
      return sseStreamResponse(okFrames);
    });
    vi.stubGlobal('fetch', fetchMock);

    const p = new AnthropicProvider({ apiKey: 'sk-ant' }) as AnthropicProvider & Degrader;
    const events = await drain(p.createMessage(sampleOptions()));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[0]).toContain('cache_control');
    expect(bodies[1]).not.toContain('cache_control');
    expect(JSON.parse(bodies[1]!).system).toBe('frozen system');
    expect(p.isPromptCachingEnabled()).toBe(false);
    expect(events[events.length - 1]).toEqual({ type: 'done', reason: 'stop' });
  });

  it('与被拒无关的 400 原样抛错，不重发（避免把非缓存问题误当缓存问题）', async () => {
    const fetchMock = vi.fn(async () =>
      new Response('{"error":{"type":"invalid_request_error","message":"max_tokens is too large"}}', {
        status: 400,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const p = new AnthropicProvider({ apiKey: 'sk-ant' }) as AnthropicProvider & Degrader;
    const events = await drain(p.createMessage(sampleOptions()));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(p.isPromptCachingEnabled()).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'done', reason: 'error' });
  });
});

describe('M7-0 · usage 口径（缓存三段合并上报）', () => {
  it('Anthropic 的 input_tokens 只含未命中部分 → promptTokens 必须是三者之和', async () => {
    const fetchMock = vi.fn(async () =>
      sseStreamResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":800,"cache_creation_input_tokens":50}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    const p = new AnthropicProvider({ apiKey: 'sk-ant' });
    const events = await drain(p.createMessage({ messages: [{ role: 'user', content: 'hi' }] }));

    const usage = events.find((e) => e.type === 'usage') as Extract<
      StreamEvent,
      { type: 'usage' }
    >;
    // 修复前会是 promptTokens=100 → cacheHitRate=800/100 且 uncached 被 clamp 成 0
    expect(usage.promptTokens).toBe(950);
    expect(usage.cachedTokens).toBe(800);
    expect(usage.completionTokens).toBe(20);
  });
});

describe('M7-0 · extractCachedTokens 兼容两种命中形状', () => {
  it('prompt_cache_hit_tokens 优先（DeepSeek 系）', () => {
    expect(
      extractCachedTokens({
        prompt_cache_hit_tokens: 120,
        prompt_tokens_details: { cached_tokens: 999 },
      }),
    ).toBe(120);
  });

  it('回退 prompt_tokens_details.cached_tokens（OpenAI 官方形状，Qwen/GLM/Kimi 照抄）', () => {
    expect(extractCachedTokens({ prompt_tokens_details: { cached_tokens: 77 } })).toBe(77);
    expect(extractCachedTokens({ prompt_tokens_details: { cached_tokens: 0 } })).toBe(0);
  });

  it('两种都没有 → undefined（不能把"未知"记成 0 命中）', () => {
    expect(extractCachedTokens({})).toBeUndefined();
    expect(extractCachedTokens(undefined)).toBeUndefined();
    expect(extractCachedTokens({ prompt_cache_hit_tokens: 'nope' as unknown as number })).toBeUndefined();
  });
});
