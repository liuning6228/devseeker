/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import { ApplyPatchTool } from '../../src/core/tools/apply_patch.js';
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

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };
  private readonly scripts: StreamEvent[][] = [];
  calls = 0;
  push(events: StreamEvent[]) { this.scripts.push(events); }
  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    this.calls++;
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }
  async probe(): Promise<ProbeResult> { return { ok: true, latencyMs: 0 }; }
  updateApiKey(): void { /* noop */ }
  async countTokens(): Promise<number> { return 0; }
}

function fakeAgentTool(): ITool<Record<string, unknown>, ToolResult> & { calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  return {
    name: 'Agent',
    description: 'fake reviewer dispatcher',
    parameters: { type: 'object', properties: {}, required: [] },
    safetyLevel: 'network',
    executionTimeoutMs: 20_000,
    calls,
    async execute(args): Promise<ToolResult> {
      calls.push(args);
      return {
        ok: true,
        content: '结论：需修复\nBlocking:\n- src/a.ts#L1 缺少导出说明',
      };
    },
  };
}

function toolTurnFor(patch: string): StreamEvent[] {
  return [
    { type: 'tool_start', id: 'p1', name: 'apply_patch' },
    { type: 'tool_args_delta', id: 'p1', partial: JSON.stringify({ patch }) },
    { type: 'tool_end', id: 'p1' },
    { type: 'done', reason: 'tool_use' },
  ];
}

const PATCH = [
  '*** Begin Patch',
  '*** Add File: src/a.ts',
  '+export const a = 1;',
  '*** Add File: src/b.ts',
  '+export const b = 2;',
  '*** End Patch',
].join('\n');

describe('TaskLoop WP-08 auto review', () => {
  it('多文件编辑收尾前触发一次只读 reviewer，并把报告注入下一轮', async () => {
    const prevVscodeTest = process.env.VSCODE_IN_TEST;
    process.env.VSCODE_IN_TEST = '1';
    const root = await mkdtemp(join(tmpdir(), 'devseeker-autoreview-'));
    try {
      initLogger({ logDir: join(root, '.logs'), level: 'error', dev: false });
      const registry = new ToolRegistry();
      registry.register(new ApplyPatchTool());
      const agent = fakeAgentTool();
      registry.register(agent);
      const provider = new ScriptedProvider();
      provider.push(toolTurnFor(PATCH));
      provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);
      provider.push([{ type: 'text_delta', text: '已处理 review' }, { type: 'done', reason: 'stop' }]);

      const loop = new TaskLoop({
        provider,
        toolRegistry: registry,
        systemPrompt: 'test',
        workspaceRoot: root,
        maxTurns: 10,
        verification: { config: { ...DEFAULT_VERIFICATION_CONFIG, gate: 'off' } },
        review: { enabled: true, minEditedFiles: 2, timeoutMs: 5000 },
      });
      const result = await loop.send('新增两个模块');
      expect(result.ok).toBe(true);
      expect(agent.calls).toHaveLength(1);
      expect(agent.calls[0]?.['subagent_type']).toBe('reviewer');
      expect(agent.calls[0]?.['preset']).toBe('reviewer');
      expect(provider.calls).toBe(3);
      const history = JSON.stringify(loop.getHistorySnapshot());
      expect(history).toContain('[Auto Review]');
      expect(history).toContain('<auto_review>');
      expect(history).toContain('src/a.ts#L1');
    } finally {
      if (prevVscodeTest === undefined) delete process.env.VSCODE_IN_TEST;
      else process.env.VSCODE_IN_TEST = prevVscodeTest;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('编辑文件数低于阈值时不触发 review', async () => {
    const prevVscodeTest = process.env.VSCODE_IN_TEST;
    process.env.VSCODE_IN_TEST = '1';
    const root = await mkdtemp(join(tmpdir(), 'devseeker-autoreview-'));
    try {
      initLogger({ logDir: join(root, '.logs'), level: 'error', dev: false });
      const registry = new ToolRegistry();
      registry.register(new ApplyPatchTool());
      const agent = fakeAgentTool();
      registry.register(agent);
      const provider = new ScriptedProvider();
      provider.push(toolTurnFor([
        '*** Begin Patch',
        '*** Add File: src/only.ts',
        '+export const only = 1;',
        '*** End Patch',
      ].join('\n')));
      provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

      const loop = new TaskLoop({
        provider,
        toolRegistry: registry,
        systemPrompt: 'test',
        workspaceRoot: root,
        maxTurns: 10,
        verification: { config: { ...DEFAULT_VERIFICATION_CONFIG, gate: 'off' } },
        review: { enabled: true, minEditedFiles: 2, timeoutMs: 5000 },
      });
      const result = await loop.send('新增一个模块');
      expect(result.ok).toBe(true);
      expect(agent.calls).toHaveLength(0);
      expect(provider.calls).toBe(2);
    } finally {
      if (prevVscodeTest === undefined) delete process.env.VSCODE_IN_TEST;
      else process.env.VSCODE_IN_TEST = prevVscodeTest;
      await rm(root, { recursive: true, force: true });
    }
  });
});
