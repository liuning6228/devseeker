/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * `ws` 的最小 ambient 类型声明（M7-2）。
 *
 * 背景：CDP 客户端必须用纯 JS 的 `ws`（无原生可选依赖，符合 0.9.9 发布踩过的
 * "原生二进制剪枝"教训），但 `ws@8` 不随包发布 .d.ts，仓库也不引入 `@types/ws`
 * （保持依赖最小 + 零网络安装）。这里只声明本项目实际用到的极小子集，
 * 与 `skipLibCheck` 配合，避免引入完整 typings。
 *
 * 运行时真实对象来自 node_modules/ws；此处只影响 tsc 类型检查，不改行为。
 */
declare module 'ws' {
  import { EventEmitter } from 'node:events';

  interface WebSocketSendOptions {
    binary?: boolean;
  }

  export default class WebSocket extends EventEmitter {
    static readonly CONNECTING: number;
    static readonly OPEN: number;
    static readonly CLOSING: number;
    static readonly CLOSED: number;

    constructor(address: string, options?: { headers?: Record<string, string> });

    readonly readyState: number;
    readonly url: string;

    send(data: string, options?: WebSocketSendOptions, cb?: () => void): void;
    close(code?: number, reason?: string): void;
    terminate(): void;

    on(event: 'open', cb: () => void): this;
    on(event: 'message', cb: (data: Buffer, isBinary: boolean) => void): this;
    on(event: 'close', cb: (code: number, reason: Buffer) => void): this;
    on(event: 'error', cb: (err: Error) => void): this;
    on(event: string, cb: (...args: unknown[]) => void): this;

    once(event: 'open', cb: () => void): this;
    once(event: 'message', cb: (data: Buffer, isBinary: boolean) => void): this;
    once(event: 'close', cb: (code: number, reason: Buffer) => void): this;
    once(event: 'error', cb: (err: Error) => void): this;
    once(event: string, cb: (...args: unknown[]) => void): this;
  }

  export interface WebSocketServerOptions {
    port?: number;
    host?: string;
    path?: string;
    noServer?: boolean;
  }

  export class WebSocketServer extends EventEmitter {
    constructor(options?: WebSocketServerOptions);
    readonly clients: Set<WebSocket>;
    close(cb?: () => void): void;
    handleUpgrade(
      request: unknown,
      socket: unknown,
      head: unknown,
      cb: (ws: WebSocket) => void,
    ): void;
    on(event: 'connection', cb: (ws: WebSocket, req: unknown) => void): this;
    on(event: 'close', cb: () => void): this;
    on(event: string, cb: (...args: unknown[]) => void): this;
  }
}
