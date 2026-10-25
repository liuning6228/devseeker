/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 最小 CDP（Chrome DevTools Protocol）客户端（M7-2 · 治 C3 的传输核心）
 *
 * 刻意不引 Playwright/Puppeteer（原生依赖 + 下载体积是 0.9.9 的坑），只基于纯 JS 的 `ws`
 * 手写一条命令路由：
 * - `send(method, params)` 递增 id 发命令，收到同 id 响应即 resolve；`error` 分支 reject；
 * - 无 id 的帧按 `method` 派发给 `on(event, cb)` 注册的事件监听（如 Log.entryAdded）；
 * - 每命令带超时（默认 30s），超时 reject 并清理，绝不泄漏 pending；
 * - socket `close`/`error` 时，把所有在途 pending 以一条明确错误 reject（断连不挂死）；
 * - 只锁 `Page.`/`Runtime.`/`Log.`/`Input.`/`Network.` 最小命令集所需的能力，版本漂移面最小。
 *
 * 白盒测试用真实 `ws` 的 WebSocketServer 起本地假 CDP，走的是**同一条通道**，
 * 因此不需要真实浏览器即可覆盖路由 / 超时 / 断连 / 事件订阅。
 */

import WebSocket from 'ws';

export interface CdpErrorPayload {
  code: number;
  message: string;
  data?: string;
}
interface CdpResponseFrame {
  id: number;
  result?: unknown;
  error?: CdpErrorPayload;
}
interface CdpEventFrame {
  method: string;
  params?: Record<string, unknown>;
}

export interface CdpClientOptions {
  /** 单命令默认超时（ms），默认 30_000 */
  timeoutMs?: number;
  /** 注入 WebSocket 构造器（单测可换假实现；缺省用真实 ws） */
  webSocketFactory?: (url: string) => WebSocket;
}

type EventListener = (params: Record<string, unknown>) => void;

interface PendingCommand {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class CdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly defaultTimeoutMs: number;
  private readonly factory: (url: string) => WebSocket;
  private closed = false;

  constructor(
    private readonly url: string,
    opts: CdpClientOptions = {},
  ) {
    this.defaultTimeoutMs = opts.timeoutMs ?? 30_000;
    this.factory = opts.webSocketFactory ?? ((u) => new WebSocket(u));
  }

  get isConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && !this.closed;
  }

  /** 建立连接并等待 open；失败/超时 reject */
  connect(connectTimeoutMs = 10_000): Promise<void> {
    if (this.ws) return Promise.reject(new Error('CdpClient: already connecting/connected'));
    return new Promise<void>((resolve, reject) => {
      const ws = this.factory(this.url);
      this.ws = ws;
      this.closed = false;

      const timer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(new Error(`CdpClient: connect timeout after ${connectTimeoutMs}ms`));
      }, connectTimeoutMs);

      ws.once('open', () => {
        clearTimeout(timer);
        this.attach(ws);
        resolve();
      });
      ws.once('error', (err: Error) => {
        clearTimeout(timer);
        this.closed = true;
        reject(new Error(`CdpClient: connect error: ${err.message}`));
      });
    });
  }

  private attach(ws: WebSocket): void {
    ws.on('message', (data: Buffer) => this.onMessage(data));
    ws.on('close', () => this.onDown(new Error('CdpClient: socket closed')));
    ws.on('error', (err: Error) => this.onDown(new Error(`CdpClient: socket error: ${err.message}`)));
  }

  private onDown(err: Error): void {
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  private onMessage(raw: Buffer): void {
    let frame: CdpResponseFrame & Partial<CdpEventFrame>;
    try {
      frame = JSON.parse(raw.toString('utf8'));
    } catch {
      return; // 非 JSON 帧直接忽略（CDP 保证 JSON）
    }
    // 响应帧：有 id
    if (typeof frame.id === 'number') {
      const p = this.pending.get(frame.id);
      if (!p) return; // 迟到的响应（已超时），丢弃
      this.pending.delete(frame.id);
      clearTimeout(p.timer);
      if (frame.error) {
        p.reject(new Error(`CDP ${frame.error.code}: ${frame.error.message}${frame.error.data ? ` (${frame.error.data})` : ''}`));
      } else {
        p.resolve(frame.result);
      }
      return;
    }
    // 事件帧：有 method、无 id
    if (typeof frame.method === 'string') {
      const set = this.listeners.get(frame.method);
      if (set) {
        const params = (frame.params ?? {}) as Record<string, unknown>;
        for (const cb of [...set]) {
          try {
            cb(params);
          } catch {
            /* 单个监听异常不影响其他 */
          }
        }
      }
    }
  }

  /**
   * 发送一条 CDP 命令，返回 result。
   * 断连 / 超时 / error 帧 → reject。
   */
  send(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CdpClient: not connected'));
    }
    const id = this.nextId++;
    const ms = timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CdpClient: command "${method}" (id=${id}) timeout after ${ms}ms`));
        }
      }, ms);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  /** 订阅事件；返回取消订阅函数 */
  on(event: string, cb: EventListener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
    return () => {
      set!.delete(cb);
    };
  }

  /** 幂等关闭：拒绝所有在途命令并关 socket */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.onDown(new Error('CdpClient: closed'));
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      await new Promise<void>((resolve) => {
        const done = (): void => resolve();
        ws.once('close', done);
        try {
          ws.close();
        } catch {
          resolve();
        }
        // 兜底：1s 内没等到 close 也放行
        setTimeout(resolve, 1_000);
      });
    }
  }
}
