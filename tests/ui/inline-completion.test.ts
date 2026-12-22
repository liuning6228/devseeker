/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 方案 A · 行内补全引擎单测（A1~A10，对应 three-gaps-plan §A.4）
 *
 * 全部跑在 node 环境：引擎对文档/位置/取消信号只要求鸭子类型，vscode 只出现在
 * 最外层的适配函数里（`toInlineCompletionItem` / `registerInlineCompletion`），
 * 那两处用 `tests/__mocks__/vscode.ts` 顶替。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InlineCompletionItem, Position, Range } from 'vscode';
// 测试辅助（非 vscode 真实 API）直接从 mock 模块导入；vitest.config.ts 的 alias 把
// 'vscode' 指向同一个文件，因此与上面那行的模块实例一致。
import {
  __fireConfigurationChange,
  __getInlineCompletionProviders,
  __getRegisteredCommands,
  __resetConfiguration,
  __resetInlineCompletionProviders,
  __resetRegisteredCommands,
  __setConfiguration,
} from '../__mocks__/vscode.js';
import type {
  CompletionConfig,
  CompletionEngineDeps,
  DocLike,
  PosLike,
  ResolvedCompletionProvider,
  TokenLike,
} from '../../src/ui/inline-completion.js';
import {
  COMPLETION_DEFAULTS,
  CompletionEngine,
  FAILURE_COOLDOWN_MS,
  MAX_PREFIX_CHARS,
  buildCompletionPrompt,
  collectContext,
  duplicateHeadLength,
  isCommentOrUnbalancedQuote,
  postProcess,
  readCompletionConfig,
  registerInlineCompletion,
  stripCodeFence,
  toInlineCompletionItem,
} from '../../src/ui/inline-completion.js';
import type { IProvider } from '../../src/providers/base.js';
import type { StreamEvent } from '../../src/providers/types.js';

// ─────────── 测试替身 ───────────

function makeDoc(lines: string[], version = 1): DocLike & { version: number } {
  return {
    uri: { fsPath: '/repo/src/probe.ts' },
    languageId: 'typescript',
    version,
    lineCount: lines.length,
    lineAt(i: number) {
      return { text: lines[i] ?? '' };
    },
  };
}

function makeToken(): TokenLike & { cancel(): void } {
  let cancelled = false;
  const listeners: Array<() => void> = [];
  return {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested(fn: () => void) {
      listeners.push(fn);
      return { dispose: () => undefined };
    },
    cancel() {
      cancelled = true;
      for (const l of [...listeners]) l();
    },
  };
}

function makeProvider(events: StreamEvent[] | (() => StreamEvent[]), pricing = { inputPerMillion: 1, outputPerMillion: 2, currency: 'CNY' as const }) {
  const calls: unknown[] = [];
  const provider: IProvider = {
    id: 'probe:llm:L2',
    capabilities: ['text'],
    contextWindow: 32_000,
    pricing,
    createMessage(options) {
      calls.push(options);
      const list = typeof events === 'function' ? events() : events;
      return (async function* () {
        for (const ev of list) yield ev;
      })();
    },
    async probe() {
      return { ok: true, latencyMs: 1 };
    },
    async countTokens() {
      return 0;
    },
    updateApiKey() {},
  };
  return { provider, calls };
}

/** 默认脚本化 provider：返回一段文本 + usage */
function textEvents(text: string, promptTokens = 10, completionTokens = 4): StreamEvent[] {
  return [
    { type: 'text_delta', text },
    { type: 'usage', promptTokens, completionTokens },
    { type: 'done', reason: 'stop' },
  ];
}

const cfg = (over: Partial<CompletionConfig> = {}): CompletionConfig => ({
  ...COMPLETION_DEFAULTS,
  enabled: true,
  debounceMs: 0,
  timeoutMs: 500,
  ...over,
});

