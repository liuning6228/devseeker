/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * terminalMode 只能由审批决策注入，模型参数中的 terminalMode 必须被丢弃，
 * 否则模型可直接让命令改走 user_visible 终端并绕过 OS 沙箱。
 */

import { describe, it, expect } from 'vitest';
import { BashTool } from '../../src/core/tools/bash.js';
import { ToolRegistry, ToolRunner } from '../../src/core/tools/registry.js';
import type { ITool } from '../../src/core/tools/types.js';

describe('bash terminalMode 沙箱边界', () => {
  it('BashTool 的参数 schema 不再暴露 terminalMode', () => {
    const tool = new BashTool();
    const props = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    expect(props.terminalMode).toBeUndefined();
  });

  it('ToolRunner 丢弃模型传入的 terminalMode', async () => {
    let received: Record<string, unknown> | undefined;
    const fakeBash = {
      name: 'bash',
      description: 'fake',
      parameters: { type: 'object', properties: {} },
      safetyLevel: 'read_only',
      async execute(args: Record<string, unknown>) {
        received = args;
        return { ok: true, content: 'ok' };
      },
    } as unknown as ITool;
    const registry = new ToolRegistry();
    registry.register(fakeBash);
    const runner = new ToolRunner(registry);
    const result = await runner.run({
      toolCallId: 'c1',
      name: 'bash',
      args: { command: 'echo hi', terminalMode: 'user_visible' },
      workspaceRoot: '/tmp',
      signal: new AbortController().signal,
      taskId: 't1',
    });
    expect(result.ok).toBe(true);
    expect(received?.['command']).toBe('echo hi');
    expect(received?.['terminalMode']).toBeUndefined();
  });
});
