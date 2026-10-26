/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * N1a 接线测试：TaskLoop 是否真的把 browser_* 的结果喂进 UI 证据状态。
 *
 * `ui-evidence.test.ts` 只证明纯函数正确；本文件证明**调用点存在**——
 * 即 `applyToolOutcome` → `trackUiEvidence` 这条线没断。
 * 这类\"纯函数对了但没接上\"的缺陷在历史评审里出现过，必须用集成断言锁住。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import { initLogger } from '../../src/infra/logger.js';
import * as os from 'node:os';
import * as path from 'node:path';

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  updateApiKey(_apiKey: string): void {}

  private readonly scripts: StreamEvent[][] = [];

  push(events: StreamEvent[]) {
    this.scripts.push(events);
  }
  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }
  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }
  async countTokens(): Promise<number> {
    return 0;
  }
}

class StubBrowserTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly safetyLevel = 'external' as const;
  readonly parameters = { type: 'object', properties: {} };

  constructor(
    readonly name: string,
    private readonly result: ToolResult,
  ) {}

  async execute(): Promise<ToolResult> {
    return this.result;
  }
}

function toolCallTurn(id: string, name: string, args = '{}'): StreamEvent[] {
  return [
    { type: 'tool_start', id, name },
    { type: 'tool_args_delta', id, partial: args },
    { type: 'tool_end', id },
    { type: 'done', reason: 'tool_use' },
  ];
}

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

describe('TaskLoop · UI 证据接线（N1a）', () => {
  it('截图 + console 0 条 → hasBrowserVerifyEvidence() 为真', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'browser_screenshot'));
    provider.push(toolCallTurn('c2', 'browser_console'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const registry = new ToolRegistry();
    registry.register(
      new StubBrowserTool('browser_screenshot', {
        ok: true,
        content: '已截图',
        display: { screenshotBase64: 'AAAA' },
      }),
    );
    registry.register(
      new StubBrowserTool('browser_console', { ok: true, content: '（无）', display: { consoleErrors: 0 } }),
    );

    const loop = new TaskLoop({ provider, toolRegistry: registry, systemPrompt: 'x' });
    await loop.send('去看看界面');

    expect(loop.getUiEvidence()).toMatchObject({ screenshotOk: true, consoleChecked: true, consoleDirty: false });
    expect(loop.hasBrowserVerifyEvidence()).toBe(true);
  });

  it('console 采集不可用（无 consoleErrors）→ 证据不成立', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'browser_screenshot'));
    provider.push(toolCallTurn('c2', 'browser_console'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const registry = new ToolRegistry();
    registry.register(new StubBrowserTool('browser_screenshot', { ok: true, content: '已截图' }));
    registry.register(
      new StubBrowserTool('browser_console', { ok: true, content: '（console 采集不可用）' }),
    );

    const loop = new TaskLoop({ provider, toolRegistry: registry, systemPrompt: 'x' });
    await loop.send('去看看界面');

    expect(loop.getUiEvidence().consoleChecked).toBe(false);
    expect(loop.hasBrowserVerifyEvidence()).toBe(false);
  });

  it('capability-missing → 标记 unavailable（验证门据此豁免硬拦）', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'browser_navigate', '{"url":"https://example.com"}'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const registry = new ToolRegistry();
    registry.register(
      new StubBrowserTool('browser_navigate', {
        ok: false,
        errorCode: 'BROWSER_CAPABILITY_MISSING',
        content: '浏览器不可用',
      }),
    );

    const loop = new TaskLoop({ provider, toolRegistry: registry, systemPrompt: 'x' });
    await loop.send('打开页面');

    expect(loop.getUiEvidence().unavailable).toBe(true);
    expect(loop.hasBrowserVerifyEvidence()).toBe(false);
  });

  it('结构化回传 verdict=pass 置位（MM-6b 路径）', () => {
    const loop = new TaskLoop({
      provider: new ScriptedProvider(),
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'x',
    });
    expect(loop.hasBrowserVerifyEvidence()).toBe(false);
    loop.noteBrowserVerify('fail');
    expect(loop.hasBrowserVerifyEvidence()).toBe(false);
    loop.noteBrowserVerify('pass');
    expect(loop.hasBrowserVerifyEvidence()).toBe(true);
  });
});