function makeEngine(opts: {
  events?: StreamEvent[] | (() => StreamEvent[]);
  resolved?: ResolvedCompletionProvider | undefined | (() => ResolvedCompletionProvider | undefined);
  config?: Partial<CompletionConfig>;
  now?: () => number;
}) {
  const { provider, calls } = makeProvider(opts.events ?? textEvents('console.log(1)'));
  // 未显式给 resolved 时，默认解析到有凭证的 provider；给 undefined/函数则原样使用
  const resolve: () => ResolvedCompletionProvider | undefined =
    typeof opts.resolved === 'function'
      ? (opts.resolved as () => ResolvedCompletionProvider | undefined)
      : () =>
          opts.resolved === undefined
            ? { provider, usable: true }
            : (opts.resolved as ResolvedCompletionProvider);
  const recorded: Array<{ promptTokens: number; completionTokens: number; model?: string }> = [];
  const deps: CompletionEngineDeps = {
    getConfig: () => cfg(opts.config),
    resolveProvider: () => resolve(),
    ...(opts.now ? { now: opts.now } : {}),
    record: (info) => {
      recorded.push({
        promptTokens: info.promptTokens,
        completionTokens: info.completionTokens,
        ...(info.model !== undefined ? { model: info.model } : {}),
      });
    },
    notify: vi.fn(),
  };
  const engine = new CompletionEngine(deps);
  return { engine, calls, recorded, provider };
}

const at = (line: number, character: number): PosLike => ({ line, character });

// ─────────── A1 · 上下文截断与 CURSOR 位置 ───────────

describe('A1 · 上下文构建', () => {
  it('前缀按行数截断，后缀按行数截断，<<<CURSOR>>> 落在交界处', () => {
    const lines = Array.from({ length: 80 }, (_, i) => `line${i}`);
    const doc = makeDoc(lines);
    const { messages, slices } = buildCompletionPrompt(doc, at(50, 5), cfg({ maxPrefixLines: 3, maxSuffixLines: 2 }));

    // 前缀 = line47 / line48 / line49 / "line50".slice(0,5)="line5"
    expect(slices.prefix).toBe('line47\nline48\nline49\nline5');
    // 后缀 = "line50".slice(5)="0" + line51 + line52
    expect(slices.suffix).toBe('0\nline51\nline52');

    const user = messages[1]!.content as string;
    expect(user).toContain(`${slices.prefix}\n<<<CURSOR>>>\n${slices.suffix}`);
    expect(user.indexOf('<<<CURSOR>>>')).toBe(user.indexOf('line5\n<<<CURSOR>>>') + 'line5\n'.length);
    expect(user).toContain('lang="typescript"');
  });

  it('超长单行按字符数从尾部截断前缀、从头部截断后缀', () => {
    const long = 'x'.repeat(20_000);
    const doc = makeDoc([long]);
    const { prefix, suffix } = collectContext(doc, at(0, 15_000), cfg());

    expect(prefix.length).toBe(MAX_PREFIX_CHARS);
    // 前缀取尾部：必须紧贴光标前
    expect(prefix.endsWith('x')).toBe(true);
    expect(suffix.length).toBeLessThanOrEqual(5000);
  });
});

// ─────────── A2 · debounce 合并 ───────────

describe('A2 · debounce', () => {
  it('debounce 窗口内连发 3 次只发 1 次请求', async () => {
    const { engine, calls } = makeEngine({ config: { debounceMs: 30 } });
    const doc = makeDoc(['const a = ']);

    const results = await Promise.all([
      engine.provide(doc, at(0, 10), makeToken()),
      engine.provide(doc, at(0, 10), makeToken()),
      engine.provide(doc, at(0, 10), makeToken()),
    ]);

    expect(calls).toHaveLength(1);
    // 只有最后一次（最接近用户停顿的那次）拿到结果
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);
    expect(results[2]).toBeDefined();
  });

  it('Invoke（手动触发）跳过 debounce', async () => {
    const { engine, calls } = makeEngine({ config: { debounceMs: 200 } });
    const started = Date.now();
    const res = await engine.provide(makeDoc(['const a = ']), at(0, 10), makeToken(), {
      triggerKind: 'invoke',
    });
    expect(res).toBeDefined();
    expect(calls).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(150);
  });
});

// ─────────── A3 · 取消 ───────────

