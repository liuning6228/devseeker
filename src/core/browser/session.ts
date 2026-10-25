/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 浏览器会话编排（M7-2）：启动 headless 浏览器 → 拿到 CDP ws 端点 → 建 CdpClient。
 *
 * 真实浏览器启动属集成路径（本机需装有 Chrome/Edge，无法在 CI/无头单测里跑），因此：
 * - 纯逻辑（DevToolsActivePort 解析、ws endpoint 构造）单独抽出，白盒可测；
 * - spawn / readFile / 探测 / 客户端工厂全部可注入，单测用假实现覆盖整条启动序列；
 * - 进程卫生：win32 复用 killProcessTreeWindows 整树终止（避免裸 PID 竞态误杀），
 *   posix 走 detached 进程组负 PID 信号；临时 user-data-dir 用 tests/helpers/tmp 同口径，
 *   由调用方在 afterAll 回收。
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { readFile as nodeReadFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { CdpClient, type CdpClientOptions } from './cdp-client.js';
import { detectBrowserExecutable } from './executable.js';
import { killProcessTreeWindows } from '../tools/process-kill.js';

/** DevToolsActivePort 文件内容 → { port, wsPath }；格式：首行端口，次行 ws 路径 */
export function parseDevToolsActivePort(content: string): { port: number; wsPath: string } | undefined {
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return undefined;
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  const wsPath = lines[1];
  if (!wsPath.startsWith('/')) return undefined;
  return { port, wsPath };
}

/** 由端口 + wsPath 构造浏览器级 CDP ws 端点 */
export function buildBrowserWsEndpoint(port: number, wsPath: string): string {
  return `ws://127.0.0.1:${port}${wsPath}`;
}

export interface LaunchArgs {
  executable: string;
  userDataDir: string;
}

/** 组装 headless 启动参数：--headless=new、port=0（随机可用端口）、独立 user-data-dir */
export function buildLaunchArgs(args: LaunchArgs): string[] {
  return [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${args.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank',
  ];
}

export interface BrowserSessionDeps {
  /** 用户配置的可执行文件覆盖（devSeeker.browser.executablePath） */
  executableOverride?: () => string | undefined;
  detectExecutable?: (override: string | undefined) => string | undefined;
  spawn?: (
    cmd: string,
    args: string[],
    opts: { detached?: boolean; stdio?: 'ignore' },
  ) => ChildProcess;
  readFile?: (p: string, enc: 'utf8') => Promise<string>;
  /** 临时 user-data-dir 生成 */
  makeUserDataDir?: () => Promise<string>;
  /** CdpClient 工厂（注入以便单测换假连接） */
  createClient?: (url: string, opts?: CdpClientOptions) => Pick<CdpClient, 'connect' | 'send' | 'on' | 'close' | 'isConnected'>;
  /** 轮询等待 DevToolsActivePort 出现的间隔与上限（ms） */
  portPollIntervalMs?: number;
  portPollTimeoutMs?: number;
  /** 延时注入 */
  delay?: (ms: number) => Promise<void>;
}

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/** 工具层可见的客户端形状（connect/send/on/close/isConnected），便于注入假实现 */
export type BrowserClient = Pick<CdpClient, 'connect' | 'send' | 'on' | 'close' | 'isConnected'>;

/**
 * 单个浏览器会话。懒启动：第一次 ensureConnected 才拉起进程。
 * 同一会话内复用一条 CDP 连接，close 时终止子进程并回收。
 */
export class BrowserSession {
  private client: Pick<CdpClient, 'connect' | 'send' | 'on' | 'close' | 'isConnected'> | null = null;
  private proc: ChildProcess | null = null;
  private userDataDir: string | undefined;
  private connecting: Promise<void> | null = null;

  constructor(private readonly deps: BrowserSessionDeps = {}) {}

  get connected(): boolean {
    return !!this.client?.isConnected;
  }

  /** 供工具层取当前客户端；未连接抛错（调用方应先 ensureConnected 或走 capability 降级） */
  requireClient(): Pick<CdpClient, 'connect' | 'send' | 'on' | 'close' | 'isConnected'> {
    if (!this.client || !this.client.isConnected) {
      throw new Error('BrowserSession: not connected');
    }
    return this.client;
  }

  /** 探测到浏览器可执行文件？（能力门：工具据此决定执行 vs capability-missing） */
  hasBrowser(): boolean {
    const detect = this.deps.detectExecutable ?? detectBrowserExecutable;
    const override = this.deps.executableOverride?.();
    return !!detect(override);
  }

  async ensureConnected(): Promise<void> {
    if (this.client?.isConnected) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    const detect = this.deps.detectExecutable ?? detectBrowserExecutable;
    const override = this.deps.executableOverride?.();
    const executable = detect(override);
    if (!executable) {
      throw new Error('capability-missing: 未探测到本机 Chrome/Edge/Chromium，可设 devSeeker.browser.executablePath 覆盖');
    }

    const spawn = this.deps.spawn ?? ((c, a, o) => nodeSpawn(c, a, o as never));
    const readFile = this.deps.readFile ?? ((p, e) => nodeReadFile(p, e));
    const makeDir =
      this.deps.makeUserDataDir ??
      (async (): Promise<string> => {
        const { mkdtemp } = await import('node:fs/promises');
        const { tmpdir } = await import('node:os');
        return mkdtemp(join(tmpdir(), 'devseeker-browser-'));
      });
    const delay = this.deps.delay ?? defaultDelay;

    const userDataDir = await makeDir();
    this.userDataDir = userDataDir;
    const proc = spawn(executable, buildLaunchArgs({ executable, userDataDir }), {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    });
    this.proc = proc;

    // 轮询 DevToolsActivePort 出现（对齐"端口可连才就绪、不用固定 sleep"教训）
    const portFile = join(userDataDir, 'DevToolsActivePort');
    const pollInterval = this.deps.portPollIntervalMs ?? 100;
    const pollTimeout = this.deps.portPollTimeoutMs ?? 15_000;
    const deadline = Date.now() + pollTimeout;
    let endpoint = '';
    while (Date.now() < deadline) {
      try {
        const parsed = parseDevToolsActivePort(await readFile(portFile, 'utf8'));
        if (parsed) {
          endpoint = buildBrowserWsEndpoint(parsed.port, parsed.wsPath);
          break;
        }
      } catch {
        /* 文件尚未生成，继续轮询 */
      }
      await delay(pollInterval);
    }
    if (!endpoint) {
      await this.close();
      throw new Error(`capability-missing: 浏览器已启动但 ${pollTimeout}ms 内未写出 DevToolsActivePort`);
    }

    const createClient =
      this.deps.createClient ?? ((url, o) => new CdpClient(url, o));
    const client = createClient(endpoint);
    await client.connect();
    this.client = client;
  }

  async close(): Promise<void> {
    if (this.client) {
      try {
        await this.client.close();
      } catch {
        /* ignore */
      }
      this.client = null;
    }
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.pid) {
      const pid = proc.pid;
      try {
        if (process.platform === 'win32') {
          killProcessTreeWindows(pid);
        } else {
          // detached → 同组负 PID 信号整组终止
          process.kill(-pid, 'SIGTERM');
        }
      } catch {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* 已退出 */
        }
      }
    }
  }
}
