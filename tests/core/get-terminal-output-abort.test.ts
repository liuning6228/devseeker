/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · get_terminal_output(wait_seconds) 必须响应 Stop（AbortSignal）
 *
 * 修复前：直接 await pool.waitFor，未与 ctx.signal 竞速，Stop 后仍等满 wait_seconds（最长 600s）。
 * 修复后：abort 后立即返回 TASK.LOOP.ABORTED；signal 已中止时根本不会进入等待。
 */

import { describe, it, expect } from 'vitest';
import { GetTerminalOutputTool } from '../../src/core/tools/get_terminal_output.js';
import { ErrorCodes } from '../../src/core/errors/index.js';
import type { TerminalSnapshot } from '../../src/core/tools/terminal-pool.js';

function makePool() {
  const baseSnapshot: TerminalSnapshot = {
    id: 't1',
    status: 'running',
    command: 'sleep 10',
    cwd: '/tmp',
    exitCode: null,
    signal: null,
    byteCount: 0,
    truncated: false,
    output: '',
    elapsedMs: 0,
    startedAt: Date.now(),
    classify: 'safe',
  };
  let waitCalls = 0;
  const pool: any = {
    get: () => baseSnapshot,
    waitFor: (_id: string, ms: number, signal?: AbortSignal) => {
      waitCalls += 1;
      return new Promise<TerminalSnapshot | undefined>((resolve) => {
        if (signal?.aborted) {
          resolve(undefined);
          return;
        }
        const timer = setTimeout(
          () => resolve({ ...baseSnapshot, status: 'exited', exitCode: 0 }),
          ms,
        );
        const onAbort = () => {
          clearTimeout(timer);
          resolve(undefined);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    kill: () => {},
  };
  return { pool, waitCalls: () => waitCalls };
}

describe('回归 · get_terminal_output 等待可被 Stop 中断', () => {
  it('等待中 50ms abort → 立即返回 TASK.LOOP.ABORTED，不等满 1s', async () => {
    const { pool } = makePool();
    const tool = new GetTerminalOutputTool({ terminalManager: pool });
    const ac = new AbortController();
    const started = Date.now();
    const pending = tool.execute(
      { terminal_id: 't1', wait_seconds: 1 },
      { workspaceRoot: '/tmp', signal: ac.signal, taskId: 't', toolCallId: 'c' },
    );
    setTimeout(() => ac.abort(), 50);
    const result = await pending;
    const elapsed = Date.now() - started;

    expect(ac.signal.aborted).toBe(true);
    expect(elapsed).toBeLessThan(500);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.TASK_LOOP_ABORTED);
  });

  it('调用前 signal 已中止 → 直接返回，不进入 waitFor', async () => {
    const { pool, waitCalls } = makePool();
    const tool = new GetTerminalOutputTool({ terminalManager: pool });
    const ac = new AbortController();
    ac.abort();
    const started = Date.now();
    const result = await tool.execute(
      { terminal_id: 't1', wait_seconds: 1 },
      { workspaceRoot: '/tmp', signal: ac.signal, taskId: 't', toolCallId: 'c' },
    );
    expect(Date.now() - started).toBeLessThan(200);
    expect(waitCalls()).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.TASK_LOOP_ABORTED);
  });
});
