/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M6-3 白盒回归 · 资源收尾（CODE-REVIEW-0.9.9 D-05 / D-10 / D-11）
 *
 * - D-05：`TerminalProcess.run()` 的 Promise 无人接管 → 终端失效时未处理拒绝，且 completed 永不发射；
 * - D-10：`combineAbortSignals` 向任务级 signal 加监听且不移除 → 长会话监听器累积；
 * - D-11：child_process 降级路径超时不带 `timedOut` → bash 归类成普通失败而非 TOOL.EXEC.TIMEOUT。
 *
 * D-09（loop 心跳定时器移入 finally）由既有 loop 用例覆盖。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { getEventListeners } from 'node:events';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  TerminalProcess,
  VscodeTerminalManager,
  superviseRun,
  type TerminalCompletionDetails,
} from '../../src/core/tools/vscode-terminal.js';
import { combineAbortSignals } from '../../src/core/context/manager.js';
import { initLogger } from '../../src/infra/logger.js';
import { makeTempDir } from '../helpers/tmp.js';

beforeEach(() => {
  initLogger({ logDir: path.join(os.tmpdir(), 'devseeker-test-logs'), level: 'error', dev: false });
});

describe('D-05 · superviseRun 接管 run() 拒绝', () => {
  it('executeCommand 抛错 → 转为 completed(exitCode 1) + 诊断行，不留未处理拒绝', async () => {
    const terminal = {
      shellIntegration: {
        executeCommand: () => {
          throw new Error('terminal disposed');
        },
      },
    } as unknown as Parameters<TerminalProcess['run']>[0];

    const proc = new TerminalProcess();
    const lines: string[] = [];
    proc.on('line', (l) => lines.push(l));
    const completed = new Promise<TerminalCompletionDetails>((resolve) => {
      proc.once('completed', (d) => resolve(d ?? {}));
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown): void => {
      unhandled.push(r);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      superviseRun(proc, proc.run(terminal, 'echo hi'), 'echo hi');
      const details = await completed;
      expect(details.exitCode).toBe(1);
      expect(lines.join('\n')).toContain('terminal disposed');
      // 给事件循环一轮，确认没有冒出未处理拒绝
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('D-10 · combineAbortSignals 不泄漏上游监听', () => {
  it('dispose 后任务级 signal 上的监听数回到基线（多次压缩不累积）', () => {
    const task = new AbortController();
    const base = getEventListeners(task.signal, 'abort').length;
    for (let i = 0; i < 20; i++) {
      const combined = combineAbortSignals(task.signal, new AbortController().signal);
      combined.dispose();
    }
    expect(getEventListeners(task.signal, 'abort').length).toBe(base);
  });

  it('任一上游 abort → 合成 signal abort，并自动摘除另一侧监听', () => {
    const task = new AbortController();
    const timeout = new AbortController();
    const combined = combineAbortSignals(task.signal, timeout.signal);
    expect(combined.signal.aborted).toBe(false);
    timeout.abort();
    expect(combined.signal.aborted).toBe(true);
    expect(getEventListeners(task.signal, 'abort').length).toBe(0);
  });

  it('上游已 abort → 直接返回已 abort 的 signal，不挂监听', () => {
    const task = new AbortController();
    task.abort();
    const other = new AbortController();
    const combined = combineAbortSignals(task.signal, other.signal);
    expect(combined.signal.aborted).toBe(true);
    expect(getEventListeners(other.signal, 'abort').length).toBe(0);
  });
});

describe('D-11 · child_process 降级超时带 timedOut', () => {
  it('多行命令走降级路径，超时结果标记 timedOut=true', async () => {
    const cwd = await makeTempDir('m6-3-fallback-');
    // 多行命令强制走 runCommandFallback
    const command = 'node -e "setTimeout(() => {}, 10000)"\nnode -v';
    const mgr = new VscodeTerminalManager();
    try {
      const r = await mgr.runCommand({ command, cwd, timeoutMs: 500 });
      expect(r.timedOut).toBe(true);
      expect(r.exitCode).toBeNull();
    } finally {
      mgr.dispose();
    }
  }, 20_000);
});
