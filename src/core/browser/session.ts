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
  /**
   * 追加到参数末尾的额外 flag。默认为空——**生产路径一字不变**。
   * 仅供 e2e seam 在容器内补 `--no-sandbox`（root 下 Chrome 不加会直接退出）。
   */
  extraArgs?: string[];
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
    ...(args.extraArgs ?? []),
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
  createClient?: (url: string, opts?: CdpClientOptions) => BrowserClient;
  /** 轮询等待 DevToolsActivePort 出现的间隔与上限（ms） */
  portPollIntervalMs?: number;
  portPollTimeoutMs?: number;
  /** 延时注入 */
  delay?: (ms: number) => Promise<void>;
  /**
   * 启动参数追加器（默认 undefined = 不追加）。
   * 生产路径不注入；只有 e2e seam 在容器内返回 `['--no-sandbox']`。
   */
  extraArgs?: () => string[];
}

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/**
 * 工具层可见的客户端形状（connect/send/on/close/isConnected），便于注入假实现。
 *
 * `sendTo` 必须声明为**可选**：5 个既有假 client 只实现了 `send`，若设为必需
 * 会全部编译失败（integration-spec R17）。运行时用 `typeof === 'function'` 守卫。
 */
export type BrowserClient = Pick<CdpClient, 'connect' | 'send' | 'on' | 'close' | 'isConnected'> &
  Partial<Pick<CdpClient, 'sendTo'>>;

/**
 * 单个浏览器会话。懒启动：第一次 ensureConnected 才拉起进程。
 * 同一会话内复用一条 CDP 连接，close 时终止子进程并回收。
 */
export class BrowserSession {
  private client: BrowserClient | null = null;
  private proc: ChildProcess | null = null;
  private userDataDir: string | undefined;
  private connecting: Promise<void> | null = null;
  /** page 级 target/session（B1 阻断修复）：null = 未 attach 或浏览器不支持 Target 域 */
  private pageTargetId: string | null = null;
  private pageSessionId: string | null = null;
  private attachingPage: Promise<string | null> | null = null;
  /**
   * 连接纪元：每建立一次新连接 +1。
   *
   * 重连后旧 page sessionId 已失效，而 `BrowserController` 的 `subscribed` 是跨连接持久的。
   * 不靠纪元失效旧订阅，就会出现“新连接上 Log/Runtime 根本没 enable，却报 0 条 console 错误”。
   */
  private epochCounter = 0;

  constructor(private readonly deps: BrowserSessionDeps = {}) {}

  get connected(): boolean {
    return !!this.client?.isConnected;
  }

  /** 当前 page session（未 attach 为 null）；供事件订阅区分 target */
  get currentPageSessionId(): string | null {
    return this.pageSessionId;
  }

  /** 连接纪元（重连递增；controller 据此丢弃旧订阅） */
  get epoch(): number {
    return this.epochCounter;
  }

  /** 当前 page target（tabs/切换用）；未 attach 为 null */
  get currentPageTargetId(): string | null {
    return this.pageTargetId;
  }

  /** 供工具层取当前客户端；未连接抛错（调用方应先 ensureConnected 或走 capability 降级） */
  requireClient(): BrowserClient {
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

  /**
   * 确保已 attach 到 page 会话（幂等）。
   *
   * 返回 sessionId；若浏览器不支持 `Target` 域（老版/受限实现）返回 null，
   * 调用方回退到 browser 级 `send`（行为与旧版一致，不报错）。
   */
  ensurePageSession(): Promise<string | null> {
    if (this.pageSessionId) return Promise.resolve(this.pageSessionId);
    if (this.attachingPage) return this.attachingPage;
    this.attachingPage = this.doAttachPage().finally(() => {
      this.attachingPage = null;
    });
    return this.attachingPage;
  }

  private async doAttachPage(): Promise<string | null> {
    const client = this.requireClient();

    // 1) 找已有 page target（优先非 about:blank）；没有就建一个
    let targetId: string | undefined;
    try {
      const res = (await client.send('Target.getTargets')) as {
        targetInfos?: Array<{ targetId?: string; type?: string; url?: string }>;
      };
      const pages = (res?.targetInfos ?? []).filter(
        (t) => t.type === 'page' && typeof t.targetId === 'string' && t.targetId.length > 0,
      );
      targetId = (pages.find((p) => !!p.url && p.url !== 'about:blank') ?? pages[0])?.targetId;
    } catch {
      // Target 域不可用（老版/受限宿主）→ 回退 browser 级；不视为失败
      return null;
    }

    if (!targetId) {
      try {
        const created = (await client.send('Target.createTarget', { url: 'about:blank' })) as {
          targetId?: string;
        };
        targetId = created?.targetId;
      } catch {
        return null;
      }
    }
    if (!targetId) return null;

    // 2) flatten attach：之后的命令/事件都带 sessionId，响应仍按 id 路由
    return this.attachPage(targetId);
  }

  /**
   * attach 到一个指定的 target（`browser{operation:'tab_switch'}` 用）。
   *
   * 失败返回 null（而不是抛错）：调用方要报"切换失败"，但不应因此让整个会话不可用。
   */
  async attachPage(targetId: string): Promise<string | null> {
    const client = this.requireClient();
    try {
      const attached = (await client.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      })) as { sessionId?: string };
      if (!attached?.sessionId) return null;
      this.pageTargetId = targetId;
      this.pageSessionId = attached.sessionId;
      return attached.sessionId;
    } catch {
      return null;
    }
  }

  /**
   * 丢弃当前 page 会话状态（target 被关闭 / 切换后调用）。
   *
   * 下一次 `pageSend` 会重新 `ensurePageSession()`，不会把命令发到一个已死的 sessionId 上。
   */
  forgetPage(): void {
    this.pageSessionId = null;
    this.pageTargetId = null;
    this.attachingPage = null;
  }

  /**
   * 发一条 **page 级**命令：有 page session 就走 `sendTo`，否则回退 `send`。
   *
   * 这是 B1 的唯一正确入口——`Page.*` 发到 browser 级会话会 `-32601 wasn't found`。
   */
  async pageSend(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    const client = this.requireClient();
    const sid = this.pageSessionId ?? (await this.ensurePageSession());
    if (sid && typeof client.sendTo === 'function') {
      return client.sendTo(sid, method, params, timeoutMs);
    }
    return client.send(method, params, timeoutMs);
  }

  private async doConnect(): Promise<void> {
    // 能走到这里说明上一个 client 已不可用（ensureConnected 只在 !isConnected 时进来）。
    // 必须先丢弃旧连接的一切残留：page 会话（旧 sessionId 在新连接上不存在，继续用它发命令
    // 会全部报错）、旧 client、旧浏览器进程（直接覆盖 this.proc 会漏掉一个孤儿进程）。
    await this.disposeStale();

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
    const proc = spawn(
      executable,
      buildLaunchArgs({ executable, userDataDir, extraArgs: this.deps.extraArgs?.() }),
      {
        detached: process.platform !== 'win32',
        stdio: 'ignore',
      },
    );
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
    await this.disposeStale();
  }

  /** 丢弃旧连接与旧浏览器进程（close 与 doConnect 共用，保证不泄漏孤儿进程） */
  private async disposeStale(): Promise<void> {
    this.epochCounter += 1;
    this.forgetPage();
    this.attachingPage = null;
    const staleClient = this.client;
    this.client = null;
    if (staleClient) {
      try {
        await staleClient.close();
      } catch {
        /* ignore */
      }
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
