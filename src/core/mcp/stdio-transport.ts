/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * MCP stdio transport — child_process-based（W9.5）
 *
 * 语义：
 * - spawn(command, args, env) 启动子进程
 * - 子进程 stdout 按 `\n` 分行解析 JSON-RPC 消息
 * - 子进程 stderr 只作诊断：记日志 + 保留尾部若干行拼进退出原因（不触发 onError）
 * - stdin 接受 JSON.stringify(msg) + '\n'
 * - exit / error 触发 onClose
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { getLogger } from '../../infra/logger.js';
import type { JsonRpcMessage } from './protocol.js';
import { TransportBase, LineFramer } from './transport.js';

const log = getLogger('mcp.stdio');

/** 退出原因里附带的 stderr 尾部行数 */
const STDERR_TAIL_LINES = 20;
/** SIGTERM 后等待自行退出的时间，超时仍未退出则 SIGKILL */
const KILL_GRACE_MS = 150;

/**
 * 传给 MCP 子进程的最小环境变量白名单。
 * 旧实现是 `{...process.env}`，任何被信任的 MCP 命令都能读取 extension host
 * 里的 provider API Key / 其他凭据。需要额外变量的服务必须在 mcp.json 的 env 显式声明。
 */
const CHILD_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'TMPDIR', 'TMP', 'TEMP', 'TZ',
  // Windows 运行 Node/npx 与常见工具所需
  'SystemRoot', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'OS',
  'HOMEDRIVE', 'HOMEPATH',
] as const;

export interface StdioTransportOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** 注入用：测试时替换 spawn（签名兼容 node:child_process 的 spawn） */
  spawnImpl?: typeof spawn;
}

export class StdioTransport extends TransportBase {
  private child: ChildProcess | null = null;
  private framer = new LineFramer();
  private readonly opts: StdioTransportOptions;
  /** 最近的 stderr 行（只用于诊断） */
  private stderrTail: string[] = [];
  /** 子进程是否已真正退出（`child.killed` 只表示信号发送成功，不能当退出判据） */
  private exited = false;

  constructor(opts: StdioTransportOptions) {
    super();
    this.opts = opts;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const spawner = this.opts.spawnImpl ?? spawn;
    const minimalEnv: NodeJS.ProcessEnv = {};
    for (const key of CHILD_ENV_ALLOWLIST) {
      const value = process.env[key];
      if (value !== undefined) minimalEnv[key] = value;
    }
    const spawnOpts: SpawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...minimalEnv, ...(this.opts.env ?? {}) } as NodeJS.ProcessEnv,
      cwd: this.opts.cwd,
      windowsHide: true,
    };
    try {
      this.child = spawner(this.opts.command, this.opts.args ?? [], spawnOpts);
    } catch (e) {
      this.closed = true;
      this.emitError(toError(e));
      this.emitClose(`spawn failed: ${String(e)}`);
      return;
    }
    const child = this.child;
    if (!child) {
      this.closed = true;
      this.emitClose('spawn returned null');
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string | Buffer) => {
      const msgs = this.framer.push(chunk);
      for (const m of msgs) this.emitMessage(m);
    });
    child.stderr?.setEncoding('utf8');
    // M6-5 · D-06：stderr 是 MCP server 的常规日志通道（Python/Node 常态），
    // 不能当 transport error——否则 client 会拒绝所有在途请求
    child.stderr?.on('data', (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
        log.debug({ cmd: this.opts.command, line: line.slice(0, 500) }, 'mcp server stderr');
      }
    });
    child.on('error', (err) => {
      this.emitError(err);
    });
    child.on('exit', (code, signal) => {
      this.exited = true;
      if (this.closed) return;
      this.closed = true;
      const tail = this.stderrTail.length > 0 ? `; stderr: ${this.stderrTail.join(' | ').slice(-1000)}` : '';
      this.emitClose(`child exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail}`);
    });
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    if (!this.child || this.closed) {
      throw new Error('MCP stdio transport not open');
    }
    const line = JSON.stringify(msg) + '\n';
    await new Promise<void>((resolve, reject) => {
      this.child!.stdin!.write(line, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async close(reason?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    this.child = null;
    if (!child) {
      this.emitClose(reason ?? 'close');
      return;
    }
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    // 软关闭 → 150ms 未退出则硬杀
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    // M6-5 · D-15：旧实现用 `!child.killed` 判断，而 SIGTERM 发送成功后 killed 即为 true，
    // SIGKILL 分支永远走不到；改为以 exit 事件维护的 exited 标记为准
    setTimeout(() => {
      try {
        if (!this.exited && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, KILL_GRACE_MS).unref?.();
    this.emitClose(reason ?? 'close');
  }
}

function toError(e: unknown): Error {
  if (e instanceof Error) return e;
  return new Error(String(e));
}
