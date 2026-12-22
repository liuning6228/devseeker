/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HeadlessAgentRuntime,
  createHeadlessToolRegistry,
} from '../../src/core/runtime/headless-runtime.js';
import { resolveWriteTargets } from '../../src/core/tools/write-targets.js';
import { buildAutoReviewPrompt, formatAutoReviewMessage } from '../../src/core/task/auto-review.js';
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

describe('WP-11 · HeadlessAgentRuntime', () => {
  it('createHeadlessToolRegistry 暴露无 VSCode 的核心读写/补丁/bash 工具', () => {
    const reg = createHeadlessToolRegistry();
    for (const name of ['read_file', 'write_file', 'search_replace', 'apply_patch', 'list_dir', 'grep_code', 'bash']) {
      expect(reg.has(name), name).toBe(true);
    }
  });

  it('run 执行工具调用并返回最终文本/工具计数', async () => {
    const root = await mkdtemp(join(tmpdir(), 'headless-rt-'));
    try {
      initLogger({ logDir: join(root, '.logs'), level: 'error', dev: false });
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src/a.txt'), 'hello-headless\n', 'utf-8');
      const provider = new ScriptedProvider();
      provider.push([
        { type: 'tool_start', id: 'c1', name: 'read_file' },
        { type: 'tool_args_delta', id: 'c1', partial: JSON.stringify({ file_path: 'src/a.txt' }) },
        { type: 'tool_end', id: 'c1' },
        { type: 'done', reason: 'tool_use' },
      ]);
      provider.push([
        { type: 'text_delta', text: '读取完成：hello-headless' },
        { type: 'done', reason: 'stop' },
      ]);
      const runtime = new HeadlessAgentRuntime({ provider, workspaceRoot: root, maxTurns: 5 });
      const result = await runtime.run('读取 src/a.txt');
      expect(result.ok).toBe(true);
      expect(result.toolCallCount).toBe(1);
      expect(result.finalAssistantText).toContain('hello-headless');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('HeadlessBashTool 可执行只读命令', async () => {
    const root = await mkdtemp(join(tmpdir(), 'headless-bash-'));
    try {
      initLogger({ logDir: join(root, '.logs'), level: 'error', dev: false });
      const provider = new ScriptedProvider();
      provider.push([
        { type: 'tool_start', id: 'b1', name: 'bash' },
        { type: 'tool_args_delta', id: 'b1', partial: JSON.stringify({ command: 'echo headless-ok' }) },
        { type: 'tool_end', id: 'b1' },
        { type: 'done', reason: 'tool_use' },
      ]);
      provider.push([
        { type: 'text_delta', text: 'ok' },
        { type: 'done', reason: 'stop' },
      ]);
      const runtime = new HeadlessAgentRuntime({ provider, workspaceRoot: root, maxTurns: 5 });
      const result = await runtime.run('跑 echo');
      expect(result.ok).toBe(true);
      const history = JSON.stringify(runtime.getHistorySnapshot());
      expect(history).toContain('headless-ok');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('WP-11 · split helpers', () => {
  it('resolveWriteTargets 支持 apply_patch 多目标并拒绝越界', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-a',
      '+b',
      '*** Delete File: src/b.ts',
      '*** End Patch',
    ].join('\n');
    const targets = resolveWriteTargets('apply_patch', { patch }, '/ws');
    expect(targets.map((t) => t.relPath)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(targets[0]!.absPath).toBe(join('/ws', 'src/a.ts'));
    expect(resolveWriteTargets('write_file', { file_path: '../x' }, '/ws')).toEqual([]);
  });

  it('auto-review 纯文本构建包含目标/文件/输出约束', () => {
    const prompt = buildAutoReviewPrompt({ taskGoal: '重构 X', changedFiles: ['src/a.ts', 'src/b.ts'] });
    expect(prompt).toContain('任务目标：重构 X');
    expect(prompt).toContain('src/a.ts, src/b.ts');
    expect(prompt).toContain('Blocking');
    const msg = formatAutoReviewMessage('结论：LGTM');
    expect(msg).toContain('<auto_review>');
    expect(msg).toContain('结论：LGTM');
  });
});
