/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JsonRpcMessage } from '../../src/core/mcp/protocol.js';
import { SseTransport } from '../../src/core/mcp/sse-transport.js';
import { StreamableHttpTransport } from '../../src/core/mcp/http-transport.js';

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

function listen(server: http.Server): Promise<string> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

describe('MCP SseTransport', () => {
  it('建立 SSE 流、解析 endpoint 事件并通过 POST 发送/SSE 回收响应', async () => {
    let sseRes: http.ServerResponse | undefined;
    const seenHeaders: Record<string, unknown> = {};
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/sse') {
        seenHeaders['authorization'] = req.headers['authorization'];
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        sseRes = res;
        res.write('event: endpoint\ndata: /messages\n\n');
        return;
      }
      if (req.method === 'POST' && req.url === '/messages') {
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
        req.on('end', () => {
          const msg = JSON.parse(body) as { id: number };
          res.writeHead(202);
          res.end();
          const reply: JsonRpcMessage = { jsonrpc: '2.0', id: msg.id, result: { pong: true } };
          sseRes?.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const base = await listen(server);
    const transport = new SseTransport({
      url: `${base}/sse`,
      headers: { Authorization: 'Bearer token-1' },
      endpointTimeoutMs: 2000,
    });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((m) => messages.push(m));
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} });
    await new Promise((r) => setTimeout(r, 50));
    expect(seenHeaders['authorization']).toBe('Bearer token-1');
    expect(messages).toEqual([expect.objectContaining({ id: 7, result: { pong: true } })]);
    await transport.close();
  });
});

describe('MCP StreamableHttpTransport', () => {
  it('JSON 响应 + mcp-session-id 透传 + 连续请求', async () => {
    const seenSession: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/mcp') {
        res.writeHead(404); res.end(); return;
      }
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const msg = JSON.parse(body) as { id: number };
        seenSession.push(req.headers['mcp-session-id'] as string | undefined);
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'sess-1',
        });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: msg.id } }));
      });
    });
    const base = await listen(server);
    const transport = new StreamableHttpTransport({ url: `${base}/mcp` });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((m) => messages.push(m));
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} });
    await transport.send({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} });
    expect(messages).toHaveLength(2);
    expect(seenSession).toEqual([undefined, 'sess-1']);
    await transport.close();
  });

  it('响应 Content-Type 为 text/event-stream 时解析 SSE 数据帧', async () => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const msg = JSON.parse(body) as { id: number };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { streamed: true } })}\n\n`);
        res.end();
      });
    });
    const base = await listen(server);
    const transport = new StreamableHttpTransport({ url: `${base}/mcp` });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((m) => messages.push(m));
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} });
    expect(messages).toEqual([expect.objectContaining({ id: 3, result: { streamed: true } })]);
    await transport.close();
  });

  it('HTTP 4xx 响应拒绝 send', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('unauthorized');
    });
    const base = await listen(server);
    const transport = new StreamableHttpTransport({ url: `${base}/mcp` });
    await transport.start();
    await expect(transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }))
      .rejects.toThrow(/401/);
    await transport.close();
  });

  it('3xx 响应不当作成功，并触发 transport close（让 registry 重连）', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { Location: '/other' });
      res.end('redirect');
    });
    const base = await listen(server);
    const transport = new StreamableHttpTransport({ url: `${base}/mcp` });
    let closeReason = '';
    transport.onClose((reason) => { closeReason = reason ?? ''; });
    await transport.start();
    await expect(transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }))
      .rejects.toThrow(/302/);
    expect(closeReason).toContain('HTTP 302');
  });

  it('404（会话过期）触发 close，避免状态永久 ready', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('session not found');
    });
    const base = await listen(server);
    const transport = new StreamableHttpTransport({ url: `${base}/mcp` });
    let closeReason = '';
    transport.onClose((reason) => { closeReason = reason ?? ''; });
    await transport.start();
    await expect(transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }))
      .rejects.toThrow(/404/);
    expect(closeReason).toContain('HTTP 404');
  });

  it('close 时尽力发送 DELETE Mcp-Session-Id 结束会话', async () => {
    let deleteSessionHeader: string | undefined;
    const server = http.createServer((req, res) => {
      if (req.method === 'DELETE') {
        deleteSessionHeader = req.headers['mcp-session-id'] as string | undefined;
        res.writeHead(200);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const msg = JSON.parse(body) as { id: number };
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-delete' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      });
    });
    const base = await listen(server);
    const transport = new StreamableHttpTransport({ url: `${base}/mcp` });
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} });
    await transport.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(deleteSessionHeader).toBe('sess-delete');
  });
});
