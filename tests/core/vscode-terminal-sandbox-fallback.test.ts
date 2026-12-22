/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · 沙箱前台/后台命令统一走 child_process 降级
 *
 * 背景：VS Code shell integration 的 execution.read()/结束事件可能在命令已完成时仍不触发，
 * 旧实现要等满 120s timeout；改为沙箱模式不依赖 VS Code 终端后应立即可靠返回，
 * 且不创建/占用沙箱终端。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { VscodeTerminalManager } from '../../src/core/tools/vscode-terminal.js';
import { initLogger } from '../../src/infra/logger.js';

let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dualmind-vterm-sandbox-'));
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

describe('沙箱命令走 child_process 降级', () => {
  it('单行 runCommand 不依赖 VS Code 终端，输出与退出码正确', async () => {
    const mgr = new VscodeTerminalManager();
    try {
      const r = await mgr.runCommand({
        command: 'node -e "process.stdout.write(\'sandbox-ok\')"',
        cwd: tmpRoot,
        timeoutMs: 5_000,
      });
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain('sandbox-ok');
      expect((mgr as any).sandboxTerminals.size).toBe(0);
    } finally {
      mgr.dispose();
    }
  }, 15_000);

  it('后台 spawn 单行命令走 child_process 降级，waitFor 可取完整输出', async () => {
    const mgr = new VscodeTerminalManager();
    try {
      const snap = await mgr.spawn({
        command: 'node -e "setTimeout(()=>process.stdout.write(\'bg-ok\'),20)"',
        cwd: tmpRoot,
        timeoutMs: 5_000,
      });
      const final = await mgr.waitFor(snap.id, 10_000);
      expect(final?.status).toBe('exited');
      expect(final?.exitCode).toBe(0);
      expect(final?.output).toContain('bg-ok');
      expect((mgr as any).sandboxTerminals.size).toBe(0);
    } finally {
      mgr.dispose();
    }
  }, 15_000);
});
