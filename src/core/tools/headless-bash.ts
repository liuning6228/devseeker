/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11 · Headless bash 工具：不依赖 VSCode 的 child_process 执行器。
 * 供 CLI / Headless Runtime / evals 使用，能力刻意保持最小：
 * - 工作区相对 cwd 校验 + 黑名单拒绝（复用 safety-classifier）
 * - 超时/中止终止整棵进程树，输出上限 32KB
 */

import { spawn } from 'node:child_process';
import { platform } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';
import { classifyCommand, findBlacklistReason } from './safety-classifier.js';
import { createProcessTreeTerminator } from './process-kill.js';
import { sanitizeSandboxEnv } from './os-sandbox.js';
import { isInsideWorkspace, safeRealpath } from './workspace-path.js';

const MAX_OUTPUT_BYTES = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface HeadlessBashArgs {
  command: string;
  cwd?: string;
  timeout_ms?: number;
}

const parameters = {
  type: 'object',
  properties: {
    command: { type: 'string', description: '要执行的 shell 命令（单行）' },
    cwd: { type: 'string', description: '工作目录，相对路径相对于工作区根，缺省 = 工作区根' },
    timeout_ms: { type: 'integer', minimum: 1000, maximum: 300_000 },
  },
  required: ['command'],
  additionalProperties: false,
} as const;

export class HeadlessBashTool implements ITool<HeadlessBashArgs, ToolResult> {
  readonly name = 'bash';
  readonly description = '在工作区根执行单行 shell 命令（Headless/CLI 版本，不依赖 VSCode 终端）。';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'destructive';
  readonly executionTimeoutMs = 300_000;

  async execute(args: HeadlessBashArgs, ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args.command !== 'string' || !args.command.trim()) {
      return { ok: false, content: 'Error: command 不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const command = args.command.trim();
    const safety = classifyCommand(command);
    if (safety === 'blacklisted') {
      return {
        ok: false,
        content: `Error: 命令被安全策略拒绝：${findBlacklistReason(command) ?? 'command blacklisted'}`,
        errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
      };
    }
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    if (!ctx.workspaceRoot) {
      return { ok: false, content: 'Error: 未打开工作区', errorCode: ErrorCodes.TOOL_EXEC_PERMISSION_DENIED };
    }
    const root = await safeRealpath(ctx.workspaceRoot);
    const requestedCwd = args.cwd ? resolvePath(root, args.cwd) : root;
    const cwd = await safeRealpath(requestedCwd);
    if (cwd !== root && !isInsideWorkspace(root, cwd)) {
      return { ok: false, content: 'Error: cwd 必须在工作区内', errorCode: ErrorCodes.TOOL_PATH_INVALID };
    }
    const timeoutMs = Math.min(
      300_000,
      Math.max(1000, Math.floor(typeof args.timeout_ms === 'number' ? args.timeout_ms : DEFAULT_TIMEOUT_MS)),
    );
    const isWin = platform() === 'win32';
    const shell = isWin ? 'powershell.exe' : (process.env.SHELL || '/bin/sh');
    const shellArgs = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', command]
      : ['-c', command];

    return await new Promise<ToolResult>((resolve) => {
      let output = '';
      let finished = false;
      let timedOut = false;
      const child = spawn(shell, shellArgs, {
        cwd,
        env: sanitizeSandboxEnv(process.env),
        windowsHide: true,
        detached: platform() !== 'win32',
      });
      const terminator = child.pid !== undefined ? createProcessTreeTerminator(child.pid) : undefined;
      const kill = (): void => {
        if (terminator) terminator.kill('SIGKILL');
        else {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      timer.unref?.();
      const onAbort = (): void => kill();
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      const append = (buf: Buffer): void => {
        if (output.length >= MAX_OUTPUT_BYTES) return;
        const next = output + buf.toString('utf8');
        output = next.length > MAX_OUTPUT_BYTES ? next.slice(0, MAX_OUTPUT_BYTES) + '\n...[output truncated]' : next;
      };
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);
      const finish = (ok: boolean, exitCode: number | null, errorCode?: string): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        terminator?.dispose();
        resolve({
          ok,
          content: `$ ${command}\nexit=${exitCode ?? 'unknown'}${timedOut ? ' [timeout]' : ''}\n---\n${output}`,
          ...(errorCode ? { errorCode } : {}),
        });
      };
      child.on('error', (err) => {
        output += `\n[spawn error] ${err.message}`;
        finish(false, null, ErrorCodes.TOOL_EXEC_FAILED);
      });
      child.on('close', (code, signal) => {
        if (ctx.signal.aborted) {
          finish(false, null, ErrorCodes.TASK_LOOP_ABORTED);
        } else if (timedOut) {
          finish(false, code, ErrorCodes.TOOL_EXEC_TIMEOUT);
        } else if (signal) {
          finish(false, code, ErrorCodes.TOOL_EXEC_FAILED);
        } else {
          finish(code === 0, code, code === 0 ? undefined : ErrorCodes.TOOL_EXEC_FAILED);
        }
      });
    });
  }
}
