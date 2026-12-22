/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Windows 进程树终止（DESIGN §M9.6.2）
 *
 * 为什么需要单独一层：`TerminalPool` / `VSCodeTerminal` 都用包装 shell
 * （PowerShell 或 cmd）执行用户命令，于是**目标进程是孙子进程**，
 * `child.kill()` 只能杀掉包装 shell，真正的命令会变成孤儿继续跑。
 * Windows 上没有 POSIX 的进程组信号，唯一可用的整树终止是 `taskkill /F /T`。
 *
 * 刻意**不做「裸 PID 延时重试」**兜底：
 * - 重试触发时包装 shell 早已退出，`taskkill /PID <已死 PID>` 必然失败，
 *   对已经逃逸的孙子进程毫无作用；
 * - 更糟的是 PID 会被系统快速复用，重试可能误杀**无关进程**
 *   （包括随后新建的会话、甚至编辑器自身），把"清理"变成新的故障源。
 * 因此这里只提供一次性整树终止，结果记日志，由调用方决定是否还有后续动作。
 */

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { platform } from 'node:os';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('process.kill');
const IS_WIN = platform() === 'win32';

/**
 * 终止以 `pid` 为根的整棵进程树（`taskkill /F /T`）。
 *
 * - 仅在 win32 生效；其他平台直接返回（POSIX 由调用方走 SIGTERM → SIGKILL）。
 * - 同步执行：可在 `process.on('exit')` 回调里安全使用。
 * - 对已退出的 PID 返回非 0，只记 debug 日志，不抛错。
 */
export function killProcessTreeWindows(pid: number): void {
  if (platform() !== 'win32') return;
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    const r = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
      windowsHide: true,
      encoding: 'utf-8',
    });
    if (r.status !== 0) {
      log.debug({ pid, status: r.status, stderr: (r.stderr ?? '').trim() }, 'taskkill failed');
    }
  } catch (e) {
    log.warn({ pid, err: String(e) }, 'taskkill could not be spawned');
  }
}

/**
 * 收集 POSIX 后代进程 PID（不含 root 自身）。
 * 优先读 /proc（Linux，零子进程开销）；不可用时回退 `ps -eo pid=,ppid=`（macOS/BSD）。
 */
export function collectDescendantPids(rootPid: number): number[] {
  if (IS_WIN || !Number.isInteger(rootPid) || rootPid <= 0) return [];
  const childrenByParent = new Map<number, number[]>();

  const add = (pid: number, ppid: number): void => {
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) return;
    const list = childrenByParent.get(ppid);
    if (list) list.push(pid);
    else childrenByParent.set(ppid, [pid]);
  };

  let loadedFromProc = false;
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf-8');
        // 格式：pid (comm) state ppid ...；comm 可含空格/括号，取最后一个 ')' 之后解析
        const close = stat.lastIndexOf(')');
        if (close < 0) continue;
        const fields = stat.slice(close + 2).trim().split(/\s+/);
        const ppid = Number.parseInt(fields[1] ?? '', 10);
        add(Number.parseInt(name, 10), ppid);
        loadedFromProc = true;
      } catch {
        /* 进程可能已退出 */
      }
    }
  } catch {
    loadedFromProc = false;
  }

  if (!loadedFromProc) {
    try {
      const r = spawnSync('ps', ['-eo', 'pid=,ppid='], {
        encoding: 'utf-8',
        timeout: 1000,
        windowsHide: true,
      });
      if (r.status === 0 && r.stdout) {
        for (const line of r.stdout.split('\n')) {
          const m = line.trim().match(/^(\d+)\s+(\d+)$/);
          if (m) add(Number(m[1]), Number(m[2]));
        }
      }
    } catch {
      /* ps 不可用：仅能依赖进程组信号 */
    }
  }

  const out: number[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of childrenByParent.get(cur) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

export interface ProcessTreeTerminator {
  /** 向整棵树发送信号；Windows 始终走 taskkill /F /T 整树终止 */
  kill(signal?: NodeJS.Signals): void;
  /** 释放已缓存的 PID 集合（终止完成后调用，避免长时间持有） */
  dispose(): void;
}

/**
 * 跨平台整树终止器：缓存已发现的后代 PID，允许 SIGTERM → 短等待 → SIGKILL 两阶段。
 *
 * 为什么需要缓存：父进程先退出后，setsid 逃逸的后代会被 reparent 到 init，
 * 第二次再按 ppid 枚举就找不到了；第一次枚举到的集合保留到 SIGKILL 阶段。
 */
export function createProcessTreeTerminator(rootPid: number): ProcessTreeTerminator {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { kill(): void {}, dispose(): void {} };
  }
  if (IS_WIN) {
    return {
      kill(): void {
        killProcessTreeWindows(rootPid);
      },
      dispose(): void {},
    };
  }

  const known = new Set<number>([rootPid]);
  let disposed = false;
  return {
    kill(signal: NodeJS.Signals = 'SIGTERM'): void {
      if (disposed) return;
      for (const p of collectDescendantPids(rootPid)) known.add(p);
      // 进程组信号：detached 子进程为组长时一条 kill(-pgid) 覆盖整组
      try {
        process.kill(-rootPid, signal);
      } catch {
        /* 子进程不是组长或已退出 */
      }
      for (const pid of known) {
        try {
          process.kill(pid, signal);
        } catch {
          /* 进程已退出 */
        }
      }
    },
    dispose(): void {
      disposed = true;
      known.clear();
    },
  };
}
