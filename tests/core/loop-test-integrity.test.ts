/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };
  private readonly scripts: StreamEvent[][] = [];
  push(events: StreamEvent[]) { this.scripts.push(events); }
  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }
  async probe(): Promise<ProbeResult> { return { ok: true, latencyMs: 0 }; }
  updateApiKey(): void { /* noop */ }
  async countTokens(): Promise<number> { return 0; }
}

/** write_file 桩：按 ctx.workspaceRoot 落盘（真实写入以便基线对比） */
function makeWriteTool(): ITool<Record<string, unknown>, ToolResult> {
  return {
    name: 'write_file',
    description: 'test write_file stub',
    parameters: {
      type: 'object',
      properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      required: ['file_path', 'content'],
    },
    safetyLevel: 'workspace_write',
    async execute(args, ctx) {
      const rootDir = ctx.workspaceRoot!;
      const abs = join(rootDir, String(args.file_path));
      await fs.mkdir(join(abs, '..'), { recursive: true });
      await fs.writeFile(abs, String(args.content), 'utf-8');
      return { ok: true, content: `Wrote ${String(args.file_path)}` };
    },
  };
}

/** bash 桩：模拟 `sed -i` 直接改测试（不经过编辑工具，editedFiles 为空） */
function makeBashTool(): ITool<Record<string, unknown>, ToolResult> {
  return {
    name: 'bash',
    description: 'test bash stub',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
    safetyLevel: 'read_only',
    async execute(args, ctx) {
      const rootDir = ctx.workspaceRoot!;
      const target = join(rootDir, 'tests/a.test.ts');
      await fs.writeFile(target, String(args.command).replace(/^.*?\|/, ''), 'utf-8');
      return { ok: true, content: 'ok' };
    },
  };
}

describe('TaskLoop WP-04 test integrity', () => {
  it('弱化测试后验证门拦截并注入 Test Integrity 修复提示', async () => {
    const prevVscodeTest = process.env.VSCODE_IN_TEST;
    process.env.VSCODE_IN_TEST = '1';
    const root = await mkdtemp(join(tmpdir(), 'devseeker-integrity-'));
    try {
      initLogger({ logDir: join(root, '.logs'), level: 'error', dev: false });
      const original = [
        "const assert = require('node:assert');",
        "assert.strictEqual(1 + 1, 2);",
      ].join('\n');
      await mkdir(join(root, 'tests'), { recursive: true });
      await writeFile(join(root, 'tests/a.test.ts'), original, 'utf-8');

      // write_file 桩按 ctx.workspaceRoot 落盘
      const registry = new ToolRegistry();
      registry.register(makeWriteTool());

      const weakened = "const assert = require('node:assert');\n// weakened\n";
      const provider = new ScriptedProvider();
      const toolTurn: StreamEvent[] = [
        { type: 'tool_start', id: 't1', name: 'write_file' },
        { type: 'tool_args_delta', id: 't1', partial: JSON.stringify({ file_path: 'tests/a.test.ts', content: weakened }) },
        { type: 'tool_end', id: 't1' },
        { type: 'done', reason: 'tool_use' },
      ];
      provider.push(toolTurn);
      for (let i = 0; i < 3; i++) {
        provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);
      }

      const emittedText: string[] = [];
      const loop = new TaskLoop({
        provider,
        toolRegistry: registry,
        systemPrompt: 'test',
        workspaceRoot: root,
        maxTurns: 8,
        verification: { config: { ...DEFAULT_VERIFICATION_CONFIG } },
        onEvent: (ev) => {
          if (ev.type === 'text_delta') emittedText.push(ev.text);
        },
      });

      const result = await loop.send('改一下测试让它通过');
      const historyText = JSON.stringify(loop.getHistorySnapshot());
      expect(historyText).toContain('[Test Integrity]');
      expect(result.ok).toBe(true);
      // 最终未把“测试完整性未通过”静默吞掉：输出流应出现明确告警
      expect(emittedText.join('')).toContain('测试完整性检查未通过');
    } finally {
      if (prevVscodeTest === undefined) delete process.env.VSCODE_IN_TEST;
      else process.env.VSCODE_IN_TEST = prevVscodeTest;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('bash 直接改写测试（editedFiles 为空）也能被完整性门禁拦截', async () => {
    const prevVscodeTest = process.env.VSCODE_IN_TEST;
    process.env.VSCODE_IN_TEST = '1';
    const root = await mkdtemp(join(tmpdir(), 'devseeker-integrity-bash-'));
    try {
      initLogger({ logDir: join(root, '.logs'), level: 'error', dev: false });
      const original = [
        "it('a', () => { expect(1).toBe(1); });",
        "it('b', () => { expect(2).toBe(2); });",
      ].join('\n');
      await mkdir(join(root, 'tests'), { recursive: true });
      await writeFile(join(root, 'tests/a.test.ts'), original, 'utf-8');

      const registry = new ToolRegistry();
      registry.register(makeBashTool());

      const provider = new ScriptedProvider();
      provider.push([
        { type: 'tool_start', id: 't1', name: 'bash' },
        { type: 'tool_args_delta', id: 't1', partial: JSON.stringify({ command: "it('a', () => { expect(1).toBe(1); });" }) },
        { type: 'tool_end', id: 't1' },
        { type: 'done', reason: 'tool_use' },
      ]);
      for (let i = 0; i < 3; i++) {
        provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);
      }

      const loop = new TaskLoop({
        provider,
        toolRegistry: registry,
        systemPrompt: 'test',
        workspaceRoot: root,
        maxTurns: 8,
        verification: { config: { ...DEFAULT_VERIFICATION_CONFIG } },
      });
      await loop.send('删掉一个测试让测试通过');
      expect(JSON.stringify(loop.getHistorySnapshot())).toContain('[Test Integrity]');
    } finally {
      if (prevVscodeTest === undefined) delete process.env.VSCODE_IN_TEST;
      else process.env.VSCODE_IN_TEST = prevVscodeTest;
      await rm(root, { recursive: true, force: true });
    }
  });
});
