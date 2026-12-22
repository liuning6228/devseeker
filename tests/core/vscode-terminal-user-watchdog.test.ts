/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Phase 2 · 用户可见终端 shell integration 无事件看门狗
 *
 * read()/结束事件双双挂死时，safe 命令在 watchdog 窗口内无任何事件 →
 * 自动切 child_process 重试并回调 onFallback。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as vscode from 'vscode';
import { VscodeTerminalManager } from '../../src/core/tools/vscode-terminal.js';
import { initLogger } from '../../src/infra/logger.js';
import * as os from 'node:os';
import * as path from 'node:path';

let originalCreateTerminal: unknown;

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
  originalCreateTerminal = (vscode.window as unknown as { createTerminal?: unknown }).createTerminal;
});

afterEach(() => {
  (vscode.window as unknown as { createTerminal?: unknown }).createTerminal = originalCreateTerminal;
});

function installHangingTerminal() {
  let disposed = 0;
  const fakeTerminal = {
    shellIntegration: {
      executeCommand: () => ({
        read: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<string>>(() => {
              /* 永不 resolve：模拟 shell integration 挂死 */
            }),
            return: () => Promise.resolve({ done: true, value: undefined }),
          }),
        }),
      }),
    },
    show: () => undefined,
    dispose: () => {
      disposed += 1;
    },
    exitStatus: undefined,
  };
  (vscode.window as unknown as { createTerminal: () => unknown }).createTerminal = () => fakeTerminal;
  return { fakeTerminal, disposedCount: () => disposed };
}

describe('VscodeTerminalManager · 用户终端看门狗', () => {
  it('safe 命令无事件超过 watchdogMs → 切 child_process 执行并通知降级', async () => {
    const { disposedCount } = installHangingTerminal();
    const fallbacks: string[] = [];
    const mgr = new VscodeTerminalManager({
      watchdogMs: 60,
      onFallback: (reason) => fallbacks.push(reason),
    });
    try {
      const started = Date.now();
      const r = await mgr.runCommandOnUserTerminal({
        command: 'echo watchdog-ok',
        cwd: os.tmpdir(),
        timeoutMs: 5_000,
      });
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain('watchdog-ok');
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(fallbacks).toContain('user-terminal-watchdog');
      expect(disposedCount()).toBeGreaterThanOrEqual(1);
    } finally {
      mgr.dispose();
    }
  }, 10_000);
});
