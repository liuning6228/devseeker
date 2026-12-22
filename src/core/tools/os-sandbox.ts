/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * OS 级沙箱（WP-10）：把 bash 命令包装进平台隔离运行时。
 *
 * - Linux：bubblewrap（bwrap）—— 根文件系统只读，仅工作区 + /tmp 可写，默认 unshare net；
 * - macOS：sandbox-exec（seatbelt profile）—— 默认只读，仅工作区 + /tmp 可写，可选禁网；
 * - Windows / 无后端：返回 none；mode='auto' 自动降级，mode='enforce' 失败关闭并报错。
 *
 * 本模块只负责纯逻辑（探测 + 构建 spawn 规格），不执行命令，便于单测。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { platform as osPlatform } from 'node:os';

export type OsSandboxMode = 'off' | 'auto' | 'enforce';
export type OsSandboxBackend = 'bwrap' | 'sandbox-exec' | 'none';
export type ActiveOsSandboxBackend = Exclude<OsSandboxBackend, 'none'>;

export interface OsSandboxOptions {
  mode: OsSandboxMode;
  allowNetwork?: boolean;
  /** 测试注入：强制指定后端 */
  backend?: OsSandboxBackend;
  /** 测试注入：命令可用性探测 */
  commandExists?: (cmd: string) => boolean;
}

export interface OsSandboxSpawnSpec {
  backend: ActiveOsSandboxBackend;
  file: string;
  args: string[];
}

export class OsSandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OsSandboxUnavailableError';
  }
}

/**
 * 沙箱内命令不应自动继承 extension host 的凭据。
 * Provider API Key / GitHub token / npm token 等全部落在这个模式内；
 * 用户确实需要让命令使用某个变量时，应通过显式配置（例如任务命令中的 env 前缀或 mcp.json 的 env）提供。
 */
export function sanitizeSandboxEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)/i.test(key)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function defaultCommandExists(cmd: string): boolean {
  const pathEnv = process.env.PATH ?? '';
  const exts = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')]
    : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        if (fs.existsSync(path.join(dir, cmd + ext))) return true;
      } catch {
        /* ignore */
      }
    }
  }
  return false;
}

/** 探测当前平台可用的 OS 沙箱后端 */
export function resolveOsSandboxBackend(
  opts: OsSandboxOptions,
  platformOverride: NodeJS.Platform = osPlatform(),
): OsSandboxBackend {
  if (opts.mode === 'off') return 'none';
  if (opts.backend !== undefined) return opts.backend;
  const exists = opts.commandExists ?? defaultCommandExists;
  if (platformOverride === 'linux' && exists('bwrap')) return 'bwrap';
  if (platformOverride === 'darwin' && exists('sandbox-exec')) return 'sandbox-exec';
  return 'none';
}

function quoteSbpl(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function buildSandboxExecProfile(workspaceRoot: string, allowNetwork: boolean): string {
  const ws = quoteSbpl(path.resolve(workspaceRoot));
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath "${ws}") (subpath "/tmp") (subpath "/private/tmp") (literal "/dev/null"))`,
  ];
  if (!allowNetwork) lines.push('(deny network*)');
  return lines.join('\n');
}

/** 构建 OS 沙箱的 spawn 规格（file/args）；不执行任何命令 */
export function buildOsSandboxSpawn(input: {
  backend: ActiveOsSandboxBackend;
  shell: string;
  shellArgs: readonly string[];
  cwd: string;
  workspaceRoot: string;
  allowNetwork?: boolean;
}): OsSandboxSpawnSpec {
  const cwd = realOrResolved(input.cwd);
  const workspaceRoot = realOrResolved(input.workspaceRoot || input.cwd);
  const allowNetwork = input.allowNetwork === true;

  if (input.backend === 'bwrap') {
    const args = [
      '--die-with-parent',
      '--new-session',
      // 进程/IPC/UTS 命名空间隔离：沙箱内看不到也 signal 不到宿主进程；
      // /tmp 与 /run 用 tmpfs 覆盖，避免通过主机 Unix socket（docker.sock 等）
      // 或共享临时目录逃逸（只读 bind 仍可 connect Unix socket）。
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--ro-bind', '/', '/',
      '--bind', workspaceRoot, workspaceRoot,
      '--tmpfs', '/tmp',
      ...(fs.existsSync('/run') ? ['--tmpfs', '/run'] : []),
      '--dev', '/dev',
      '--proc', '/proc',
      '--chdir', cwd,
      ...(allowNetwork ? [] : ['--unshare-net']),
      '--',
      input.shell,
      ...input.shellArgs,
    ];
    return { backend: 'bwrap', file: 'bwrap', args };
  }

  if (input.backend === 'sandbox-exec') {
    const profile = buildSandboxExecProfile(workspaceRoot, allowNetwork);
    return {
      backend: 'sandbox-exec',
      file: 'sandbox-exec',
      args: ['-p', profile, input.shell, ...input.shellArgs],
    };
  }

  throw new OsSandboxUnavailableError(`不支持的沙箱后端：${String(input.backend)}`);
}

/** 按配置解析后端并构建 spawn 规格；auto 无可用后端返回 undefined；enforce 无后端抛错 */
export function buildOsSandboxSpawnForOptions(input: {
  options: OsSandboxOptions;
  shell: string;
  shellArgs: readonly string[];
  cwd: string;
  workspaceRoot: string;
  platformOverride?: NodeJS.Platform;
}): OsSandboxSpawnSpec | undefined {
  const backend = resolveOsSandboxBackend(input.options, input.platformOverride);
  if (backend === 'none') {
    if (input.options.mode === 'enforce') {
      throw new OsSandboxUnavailableError(
        'OS 沙箱模式为 enforce，但当前平台未检测到可用后端（Linux 需安装 bubblewrap/bwrap；macOS 使用 sandbox-exec）',
      );
    }
    return undefined;
  }
  return buildOsSandboxSpawn({
    backend,
    shell: input.shell,
    shellArgs: input.shellArgs,
    cwd: input.cwd,
    workspaceRoot: input.workspaceRoot,
    ...(input.options.allowNetwork ? { allowNetwork: true } : {}),
  });
}
