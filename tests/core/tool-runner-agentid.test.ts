/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * v3.1.1 · ToolRunner 必须把 agentId 透传到 ToolContext。
 *
 * 这是成员身份、终端/浏览器隔离、澄清/证据/评审工具的共同前提。
 */

import { describe, expect, it } from 'vitest';
import {
  IDENTITY_REQUIRED_TOOLS,
  ToolRegistry,
  ToolRunner,
} from '../../src/core/tools/registry.js';
import type { ITool, ToolContext, ToolResult } from '../../src/core/tools/types.js';

function captureTool(seen: Array<string | undefined>): ITool {
  return {
    name: 'capture',
    description: 'capture agentId',
    parameters: { type: 'object', properties: {} },
    safetyLevel: 'read_only',
    async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      seen.push(ctx.agentId);
      return { ok: true, content: 'ok' };
    },
  };
}

function baseOpts(agentId?: string) {
  return {
    toolCallId: 'c1',
    name: 'capture',
    args: {},
    workspaceRoot: undefined,
    signal: new AbortController().signal,
    taskId: 't1',
    ...(agentId ? { agentId } : {}),
  };
}

describe('ToolRunner · agentId 透传', () => {
  it('passes the caller agentId into ToolContext', async () => {
    const seen: Array<string | undefined> = [];
    const registry = new ToolRegistry();
    registry.register(captureTool(seen));
    const runner = new ToolRunner(registry);
    const r = await runner.run(baseOpts('member-1'));
    expect(r.ok).toBe(true);
    expect(seen).toEqual(['member-1']);
  });

  it('leaves agentId undefined when caller does not provide one', async () => {
    const seen: Array<string | undefined> = [];
    const registry = new ToolRegistry();
    registry.register(captureTool(seen));
    const runner = new ToolRunner(registry);
    await runner.run(baseOpts());
    expect(seen).toEqual([undefined]);
  });

  it('marks identity-sensitive tools for missing-agent diagnostics', () => {
    for (const name of [
      'send_message',
      'request_clarification',
      'report_task_evidence',
      'submit_review',
      'assign_task',
      'list_agents',
      'wait_agent',
      'interrupt_agent',
    ]) {
      expect(IDENTITY_REQUIRED_TOOLS.has(name), name).toBe(true);
    }
    expect(IDENTITY_REQUIRED_TOOLS.has('read_file')).toBe(false);
  });
});
