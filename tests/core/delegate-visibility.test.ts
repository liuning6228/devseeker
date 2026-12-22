/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-B1 / M5-B2 / M5-U6 白盒回归 · 失败子代理的改动与命令必须对主 Agent 可见。
 *
 * 缺陷复现（修复前必失败）：
 * - B1：`delegateUsed` 只在 `ok && name === 'Agent'` 时置位 → 子代理改完文件后失败/中断，
 *   主 loop 认为“没改过”，验证门零开销放行，任务在**无任何验证**的情况下收尾。
 * - B2：失败结果只有一句“执行失败”，不回传 `editedFiles` → 验证门即使被触发也拿不到文件清单。
 * - U6：子代理跑过的命令（构建/测试）不回传，主 Agent 只能重跑一遍。
 */

import { describe, it, expect } from 'vitest';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry } from '../../src/core/tools/registry.js';
import { buildSubagentFailureResult } from '../../src/core/tools/agent.js';
import type { ITool, ToolResult } from '../../src/core/tools/types.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import { DEFAULT_VERIFICATION_CONFIG } from '../../src/core/verification/index.js';

// ─────────── 测试替身 ───────────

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

  updateApiKey(): void {}

  async countTokens(): Promise<number> {
    return 0;
  }
}

/** 模拟“已落盘但最终失败”的可写子代理（与 M5-B2 修复后的工具返回一致） */
class FailingAgentTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly name = 'Agent';
  readonly description = 'fake failing subagent';
  readonly parameters = { type: 'object', properties: {} };
  readonly safetyLevel = 'workspace_write' as const;

  constructor(private readonly editedFiles: readonly string[] = []) {}

  async execute(): Promise<ToolResult> {
    return buildSubagentFailureResult(
      'Implement',
      'stream broken after 3 edits',
      'PROVIDER_STREAM_BROKEN',
      this.editedFiles,
      ['npm run build'],
    );
  }
}

function agentTurn(): StreamEvent[] {
  return [
    { type: 'tool_start', id: 'c1', name: 'Agent' },
    { type: 'tool_args_delta', id: 'c1', partial: '{"subagent_type":"Implement"}' },
    { type: 'tool_end', id: 'c1' },
    { type: 'done', reason: 'tool_use' },
  ];
}

function textTurn(text: string): StreamEvent[] {
  return [
    { type: 'text_delta', text },
    { type: 'done', reason: 'stop' },
  ];
}

function makeLoop(provider: ScriptedProvider, tool: ITool<Record<string, unknown>, ToolResult>): TaskLoop {
  const registry = new ToolRegistry();
  registry.register(tool);
  return new TaskLoop({
    provider,
    toolRegistry: registry,
    systemPrompt: 'x',
    verification: { config: { ...DEFAULT_VERIFICATION_CONFIG, gate: 'soft' } },
  });
}

// ─────────── 用例 ───────────

describe('M5-B2 · buildSubagentFailureResult', () => {
  it('带回改动清单与命令清单，并明确提示“已落盘”', () => {
    const r = buildSubagentFailureResult('Implement', 'boom', 'PROVIDER_STREAM_BROKEN', ['a.ts', 'b.ts'], ['npm test']);
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('PROVIDER_STREAM_BROKEN');
    expect(r.content).toContain('failed="true"');
    expect(r.content).toContain('has_edits="true"');
    expect(r.content).toContain('[edited files: a.ts, b.ts]');
    expect(r.content).toContain('[commands: npm test]');
    expect(r.content).toContain('已经落盘');
    expect(r.display).toMatchObject({ subagentType: 'Implement', failed: true, editedFiles: ['a.ts', 'b.ts'] });
  });

  it('零改动时不声称有改动（避免主 Agent 去复核不存在的变更）', () => {
    const r = buildSubagentFailureResult('Verify', 'timeout', 'TOOL_EXEC_TIMEOUT');
    expect(r.content).not.toContain('has_edits');
    expect(r.content).not.toContain('[edited files');
    expect(r.content).not.toContain('已经落盘');
    expect(r.display).not.toHaveProperty('editedFiles');
  });
});

describe('M5-B1 · 失败子代理也要触发验证门（修复前零开销放行）', () => {
  it('子代理已改文件后失败 → 收尾前必须注入验证门提示，且带上改动清单', async () => {
    const provider = new ScriptedProvider();
    provider.push(agentTurn());
    provider.push(textTurn('done')); // 第 1 次收尾 → 应被门拦下
    provider.push(textTurn('ok')); // 门后回复
    provider.push(textTurn('final'));

    const loop = makeLoop(provider, new FailingAgentTool(['src/a.ts']));
    const result = await loop.send('refactor it');

    expect(result.ok).toBe(true);
    const gatePrompts = loop
      .getHistorySnapshot()
      .filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('[Verification Gate]'));
    expect(gatePrompts.length).toBeGreaterThan(0);
    expect(String(gatePrompts[0]!.content)).toContain('src/a.ts');
  });

  it('同一场景下工具结果本身也带上改动清单（主 Agent 无需重读）', async () => {
    const provider = new ScriptedProvider();
    provider.push(agentTurn());
    provider.push(textTurn('done'));
    provider.push(textTurn('ok'));
    provider.push(textTurn('final'));

    const loop = makeLoop(provider, new FailingAgentTool(['src/a.ts']));
    await loop.send('refactor it');

    const toolMsg = loop.getHistorySnapshot().find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toContain('[edited files: src/a.ts]');
    expect(String(toolMsg?.content)).toContain('[commands: npm run build]');
  });

  it('子代理零改动时不做无谓拦截（没有可验证的变更）', async () => {
    const provider = new ScriptedProvider();
    provider.push(agentTurn());
    provider.push(textTurn('done'));
    // 只有 2 个脚本：若被误拦，第 2 轮会拿到空脚本并提前结束
    const loop = makeLoop(provider, new FailingAgentTool([]));
    await loop.send('explore only');

    const gatePrompts = loop
      .getHistorySnapshot()
      .filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('[Verification Gate]'));
    expect(gatePrompts).toHaveLength(0);
    expect(provider.calls.length).toBe(2);
  });
});
