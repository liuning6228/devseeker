/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { MemberRuntime } from '../../src/core/collab/member-runtime.js';

describe('MemberRuntime 任务超时', () => {
  it('到期触发 onInterrupt，执行结束后回到 idle', async () => {
    let interrupted = false;
    const runtime = new MemberRuntime({
      agentId: 'timeout-agent',
      displayName: 'TimeoutAgent',
      taskTimeoutMs: 20,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { ok: false, summary: '', error: 'aborted after timeout' };
      },
      onInterrupt: () => {
        interrupted = true;
      },
    });

    runtime.submit({ id: 't1', prompt: 'long task', kind: 'assign', createdAt: 1 });
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(interrupted).toBe(true);
    expect(await runtime.waitForIdle(500)).toBe(true);
    expect(runtime.snapshot().state).toBe('idle');
  });

  it('正常结束会清理超时定时器', async () => {
    let interrupted = false;
    const runtime = new MemberRuntime({
      agentId: 'fast-agent',
      displayName: 'FastAgent',
      taskTimeoutMs: 20,
      execute: async () => ({ ok: true, summary: 'done' }),
      onInterrupt: () => {
        interrupted = true;
      },
    });
    runtime.submit({ id: 't1', prompt: 'fast', kind: 'assign', createdAt: 1 });
    expect(await runtime.waitForIdle(500)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(interrupted).toBe(false);
  });
});
