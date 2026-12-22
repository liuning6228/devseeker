/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · bash 降级路径超时必须尽快收口
 *
 * 修复前：多行走 runCommandFallback；超时只 child.kill('SIGTERM') 杀外层 shell，
 * 孙进程继续持有 stdout/stderr 管道导致 close 不来，150ms 超时实际 ~2s 才返回。
 * 修复后：POSIX 下 detached 独立进程组 + kill(-pid) 整组终止（带 2s SIGKILL 兜底），
 * 并用 settle 兜底定时器保证即便 close 不来也能及时返回。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { VscodeTerminalManager } from '../../src/core/tools/vscode-terminal.js';
import { initLogger } from '../../src/infra/logger.js';

let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dualmind-vterm-fallback-'));
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

describe.skipIf(process.platform === 'win32')('回归 · bash 降级路径 timeout 生效', () => {
  it('timeoutMs=150 的多行命令会整组终止并尽快返回，不被孙进程 stdio 拖住', async () => {
    const mgr = new VscodeTerminalManager();
    try {
      const command = 'sleep 2 &\nsleep 2';
      const started = Date.now();
      const r = await mgr.runCommand({ command, cwd: tmpRoot, timeoutMs: 150 });
      const elapsed = Date.now() - started;

      expect(r.timedOut).toBe(true);
      // 修复前 ~2s（等孙进程自然结束）；修复后应接近 timeoutMs
      expect(elapsed).toBeLessThan(1200);
    } finally {
      mgr.dispose();
    }
  }, 15_000);
});
