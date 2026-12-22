/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · TerminalPool.waitFor 支持 AbortSignal
 *
 * 中止后应立即返回 undefined，并清理内部定时器与 end 监听（不再把监听器留到 wait_seconds 结束）。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { TerminalPool } from '../../src/core/tools/terminal-pool.js';
import { initLogger } from '../../src/infra/logger.js';

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

describe('TerminalPool.waitFor · signal 取消', () => {
  it('等待中 abort 立即返回 undefined；调用前已 abort 也返回 undefined', async () => {
    const pool = new TerminalPool();
    try {
      const snap = await pool.spawn({
        command: 'node -e "setTimeout(()=>{}, 5000)"',
        cwd: os.tmpdir(),
      });
      const started = Date.now();
      const ac = new AbortController();
      const pending = pool.waitFor(snap.id, 10_000, ac.signal);
      setTimeout(() => ac.abort(), 50);
      const res = await pending;
      expect(res).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(800);

      const ac2 = new AbortController();
      ac2.abort();
      const res2 = await pool.waitFor(snap.id, 10_000, ac2.signal);
      expect(res2).toBeUndefined();
      pool.kill(snap.id);
    } finally {
      pool.dispose();
    }
  }, 15_000);
});
