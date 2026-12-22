/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * TerminalPool 单测（W7b4a）
 *
 * 覆盖：
 * - spawn 返回 running snapshot；waitFor 等待结束后 exited/exit=0
 * - 非零 exit 正确透出
 * - kill 正确转变为 killed
 * - list 返回所有 session
 * - dispose killAll 活跃 session
 * - classify 委托 safety-classifier
 * - 输出捕获 + truncated ring buffer
 *
 * 注意：跨平台用 node -e 做可移植命令。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { TerminalPool } from '../../src/core/tools/terminal-pool.js';
import { initLogger } from '../../src/infra/logger.js';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dualmind-termpool-'));
});

afterAll(async () => {
  // Windows 下子进程延迟释放 cwd 句柄；测试本身已完成，清理失败不影响结果
  await new Promise((r) => setTimeout(r, 500));
  try {
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    /* ignore: tmpdir will be cleaned by OS */
  }
}, 30_000);

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

describe('TerminalPool', () => {
  it('spawn → running → exited with exit=0 and stdout captured', async () => {
    const pool = new TerminalPool();
    try {
      const snap = await pool.spawn({
        command: 'node -e "process.stdout.write(\'hi-pool\')"',
        cwd: tmpRoot,
      });
      expect(snap.status).toBe('running');
      expect(snap.id).toMatch(/^term-/);

      const final = await pool.waitFor(snap.id, 10_000);
      expect(final).toBeDefined();
      expect(final!.status).toBe('exited');
      expect(final!.exitCode).toBe(0);
      expect(final!.output).toContain('hi-pool');
      expect(final!.endedAt).toBeGreaterThanOrEqual(final!.startedAt);
    } finally {
      pool.dispose();
    }
  }, 20_000);

  it('non-zero exit is captured', async () => {
    const pool = new TerminalPool();
    try {
      const snap = await pool.spawn({
        command: 'node -e "process.exit(7)"',
        cwd: tmpRoot,
      });
      const final = await pool.waitFor(snap.id, 10_000);
      expect(final!.status).toBe('exited');
      expect(final!.exitCode).toBe(7);
    } finally {
      pool.dispose();
    }
  }, 20_000);

  it('kill transitions to killed', async () => {
    const pool = new TerminalPool();
    try {
      // 注意：不要用「固定 sleep 后 kill」——慢机上固定等待会正好落在包装 shell
      // 正在创建子进程的窗口里，taskkill /T 的快照枚举与创建并发，子进程会逃逸成孤儿。
      // 改成等目标命令真的打印出 ready（说明整棵树已成形）再 kill。
      const snap = await pool.spawn({
        command: 'node -e "console.log(\'ready\'); setInterval(()=>{}, 1000)"',
        cwd: tmpRoot,
      });
      expect(snap.status).toBe('running');
      await waitForOutput(pool, snap.id, 'ready');
      const killed = pool.kill(snap.id);
      expect(killed).toBe(true);
      const final = await pool.waitFor(snap.id, 8_000);
      expect(final!.status === 'killed' || final!.status === 'exited').toBe(true);
    } finally {
      pool.dispose();
    }
  }, 30_000);

  it('kill returns false for unknown id', () => {
    const pool = new TerminalPool();
    try {
      expect(pool.kill('nope')).toBe(false);
    } finally {
      pool.dispose();
    }
  });

  it('list returns all sessions including exited', async () => {
    const pool = new TerminalPool();
    try {
      const a = await pool.spawn({
        command: 'node -e "process.exit(0)"',
        cwd: tmpRoot,
      });
      const b = await pool.spawn({
        command: 'node -e "process.exit(0)"',
        cwd: tmpRoot,
      });
      await pool.waitFor(a.id, 10_000);
      await pool.waitFor(b.id, 10_000);
      const list = pool.list();
      expect(list.length).toBe(2);
      expect(list.map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
    } finally {
      pool.dispose();
    }
  }, 20_000);

  it('get returns undefined for unknown id', () => {
    const pool = new TerminalPool();
    try {
      expect(pool.get('no-such-id')).toBeUndefined();
    } finally {
      pool.dispose();
    }
  });

  it('killAll kills running sessions and returns count', async () => {
    const pool = new TerminalPool();
    try {
      // 两个会话都先等到 ready（整棵树成形）再 killAll，理由同"kill transitions to killed"
      const a = await pool.spawn({
        command: 'node -e "console.log(\'ready\'); setInterval(()=>{}, 1000)"',
        cwd: tmpRoot,
      });
      const b = await pool.spawn({
        command: 'node -e "console.log(\'ready\'); setInterval(()=>{}, 1000)"',
        cwd: tmpRoot,
      });
      await waitForOutput(pool, a.id, 'ready');
      await waitForOutput(pool, b.id, 'ready');
      const n = pool.killAll();
      expect(n).toBe(2);
    } finally {
      pool.dispose();
    }
  }, 30_000);

  it('classify delegates to safety-classifier', async () => {
    const pool = new TerminalPool();
    try {
      const s = await pool.spawn({ command: 'rm -rf /', cwd: tmpRoot });
      expect(s.classify).toBe('blacklisted');
      // 命令会立即失败退出，等它结束再 dispose，不依赖 kill 的时序
      await pool.waitFor(s.id, 10_000);
    } finally {
      pool.dispose();
    }
  }, 20_000);

  it('waitFor times out gracefully on long-running session', async () => {
    const pool = new TerminalPool();
    try {
      const s = await pool.spawn({
        command: 'node -e "console.log(\'ready\'); setInterval(()=>{}, 1000)"',
        cwd: tmpRoot,
      });
      await waitForOutput(pool, s.id, 'ready');
      const snap = await pool.waitFor(s.id, 200);
      expect(snap).toBeDefined();
      expect(snap!.status).toBe('running'); // 200ms 不足以结束
      pool.kill(s.id);
    } finally {
      pool.dispose();
    }
  }, 30_000);

  it('waitFor returns undefined for unknown id', async () => {
    const pool = new TerminalPool();
    try {
      const r = await pool.waitFor('unknown', 100);
      expect(r).toBeUndefined();
    } finally {
      pool.dispose();
    }
  });

  it('captures stderr too', async () => {
    const pool = new TerminalPool();
    try {
      const s = await pool.spawn({
        command: 'node -e "process.stderr.write(\'err-line\'); process.exit(1)"',
        cwd: tmpRoot,
      });
      const final = await pool.waitFor(s.id, 10_000);
      expect(final!.output).toContain('err-line');
      expect(final!.exitCode).toBe(1);
    } finally {
      pool.dispose();
    }
  }, 15_000);

  it('timeout auto-kills session', async () => {
    const pool = new TerminalPool();
    try {
      const s = await pool.spawn({
        command: 'node -e "console.log(\'ready\'); setInterval(()=>{}, 1000)"',
        cwd: tmpRoot,
        // 超时要等目标命令真跑起来之后再触发（3s），否则计时器会落在启动窗口
        timeoutMs: 3000,
      });
      const final = await pool.waitFor(s.id, 20_000);
      expect(final!.status === 'killed' || final!.status === 'exited').toBe(true);
    } finally {
      pool.dispose();
    }
  }, 30_000);

  it('dispose prevents further spawn', async () => {
    const pool = new TerminalPool();
    pool.dispose();
    try {
      await pool.spawn({ command: 'node -v', cwd: tmpRoot });
      expect.fail('should throw');
    } catch (e) {
      expect((e as Error).message).toContain('disposed');
    }
  });

  it('empty command throws', async () => {
    const pool = new TerminalPool();
    try {
      await pool.spawn({ command: '   ', cwd: tmpRoot });
      expect.fail('should throw');
    } catch (e) {
      expect((e as Error).message).toContain('不能为空');
    } finally {
      pool.dispose();
    }
  });

  // 回归：包装 shell 方案下目标命令是**孙子进程**，只杀 shell 会把它留成孤儿
  // （表现为：kill 之后 node 继续跑，锁住 cwd，临时目录无法清理）。
  // 用「心跳文件是否继续增长」作为孙子进程是否存活的廉价探针（不依赖 WMI）。
  it.skipIf(process.platform !== 'win32')(
    'kill terminates the whole tree (grandchild stops too)',
    async () => {
      const script = path.join(tmpRoot, 'beat.cjs');
      const beat = path.join(tmpRoot, `beat-${Date.now()}.txt`);
      await fs.writeFile(
        script,
        "const fs=require('node:fs');setInterval(()=>fs.appendFileSync(process.argv[2],'x'),100);\n",
        'utf-8',
      );
      const pool = new TerminalPool();
      try {
        const snap = await pool.spawn({ command: `node "${script}" "${beat}"`, cwd: tmpRoot });
        // 等心跳真正开始写入，说明 node 已在 shell 之下跑起来
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && (await fileSize(beat)) === 0) {
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(await fileSize(beat)).toBeGreaterThan(0);

        expect(pool.kill(snap.id)).toBe(true);
        await new Promise((r) => setTimeout(r, 400));
        const afterKill = await fileSize(beat);
        await new Promise((r) => setTimeout(r, 800));
        // 孙子进程若存活，会在这 800ms 内继续追加
        expect(await fileSize(beat)).toBe(afterKill);
      } finally {
        pool.dispose();
      }
    },
    40_000,
  );

  it('registers a process-exit safety net and removes it on dispose', () => {
    const before = process.listenerCount('exit');
    const pool = new TerminalPool();
    expect(process.listenerCount('exit')).toBe(before + 1);
    pool.dispose();
    expect(process.listenerCount('exit')).toBe(before);
  });
});

async function fileSize(p: string): Promise<number> {
  try {
    return (await fs.stat(p)).size;
  } catch {
    return 0;
  }
}

/** 轮询直到会话输出里出现 `needle`（说明目标命令已在包装 shell 下真正跑起来） */
async function waitForOutput(
  pool: TerminalPool,
  id: string,
  needle: string,
  timeoutMs = 25_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pool.get(id)?.output.includes(needle)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`session ${id} 未在 ${timeoutMs}ms 内输出 ${needle}`);
}
