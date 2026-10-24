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
import { platform } from 'node:os';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('process.kill');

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
