/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * MCP Legacy SSE transport（WP-10）：
 *   1. GET <url> 建立 SSE 长连接（Accept: text/event-stream）
 *   2. 服务端通过 `event: endpoint` 下发消息 POST 地址（相对/绝对 URL）
 *   3. 客户端 POST JSON-RPC 到该 endpoint，响应通过 SSE `event: message` 回收
 */

import * as http from 'node:http';
import * as https from 'node:https';
import { URL } from 'node:url';
import type { IncomingMessage } from 'node:http';
import { MCP_PROTOCOL_VERSION, type JsonRpcMessage } from './protocol.js';
import { TransportBase } from './transport.js';

export interface SseTransportOptions {
  url: string;
  headers?: Record<string, string>;
  /** 等待 endpoint 事件超时（ms，默认 10000） */
  endpointTimeoutMs?: number;
}

function requestModule(url: URL): typeof http | typeof https {
  return url.protocol === 'https:' ? https : http;
}

export class SseTransport extends TransportBase {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly endpointTimeoutMs: number;
  private req?: http.ClientRequest;
  private res?: IncomingMessage;
  private buffer = '';
  private endpointUrl?: string;
  private readonly endpointWaiters: Array<{
    resolve: (url: string) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(opts: SseTransportOptions) {
    super();
    this.url = opts.url;
    this.headers = { ...(opts.headers ?? {}) };
    this.endpointTimeoutMs = Math.max(1000, opts.endpointTimeoutMs ?? 10_000);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const url = new URL(this.url);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const req = requestModule(url).request(
        url,
        {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'Cache-Control': 'no-cache',
            ...this.headers,
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300) {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => { body += c; });
            res.on('end', () => {
              const err = new Error(`MCP SSE HTTP ${status}: ${body.slice(0, 300)}`);
              this.emitError(err);
              if (!settled) { settled = true; reject(err); }
            });
            return;
          }
          this.res = res;
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => this.onChunk(chunk));
          res.on('end', () => this.handleClose('SSE stream ended'));
          res.on('error', (err) => {
            this.emitError(err);
            this.handleClose(`SSE stream error: ${err.message}`);
          });
          if (!settled) { settled = true; resolve(); }
        },
      );
      this.req = req;
      req.on('error', (err) => {
        if (!this.closed) {
          this.emitError(err);
          this.handleClose(`SSE request failed: ${err.message}`);
        }
        if (!settled) { settled = true; reject(err); }
      });
      req.end();
    });
  }

  private onChunk(chunk: string): void {
    this.buffer = (this.buffer + chunk).replace(/\r\n/g, '\n');
    let idx: number;
    while ((idx = this.buffer.indexOf('\n\n')) >= 0) {
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.dispatchEvent(block);
    }
  }

  private dispatchEvent(block: string): void {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const sep = line.indexOf(':');
      const field = sep >= 0 ? line.slice(0, sep) : line;
      let value = sep >= 0 ? line.slice(sep + 1) : '';
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') dataLines.push(value);
    }
    const data = dataLines.join('\n');
    if (!data) return;
    if (event === 'endpoint') {
      this.setEndpoint(data.trim());
      return;
    }
    if (event === 'message' || event === '') {
      try {
        this.emitMessage(JSON.parse(data) as JsonRpcMessage);
      } catch (e) {
        this.emitError(new Error(`invalid MCP SSE JSON: ${String(e)}`));
      }
    }
  }

  private setEndpoint(raw: string): void {
    try {
      const base = new URL(this.url);
      const target = new URL(raw, this.url);
      // 服务端下发的 endpoint 不得把带 Authorization 等头的 POST 引到任意源；
      // 不接受跨源重定向（配置错误/恶意 SSE 服务器都无法窃取 headers）。
      if (target.origin !== base.origin) {
        this.emitError(new Error(`MCP SSE endpoint origin mismatch: ${target.origin}`));
        return;
      }
      this.endpointUrl = target.toString();
    } catch {
      this.emitError(new Error(`invalid MCP endpoint URL: ${raw}`));
      return;
    }
    for (const w of this.endpointWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve(this.endpointUrl);
    }
  }

  private waitForEndpoint(): Promise<string> {
    if (this.endpointUrl) return Promise.resolve(this.endpointUrl);
    if (this.closed) return Promise.reject(new Error('MCP SSE transport closed'));
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.endpointWaiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.endpointWaiters.splice(idx, 1);
        reject(new Error('MCP SSE endpoint event timeout'));
      }, this.endpointTimeoutMs);
      timer.unref?.();
      this.endpointWaiters.push({ resolve, reject, timer });
    });
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    if (!this.started || this.closed) throw new Error('MCP SSE transport not open');
    const endpoint = await this.waitForEndpoint();
    const url = new URL(endpoint);
    const body = JSON.stringify(msg);
    await new Promise<void>((resolve, reject) => {
      const req = requestModule(url).request(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Content-Length': Buffer.byteLength(body, 'utf8'),
            'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
            ...this.headers,
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => { text += c; });
          res.on('end', () => {
            if (status >= 300) {
              const reason = `MCP SSE POST HTTP ${status}: ${text.slice(0, 300)}`;
              reject(new Error(reason));
              if ((status >= 300 && status < 400) || status === 404 || status === 408 || status === 429 || status >= 500) {
                this.handleClose(reason);
              }
            } else {
              resolve();
            }
          });
        },
      );
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  private handleClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.endpointWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error(`MCP SSE closed: ${reason}`));
    }
    this.emitClose(reason);
  }

  async close(reason?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.endpointWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('MCP SSE transport closed'));
    }
    try { this.req?.destroy(); } catch { /* ignore */ }
    try { this.res?.destroy(); } catch { /* ignore */ }
    this.emitClose(reason ?? 'close');
  }
}
