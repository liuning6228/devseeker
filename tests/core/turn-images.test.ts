/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * MM-2 · 截图回灌（视觉回路）单测
 *
 * 覆盖四条纪律：
 * 1. 截图作为**独立 user 消息**进入下一轮请求（不塞进 tool 消息）；
 * 2. 单轮最多 2 张，超出部分明说「未附图」；
 * 3. 单任务预算 `vision.maxImagesPerTask` 用尽后不再塞图，但仍明确告知；
 * 4. 不传 `vision` → 完全不回灌（旧行为，子代理 loop 走这条）。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  ContentPart,
  CreateMessageOptions,
  Message,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import { initLogger } from '../../src/infra/logger.js';
import * as os from 'node:os';
import * as path from 'node:path';

class ScriptedProvider implements IProvider {
  readonly id = 'fake-vision';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use', 'vision'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  private readonly scripts: StreamEvent[][] = [];
  public calls: CreateMessageOptions[] = [];

  push(events: StreamEvent[]) {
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
    // no-op：测试 provider 不维护 key 池
  }
  async countTokens(): Promise<number> {
    return 0;
  }
}

/** 只回一个固定截图的假工具（真实尺寸由 BrowserScreenshotTool 的假 CDP 用例覆盖） */
class ScreenshotStub implements ITool<Record<string, unknown>, ToolResult> {
  readonly name = 'browser_screenshot';
  readonly description = 'stub';
  readonly safetyLevel = 'external' as const;
  readonly parameters = { type: 'object', properties: {} };

  constructor(private readonly base64: string) {}

  async execute(): Promise<ToolResult> {
    return { ok: true, content: '已截图', display: { screenshotBase64: this.base64 } };
  }
}

function toolTurn(id: string, name: string): StreamEvent[] {
  return [
    { type: 'tool_start', id, name },
    { type: 'tool_args_delta', id, partial: '{}' },
    { type: 'tool_end', id },
    { type: 'done', reason: 'tool_use' },
  ];
}

const STOP: StreamEvent[] = [{ type: 'text_delta', text: 'ok' }, { type: 'done', reason: 'stop' }];

/** 找一条含 image_url 的 user 消息 */
function findImageUserMessages(messages: readonly Message[]): Message[] {
  return messages.filter(
    (m) =>
      m.role === 'user' &&
      Array.isArray(m.content) &&
      (m.content as ContentPart[]).some((p) => p.type === 'image_url'),
  );
}

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

describe('MM-2 · attachTurnImages', () => {
  it('截图进入下一轮请求，且是独立 user 消息（带 data URL）', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolTurn('c1', 'browser_screenshot'));
    provider.push(STOP);

    const registry = new ToolRegistry();
    registry.register(new ScreenshotStub('QUJD'));

    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      vision: { maxImagesPerTask: 8 },
    });
    await loop.send('看一眼');

    expect(provider.calls).toHaveLength(2);
    const withImages = findImageUserMessages(provider.calls[1].messages);
    expect(withImages).toHaveLength(1);
    const parts = withImages[0].content as ContentPart[];
    const img = parts.find((p) => p.type === 'image_url');
    expect(img).toMatchObject({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } });
    // 文本部分必须说明这是页面截图，而不是伪装成用户的新需求
    expect(parts.some((p) => p.type === 'text' && p.text.includes('页面截图'))).toBe(true);
  });

  it('单轮 3 张 → 只附图 2 张，并明确说明 1 张未附图', async () => {
    const provider = new ScriptedProvider();
    provider.push([
      { type: 'tool_start', id: 'c1', name: 'browser_screenshot' },
      { type: 'tool_args_delta', id: 'c1', partial: '{}' },
      { type: 'tool_end', id: 'c1' },
      { type: 'tool_start', id: 'c2', name: 'browser_screenshot' },
      { type: 'tool_args_delta', id: 'c2', partial: '{}' },
      { type: 'tool_end', id: 'c2' },
      { type: 'tool_start', id: 'c3', name: 'browser_screenshot' },
      { type: 'tool_args_delta', id: 'c3', partial: '{}' },
      { type: 'tool_end', id: 'c3' },
      { type: 'done', reason: 'tool_use' },
    ]);
    provider.push(STOP);

    const registry = new ToolRegistry();
    registry.register(new ScreenshotStub('QUJD'));

    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      vision: { maxImagesPerTask: 8 },
    });
    await loop.send('连拍');

    const [msg] = findImageUserMessages(provider.calls[1].messages);
    const parts = msg.content as ContentPart[];
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(2);
    const text = parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
    expect(text).toContain('另有 1 张未附图');
  });

  it('任务预算用尽 → 不再附图，但注入一条说明', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolTurn('c1', 'browser_screenshot'));
    provider.push(toolTurn('c2', 'browser_screenshot'));
    provider.push(STOP);

    const registry = new ToolRegistry();
    registry.register(new ScreenshotStub('QUJD'));

    const loop = new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      vision: { maxImagesPerTask: 1 },
    });
    await loop.send('两轮各一张');

    expect(findImageUserMessages(provider.calls[1].messages)).toHaveLength(1);
    // 第二轮：预算已满 → 不再新增图片消息（历史里那一张仍在），但有文字说明
    expect(findImageUserMessages(provider.calls[2].messages)).toHaveLength(1);
    const joined = JSON.stringify(provider.calls[2].messages);
    expect(joined).toContain('已回灌满 1 张');
  });

  it('不传 vision → 完全不回灌（旧行为 / 子代理 loop）', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolTurn('c1', 'browser_screenshot'));
    provider.push(STOP);

    const registry = new ToolRegistry();
    registry.register(new ScreenshotStub('QUJD'));

    const loop = new TaskLoop({ provider, toolRegistry: registry, systemPrompt: 'x' });
    await loop.send('看一眼');

    expect(findImageUserMessages(provider.calls[1].messages)).toHaveLength(0);
  });
});
