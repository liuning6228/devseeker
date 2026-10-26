/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * N1a · `buildSucceeded` 的口径（评审 P1-2 回归）
 *
 * 背景：旧实现把「bash 返回 ok」当成构建成功，而
 * 1. 后台 bash（`is_background:true`）无论命令成败都立即返回 ok:true；
 * 2. 前台命令也可能“进程 0 退出但输出里有编译错误”。
 * 两种都会让 `evidenceSignals.buildSucceeded=true`，从而把构建失败的改动判成“构建配置证据成立”。
 *
 * 现在的口径：**只认 `absorbTestOutput` 解析出的 passed 结论**（且命令匹配计划里的 buildCommand），
 * 失败/不可解析一律置 false（构建证据是二态，宁可多拦一次）。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import { DEFAULT_VERIFICATION_CONFIG } from '../../src/core/verification/index.js';
import { initLogger } from '../../src/infra/logger.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';

// 注意：vitest 解析器要求 `Tests` 行带管道分隔（`N passed | M failed`），
// 全通过时的真实输出没有管道，靠 bash 头的 `exit=0` 兜底——这里两处都写上，
// 避免测试靠“parse-error”假通过。
const VITEST_FAILED = [
  ' ❯ tests/x.test.ts (3 tests | 3 failed)',
  '   × 提交后跳转',
  '',
  ' Test Files  1 failed (1)',
  '      Tests  0 passed | 3 failed (3)',
  'exit=1',
].join('\n');

const VITEST_PASSED = [
  ' ✓ tests/x.test.ts (3 tests)',
  '',
  ' Test Files  1 passed (1)',
  '      Tests  3 passed | 0 failed (3)',
  'exit=0',
].join('\n');

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 64_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  updateApiKey(_apiKey: string): void {}

  private readonly scripts: StreamEvent[][] = [];

  push(events: StreamEvent[]) {
    this.scripts.push(events);
  }

  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const e of events) yield e;
    })();
  }
  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }
  async countTokens(): Promise<number> {
    return 0;
  }
}

/** 一轮工具调用（单个 tool_start + 参数 + done） */
function toolCallTurn(id: string, name: string, json = '{}'): StreamEvent[] {
  return [
    { type: 'tool_start', id, name },
    { type: 'tool_args_delta', id, partial: json },
    { type: 'tool_end', id },
    { type: 'done', reason: 'tool_use' },
  ] as StreamEvent[];
}

class StubTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly description = 'stub';
  readonly safetyLevel = 'read_only' as const;
  readonly parameters = { type: 'object', properties: {} };
  constructor(
    readonly name: string,
    private readonly result: ToolResult,
  ) {}
  async execute(): Promise<ToolResult> {
    return this.result;
  }
}

describe('N1a · buildSucceeded 只认解析出的构建结论（P1-2）', () => {
  let root: string;

  beforeEach(() => {
    initLogger({ logDir: path.join(os.tmpdir(), 'devseeker-test-logs'), level: 'error', dev: false });
    root = mkdtempSync(path.join(os.tmpdir(), 'devseeker-build-evidence-'));
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        scripts: { test: 'vitest run', build: 'npm run build' },
        devDependencies: { vitest: '^1.6.0' },
      }),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * 构造 loop（**不**预热 testPlan）。
   *
   * 预热必须由 `send()` 自己做且是 await：首轮工具就可能是 `npm run build`，
   * 信号采集是同步的，未就绪会直接丢掉这条证据。这几条用例同时也锁住该时序。
   */
  function makeLoop(provider: ScriptedProvider, registry: ToolRegistry): TaskLoop {
    return new TaskLoop({
      provider,
      toolRegistry: registry,
      systemPrompt: 'x',
      workspaceRoot: root,
      verification: { config: { ...DEFAULT_VERIFICATION_CONFIG, gate: 'soft' } },
    });
  }

  it('后台 bash 启动成功不算构建成功；终态输出报错则保持 false', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'bash', JSON.stringify({ command: 'npm run build', is_background: true })));
    provider.push(toolCallTurn('c2', 'get_terminal_output', '{"id":"bg-1"}'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }] as StreamEvent[]);

    const registry = new ToolRegistry();
    registry.register(new StubTool('read_file', { ok: true, content: 'package.json' }));
    registry.register(
      new StubTool('bash', { ok: true, content: 'Command started in background (id=bg-1)' }),
    );
    registry.register(new StubTool('get_terminal_output', { ok: true, content: VITEST_FAILED }));

    const loop = makeLoop(provider, registry);
    await loop.send('改一下构建');

    // 后台启动成功绝不能被记成“构建通过”；终态是失败 → 仍为 false
    expect(loop.hasBuildSucceeded()).toBe(false);
  });

  it('前台构建命令输出 passed → 记成功；随后同一命令报错 → 回滚', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'bash', JSON.stringify({ command: 'npm run build' })));
    provider.push(toolCallTurn('c2', 'bash', JSON.stringify({ command: 'npm run build' })));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }] as StreamEvent[]);

    const registry = new ToolRegistry();
    registry.register(new StubTool('read_file', { ok: true, content: 'package.json' }));
    const outputs = [VITEST_PASSED, VITEST_FAILED];
    const bashTool: ITool<Record<string, unknown>, ToolResult> = {
      name: 'bash',
      description: 'stub bash',
      safetyLevel: 'workspace_write',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ ok: true, content: outputs.shift() ?? '' }),
    };
    registry.register(bashTool);

    const loop = makeLoop(provider, registry);
    await loop.send('跑构建');

    // 两次都属于构建命令：先成功后失败 → 必须回滚成 false（不能拿旧的 true 抵赖新错误）
    expect(loop.hasBuildSucceeded()).toBe(false);
  });

  it('成功输出后保持 true（不把成功误判成失败）', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'bash', JSON.stringify({ command: 'npm run build' })));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }] as StreamEvent[]);

    const registry = new ToolRegistry();
    registry.register(new StubTool('read_file', { ok: true, content: 'package.json' }));
    registry.register(new StubTool('bash', { ok: true, content: VITEST_PASSED }));

    const loop = makeLoop(provider, registry);
    await loop.send('跑构建');

    expect(loop.hasBuildSucceeded()).toBe(true);
  });
});
