/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * MCP Streamable HTTP transport（WP-10）：
 *   每个消息 POST 到同一 endpoint；响应可为 JSON 或 text/event-stream；
 *   服务端下发的 mcp-session-id 会自动在后续请求携带。
 */

import * as http from 'node:http';
import * as https from 'node:https';
import { URL } from 'node:url';
import type { IncomingMessage } from 'node:http';
import { MCP_PROTOCOL_VERSION, type JsonRpcMessage } from './protocol.js';
import { TransportBase } from './transport.js';

export interface StreamableHttpTransportOptions {
  url: string;
  headers?: Record<string, string>;
}

function requestModule(url: URL): typeof http | typeof https {
  return url.protocol === 'https:' ? https : http;
}

export class StreamableHttpTransport extends TransportBase {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private sessionId?: string;
  private readonly activeRequests = new Set<http.ClientRequest>();

  constructor(opts: StreamableHttpTransportOptions) {
    super();
    this.url = opts.url;
    this.headers = { ...(opts.headers ?? {}) };
  }

  async start(): Promise<void> {
    if (this.started) return;
    // 校验 URL，尽早暴露配置错误
    // eslint-disable-next-line no-new
    new URL(this.url);
    this.started = true;
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    if (!this.started || this.closed) throw new Error('MCP HTTP transport not open');
    const url = new URL(this.url);
    const body = JSON.stringify(msg);
    await new Promise<void>((resolve, reject) => {
      const req = requestModule(url).request(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Content-Length': Buffer.byteLength(body, 'utf8'),
            'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
            ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
            ...this.headers,
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const sid = res.headers['mcp-session-id'];
          if (typeof sid === 'string' && sid.trim()) this.sessionId = sid.trim();
          const ct = String(res.headers['content-type'] ?? '');
          res.setEncoding('utf8');

          if (status >= 300) {
            let text = '';
            res.on('data', (c: string) => { text += c; });
            res.on('end', () => {
              const reason = `MCP HTTP ${status}: ${text.slice(0, 500)}`;
              reject(new Error(reason));
              if (
                (status >= 300 && status < 400)
                || status === 404
                || status === 408
                || status === 429
                || status >= 500
              ) {
                this.failTransport(`HTTP ${status}`);
              }
            });
            return;
          }

          if (ct.includes('text/event-stream')) {
            this.consumeSseResponse(res, status, resolve, reject);
            return;
          }

          let text = '';
          res.on('data', (c: string) => { text += c; });
          res.on('end', () => {
            if (text.trim()) {
              try {
                const parsed = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
                const list = Array.isArray(parsed) ? parsed : [parsed];
                for (const m of list) this.emitMessage(m);
              } catch (e) {
                reject(new Error(`invalid MCP HTTP JSON: ${String(e)}`));
                return;
              }
            }
            resolve();
          });
          res.on('error', reject);
        },
      );
      this.activeRequests.add(req);
      const cleanup = (): void => { this.activeRequests.delete(req); };
      req.on('close', cleanup);
      req.on('error', (err) => {
        cleanup();
        reject(err);
        this.failTransport(`HTTP request failed: ${err.message}`);
      });
      req.write(body);
      req.end();
    });
  }

  private consumeSseResponse(
    res: IncomingMessage,
    status: number,
    resolve: () => void,
    reject: (err: Error) => void,
  ): void {
    let buffer = '';
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve();
    };
    const emitEvent = (block: string): void => {
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('data:')) {
          let v = line.slice(5);
          if (v.startsWith(' ')) v = v.slice(1);
          dataLines.push(v);
        }
      }
      const data = dataLines.join('\n');
      if (!data) return;
      try {
        this.emitMessage(JSON.parse(data) as JsonRpcMessage);
        finish();
      } catch (e) {
        this.emitError(new Error(`invalid MCP SSE-response JSON: ${String(e)}`));
      }
    };
    res.on('data', (chunk: string) => {
      buffer = (buffer + chunk).replace(/\r\n/g, '\n');
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        emitEvent(block);
      }
    });
    res.on('end', () => {
      if (status >= 400) finish(new Error(`MCP HTTP ${status}`));
      else finish();
    });
    res.on('error', (err) => finish(err));
  }

  async close(reason?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // MCP Streamable HTTP：尽力通知服务端结束会话（DELETE Mcp-Session-Id）。
    // 不阻塞关闭流程；服务端不支持/超时都忽略。
    if (this.sessionId) {
      try {
        const url = new URL(this.url);
        const req = requestModule(url).request(url, {
          method: 'DELETE',
          headers: {
            'Mcp-Session-Id': this.sessionId,
            'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
            ...this.headers,
          },
        });
        req.on('error', () => undefined);
        req.setTimeout(2_000, () => req.destroy());
        req.end();
      } catch {
        /* best effort */
      }
    }
    for (const req of [...this.activeRequests]) {
      try { req.destroy(new Error('MCP HTTP transport closed')); } catch { /* ignore */ }
    }
    this.activeRequests.clear();
    this.emitClose(reason ?? 'close');
  }

  /** 连接级故障/会话过期：广播 error 并关闭 transport，让 registry 触发重连 */
  private failTransport(reason: string): void {
    if (this.closed) return;
    this.emitError(new Error(reason));
    void this.close(reason);
  }
}