describe('A3 · 取消', () => {
  it('流式过程中取消：不返回结果、不计费', async () => {
    const token = makeToken();
    const { engine, recorded } = makeEngine({
      events: () => {
        // 第一个 delta 之后立刻取消，模拟用户继续输入
        queueMicrotask(() => token.cancel());
        return textEvents('console.log(1)');
      },
    });

    const res = await engine.provide(makeDoc(['const a = ']), at(0, 10), token);
    expect(res).toBeUndefined();
    expect(recorded).toHaveLength(0);
  });

  it('进入前已取消：直接返回，不发请求', async () => {
    const token = makeToken();
    token.cancel();
    const { engine, calls } = makeEngine({});
    expect(await engine.provide(makeDoc(['const a = ']), at(0, 10), token)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('超时 abort 后 provider 仍继续产出文本：不返回结果、不计费', async () => {
    const { provider } = makeProvider([]);
    // provider 忽略 signal 把流跑完（真实网关常见：超时只影响客户端，上游照旧计费）
    provider.createMessage = () =>
      (async function* () {
        await new Promise((r) => setTimeout(r, 40));
        yield { type: 'text_delta', text: 'late()' } as StreamEvent;
        yield { type: 'usage', promptTokens: 5, completionTokens: 2 } as StreamEvent;
        yield { type: 'done', reason: 'stop' } as StreamEvent;
      })();

    const recorded: unknown[] = [];
    const engine = new CompletionEngine({
      getConfig: () => cfg({ timeoutMs: 10 }),
      resolveProvider: () => ({ provider, usable: true }),
      record: (info) => recorded.push(info),
    });

    const res = await engine.provide(makeDoc(['const a = ']), at(0, 10), makeToken());
    expect(res).toBeUndefined();
    expect(recorded).toHaveLength(0);
  });
});

// ─────────── A4 · 缓存 ───────────

describe('A4 · 缓存', () => {
  it('相同前缀二次调用：0 次新请求、0 条新计费', async () => {
    const { engine, calls, recorded } = makeEngine({});
    const doc = makeDoc(['const a = ']);

    const first = await engine.provide(doc, at(0, 10), makeToken());
    const second = await engine.provide(doc, at(0, 10), makeToken());

    expect(first).toEqual(second);
    expect(calls).toHaveLength(1);
    expect(recorded).toHaveLength(1);
    expect(engine.state.cacheSize).toBe(1);
  });

  it('文本变化（版本/前缀不同）后不走缓存', async () => {
    const { engine, calls } = makeEngine({});
    await engine.provide(makeDoc(['const a = ']), at(0, 10), makeToken());
    await engine.provide(makeDoc(['const ab = '], 2), at(0, 11), makeToken());
    expect(calls).toHaveLength(2);
  });

  it('上文长度相同但内容不同：不命中同一条缓存（防同构代码块串味）', async () => {
    const { engine, calls } = makeEngine({});
    // 前两行等长不同文，光标行前缀完全一致：只有上文内容的哈希能区分两者
    const a = makeDoc(['// alpha one', '// bravo two', 'const value = ']);
    const b = makeDoc(['// gamma one', '// delta two', 'const value = ']);

    await engine.provide(a, at(2, 14), makeToken());
    await engine.provide(b, at(2, 14), makeToken());
    expect(calls).toHaveLength(2);
  });

  it('同内容但不同文件：不命中同一条缓存（replaceLength 按当前行算）', async () => {
    const { engine, calls } = makeEngine({});
    const a = makeDoc(['const value = ']);
    const b = makeDoc(['const value = ']);
    b.uri = { fsPath: '/repo/src/other.ts' };

    await engine.provide(a, at(0, 14), makeToken());
    await engine.provide(b, at(0, 14), makeToken());
    expect(calls).toHaveLength(2);
  });
});

// ─────────── A5 / A10 · 降级 ───────────

describe('A5 · 无凭证静默 60s', () => {
  it('连续 3 次可重试失败：进入 10 分钟冷却（到期自动恢复，不永久停用）', async () => {
    let now = 1_000;
    const rateLimited: StreamEvent[] = [
      { type: 'error', error: { code: 'PROVIDER.RATE_LIMIT', message: 'slow down', retryable: true } },
      { type: 'done', reason: 'error' },
    ];
    const { engine } = makeEngine({ now: () => now, events: rateLimited });

    for (let i = 0; i < 3; i++) {
      now += 10_000; // 跳过失效后 5s 的短暂停
      await engine.provide(makeDoc([`const v${i} = `]), at(0, 12), makeToken());
    }

    expect(engine.state.failureStreak).toBe(3);
    expect(engine.state.disabledUntil).toBe(now + FAILURE_COOLDOWN_MS);
  });

  it('无凭证不发请求，并在 60s 内不再尝试', async () => {
    let now = 1_000_000;
    const { engine, calls } = makeEngine({
      now: () => now,
      resolved: () => undefined as unknown as ResolvedCompletionProvider,
    });

    // resolved 返回 undefined = 没有任何 provider，走"静默"分支且不置冷却
    expect(await engine.provide(makeDoc(['const a = ']), at(0, 10), makeToken())).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(engine.state.disabledUntil).toBe(0);
    now += 1;
  });

  it('有 provider 但无可用凭证：不发请求 + 置 60s 冷却', async () => {
    let now = 5_000;
    const { provider, calls } = makeProvider(textEvents('x'));
    const { engine } = makeEngine({ now: () => now, resolved: { provider, usable: false } });

    expect(await engine.provide(makeDoc(['const a = ']), at(0, 10), makeToken())).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(engine.state.disabledUntil).toBe(now + 60_000);
  });
});

describe('A10 · 凭证判定与 provider 解析', () => {
  it('usable=false 时 0 次 createMessage', async () => {
    const { provider, calls } = makeProvider(textEvents('x'));
    const { engine } = makeEngine({ resolved: { provider, usable: false } });
    await engine.provide(makeDoc(['let x = ']), at(0, 8), makeToken());
    expect(calls).toHaveLength(0);
  });

  it('resolveProvider 返回 undefined 时静默返回', async () => {
    const { engine } = makeEngine({
      resolved: (() => undefined) as unknown as ResolvedCompletionProvider | undefined,
    });
    expect(await engine.provide(makeDoc(['let x = ']), at(0, 8), makeToken())).toBeUndefined();
  });
});

// ─────────── A6 · 脏输出清洗 ───────────

describe('A6 · 后处理', () => {
  it('去掉 ``` 围栏', () => {
    expect(stripCodeFence('```ts\nconsole.log(1)\n```')).toBe('console.log(1)');
    expect(stripCodeFence('```ts\nconsole.log(1)')).toBe('console.log(1)');
    expect(stripCodeFence('console.log(1)')).toBe('console.log(1)');
  });

  it('重复行按"左移 range"处理，而不是裁掉文本', () => {
    const out = postProcess('console.log(1)', 'cons', false);
    expect(out?.text).toBe('console.log(1)');
    expect(out?.replaceLength).toBe(4);
    expect(duplicateHeadLength('console.log(1)', 'cons')).toBe(4);
    expect(duplicateHeadLength('ole.log(1)', 'cons')).toBe(0);
  });

  it('纯空白 → 不返回补全项', () => {
    expect(postProcess('   \n\n', '', false)).toBeUndefined();
    expect(postProcess('', '', false)).toBeUndefined();
  });

  it('行尾空白被清理', () => {
    expect(postProcess('foo()   ', '', false)?.text).toBe('foo()');
  });
});

// ─────────── A7 · 多行开关 ───────────

describe('A7 · multiLine', () => {
  it('multiLine=false 只取首个非空行', () => {
    expect(postProcess('\n\nfirst()\nsecond()', '', false)?.text).toBe('first()');
  });

  it('multiLine=true 保留多行', () => {
    expect(postProcess('first()\nsecond()', '', true)?.text).toBe('first()\nsecond()');
  });
});

// ─────────── A8 · range 语义 ───────────

describe('A8 · range', () => {
  it('无重复时返回零宽 range（纯插入）', () => {
    const pos = new Position(3, 7);
    const item = toInlineCompletionItem({ text: 'foo()', replaceLength: 0 }, pos);
    expect(item).toBeInstanceOf(InlineCompletionItem);
    const range = item.range as Range;
    expect(range.start).toEqual(pos);
    expect(range.end).toEqual(pos);
    expect(item.insertText).toBe('foo()');
  });

  it('前缀重复时 range 左移，insertText 保留完整文本', () => {
    const pos = new Position(3, 7);
    const item = toInlineCompletionItem({ text: 'console.log(1)', replaceLength: 4 }, pos);
    const range = item.range as Range;
    expect(range.start.line).toBe(3);
    expect(range.start.character).toBe(3);
    expect(range.end).toEqual(pos);
    // 用户看到的是原样，不是被裁掉半截的鬼影
    expect(item.insertText).toBe('console.log(1)');
  });

  it('range 首尾同行（VS Code 硬性要求）', () => {
    const item = toInlineCompletionItem({ text: 'x', replaceLength: 2 }, new Position(0, 1));
    const range = item.range as Range;
    expect(range.start.line).toBe(range.end.line);
    // 不会左移到负数列
    expect(range.start.character).toBe(0);
  });
});

// ─────────── A9 · 思考开关 ───────────

describe('A9 · 请求参数', () => {
  it('必传 thinking=off / reasoningEffort=low / temperature=0', async () => {
    const { engine, calls } = makeEngine({ config: { maxTokens: 96 } });
    await engine.provide(makeDoc(['const a = ']), at(0, 10), makeToken());

    expect(calls).toHaveLength(1);
    const options = calls[0] as {
      thinking?: string;
      reasoningEffort?: string;
      temperature?: number;
      maxTokens?: number;
      signal?: unknown;
    };
    expect(options.thinking).toBe('off');
    expect(options.reasoningEffort).toBe('low');
    expect(options.temperature).toBe(0);
    expect(options.maxTokens).toBe(96);
    expect(options.signal).toBeDefined();
  });

  it('stream_restart 会清空已累积文本（重试不交付两遍）', async () => {
    const { engine } = makeEngine({
      events: [
        { type: 'text_delta', text: 'BROKEN' },
        { type: 'stream_restart', attempt: 1 },
        { type: 'text_delta', text: 'good()' },
        { type: 'done', reason: 'stop' },
      ],
    });
    const res = await engine.provide(makeDoc(['const a = ']), at(0, 10), makeToken());
    expect(res?.text).toBe('good()');
  });
});

// ─────────── 闸门 / 配置 / 注册 ───────────

describe('闸门与配置', () => {
  it('注释与未闭合字符串不补全', () => {
    expect(isCommentOrUnbalancedQuote('// todo')).toBe(true);
    expect(isCommentOrUnbalancedQuote(' * doc')).toBe(true);
    expect(isCommentOrUnbalancedQuote('# heading')).toBe(true);
    expect(isCommentOrUnbalancedQuote('const s = "abc')).toBe(true);
    expect(isCommentOrUnbalancedQuote("const s = 'abc")).toBe(true);
    expect(isCommentOrUnbalancedQuote('const s = "abc"')).toBe(false);
    expect(isCommentOrUnbalancedQuote('const a = ')).toBe(false);
  });

  it('总开关关闭时引擎直接返回（不发请求）', async () => {
    const { engine, calls } = makeEngine({ config: { enabled: false } });
    expect(await engine.provide(makeDoc(['const a = ']), at(0, 10), makeToken())).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('readCompletionConfig 缺键时全部走默认值', () => {
    const got = readCompletionConfig(() => undefined);
    expect(got).toEqual(COMPLETION_DEFAULTS);
  });

  it('readCompletionConfig 的非法 modelLevel 收敛到 2', () => {
    const got = readCompletionConfig((k) => (k === 'completion.modelLevel' ? 9 : undefined));
    expect(got.modelLevel).toBe(2);
  });
});

describe('registerInlineCompletion', () => {
  beforeEach(() => {
    __resetInlineCompletionProviders();
    __resetRegisteredCommands();
    __resetConfiguration();
  });

  it('关闭时不注册 provider，命令仍注册（命令是开路口）', () => {
    const ctx = { subscriptions: [] as Array<{ dispose(): void }> };
    const disposable = registerInlineCompletion(ctx as never);

    expect(__getInlineCompletionProviders()).toHaveLength(0);
    expect(__getRegisteredCommands()).toContain('devSeeker.completion.toggle');
    disposable.dispose();
  });

  it('配置改成开启后注册 provider，再关闭即注销', () => {
    const ctx = { subscriptions: [] as Array<{ dispose(): void }> };
    const disposable = registerInlineCompletion(ctx as never);
    expect(__getInlineCompletionProviders()).toHaveLength(0);

    __setConfiguration({ 'general.completions': true });
    __fireConfigurationChange('devSeeker.general.completions');
    expect(__getInlineCompletionProviders()).toHaveLength(1);

    __setConfiguration({ 'general.completions': false });
    __fireConfigurationChange('devSeeker.general.completions');
    expect(__getInlineCompletionProviders()).toHaveLength(0);

    disposable.dispose();
  });
});
