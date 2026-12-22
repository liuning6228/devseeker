/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-2 · 真实浏览器工具链（治 C3）白盒测试
 *
 * 用真实 `ws` 的 WebSocketServer 起一台**本地假 CDP**，走与生产完全相同的 ws 通道，
 * 覆盖命令路由 / error 帧 / 超时 / 断连 / 事件订阅；再用注入依赖覆盖会话启动序列、
 * 可执行文件探测与工具层的 capability 降级 —— 全程不需要真实浏览器。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocketServer, WebSocket as WsSocket } from 'ws';
import { CdpClient } from '../../src/core/browser/cdp-client.js';
import {
  parseDevToolsActivePort,
  buildBrowserWsEndpoint,
  buildLaunchArgs,
  BrowserSession,
} from '../../src/core/browser/session.js';
import { detectBrowserExecutable } from '../../src/core/browser/executable.js';
import { BrowserController, BrowserEvaluateTool, BrowserNavigateTool } from '../../src/core/tools/browser.js';

interface FakeCdpHandle {
  url: string;
  close: () => Promise<void>;
  /** 让服务端对下一个请求的行为可控 */
  mode: { set(v: 'normal' | 'silent' | 'error'): void; get(): string };
  /** 主动向客户端推送一个事件帧 */
  pushEvent: (method: string, params: Record<string, unknown>) => void;
  /** 主动断开当前客户端连接 */
  dropClient: () => void;
}

async function startFakeCdp(): Promise<FakeCdpHandle> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  let mode: 'normal' | 'silent' | 'error' = 'normal';
  let lastSocket: WsSocket | null = null;

  wss.on('connection', (sock) => {
    lastSocket = sock;
    sock.on('message', (raw: Buffer) => {
      const frame = JSON.parse(raw.toString('utf8')) as { id: number; method: string };
      if (mode === 'silent') return; // 不回响应（测超时/断连）
      if (mode === 'error') {
        sock.send(JSON.stringify({ id: frame.id, error: { code: -32000, message: 'boom' } }));
        return;
      }
      if (frame.method === 'Runtime.evaluate') {
        sock.send(JSON.stringify({ id: frame.id, result: { result: { value: 42 } } }));
      } else if (frame.method === 'Page.navigate') {
        sock.send(JSON.stringify({ id: frame.id, result: { frameId: 'F1' } }));
      } else {
        sock.send(JSON.stringify({ id: frame.id, result: {} }));
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    mode: { set: (v) => (mode = v), get: () => mode },
    pushEvent: (method, params) => {
      for (const c of wss.clients) c.send(JSON.stringify({ method, params }));
    },
    dropClient: () => lastSocket?.close(),
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}

describe('CdpClient · 假 CDP server（M7-2）', () => {
  let srv: FakeCdpHandle;
  beforeAll(async () => {
    srv = await startFakeCdp();
  });
  afterAll(async () => {
    await srv.close();
  });

  it('connect 后 send 命中路由并解析 result', async () => {
    const client = new CdpClient(srv.url);
    await client.connect();
    expect(client.isConnected).toBe(true);
    const res = (await client.send('Runtime.evaluate', { expression: '1+1' })) as {
      result: { value: number };
    };
    expect(res.result.value).toBe(42);
    await client.close();
    expect(client.isConnected).toBe(false);
  });

  it('error 帧 → reject 带 CDP 错误码', async () => {
    srv.mode.set('error');
    const client = new CdpClient(srv.url);
    await client.connect();
    await expect(client.send('Page.navigate', { url: 'http://x' })).rejects.toThrow(/-32000|boom/);
    await client.close();
    srv.mode.set('normal');
  });

  it('命令超时 → reject 且不泄漏 pending', async () => {
    srv.mode.set('silent');
    const client = new CdpClient(srv.url, { timeoutMs: 60 });
    await client.connect();
    await expect(client.send('Runtime.evaluate')).rejects.toThrow(/timeout/);
    srv.mode.set('normal');
    await client.close();
  });

  it('事件帧（无 id）派发给 on() 监听', async () => {
    const client = new CdpClient(srv.url);
    await client.connect();
    const seen: unknown[] = [];
    client.on('Log.entryAdded', (params) => seen.push(params));
    srv.pushEvent('Log.entryAdded', { entry: { level: 'error', text: 'kaboom' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toHaveLength(1);
    await client.close();
  });

  it('在途命令未回时断连 → pending 被 reject', async () => {
    srv.mode.set('silent');
    const client = new CdpClient(srv.url, { timeoutMs: 5_000 });
    await client.connect();
    const p = client.send('Runtime.evaluate');
    srv.dropClient();
    await expect(p).rejects.toThrow(/closed|error/i);
    srv.mode.set('normal');
    await client.close();
  });
});

describe('session 纯函数（M7-2）', () => {
  it('parseDevToolsActivePort 解析端口与 ws 路径', () => {
    expect(parseDevToolsActivePort('53187\n/devtools/browser/abc-123\n')).toEqual({
      port: 53187,
      wsPath: '/devtools/browser/abc-123',
    });
  });
  it('非法端口 / 缺次行 / 非绝对 wsPath → undefined', () => {
    expect(parseDevToolsActivePort('notaport\n/devtools/browser/x')).toBeUndefined();
    expect(parseDevToolsActivePort('53187')).toBeUndefined();
    expect(parseDevToolsActivePort('53187\nrelative/path')).toBeUndefined();
  });
  it('buildBrowserWsEndpoint 拼 ws://127.0.0.1:<port><path>', () => {
    expect(buildBrowserWsEndpoint(9222, '/devtools/browser/z')).toBe('ws://127.0.0.1:9222/devtools/browser/z');
  });
  it('buildLaunchArgs 含 headless=new / port=0 / user-data-dir', () => {
    const args = buildLaunchArgs({ executable: 'chrome', userDataDir: '/tmp/ud' });
    expect(args).toContain('--headless=new');
    expect(args).toContain('--remote-debugging-port=0');
    expect(args).toContain('--user-data-dir=/tmp/ud');
  });
});

describe('detectBrowserExecutable（M7-2 能力探测）', () => {
  it('override 命中即采用；override 不存在则 undefined（不回退候选）', () => {
    const exists = (p: string) => p === '/custom/chrome';
    expect(detectBrowserExecutable('/custom/chrome', { exists, env: () => undefined, platform: 'linux' })).toBe('/custom/chrome');
    expect(detectBrowserExecutable('/nope/chrome', { exists: () => false, env: () => undefined, platform: 'linux' })).toBeUndefined();
  });
  it('无 override 时命中平台候选', () => {
    const hit = '/usr/bin/chromium';
    expect(
      detectBrowserExecutable(undefined, { platform: 'linux', env: () => undefined, exists: (p) => p === hit }),
    ).toBe(hit);
  });
  it('全部落空 → undefined（触发上层 capability 降级）', () => {
    expect(
      detectBrowserExecutable(undefined, { platform: 'linux', env: () => '/nonexistent/bin', exists: () => false }),
    ).toBeUndefined();
  });
});

describe('BrowserSession · 注入依赖启动序列（M7-2）', () => {
  it('无浏览器 → ensureConnected 抛 capability-missing', async () => {
    const session = new BrowserSession({ detectExecutable: () => undefined });
    expect(session.hasBrowser()).toBe(false);
    await expect(session.ensureConnected()).rejects.toThrow(/capability-missing/);
  });

  it('探测→轮询端口→建连（假 spawn/readFile/client）全链路', async () => {
    const fakeClient = {
      isConnected: true,
      connect: async () => undefined,
      send: async () => ({}),
      on: () => () => undefined,
      close: async () => undefined,
    };
    let readCount = 0;
    const session = new BrowserSession({
      detectExecutable: () => '/usr/bin/chromium',
      spawn: () => ({ pid: 4321, kill: () => true }) as never,
      makeUserDataDir: async () => '/tmp/ud-xyz',
      readFile: async () => {
        readCount++;
        if (readCount < 2) {
          throw new Error('ENOENT'); // 首轮文件未就绪，验证轮询而非固定 sleep
        }
        return '53187\n/devtools/browser/abc\n';
      },
      portPollIntervalMs: 1,
      delay: async () => undefined,
      createClient: (url) => {
        expect(url).toBe('ws://127.0.0.1:53187/devtools/browser/abc');
        return fakeClient as never;
      },
    });
    expect(session.hasBrowser()).toBe(true);
    await session.ensureConnected();
    expect(session.connected).toBe(true);
    expect(readCount).toBeGreaterThanOrEqual(2);
    await session.close();
  });
});

describe('browser 工具层 · 降级与执行（M7-2）', () => {
  it('无浏览器时 execute 返回 capability-missing 且不抛异常', async () => {
    const controller = new BrowserController({ detectExecutable: () => undefined });
    const tool = new BrowserNavigateTool(() => controller);
    const res = await tool.execute({ url: 'https://example.com' }, {
      workspaceRoot: undefined,
      signal: new AbortController().signal,
      taskId: 't',
      toolCallId: 'c',
    });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('BROWSER_CAPABILITY_MISSING');
    expect(res.content).toContain('静态检查');
  });

  it('navigate 校验 url 必须 http(s)', async () => {
    const controller = new BrowserController({
      detectExecutable: () => '/usr/bin/chromium',
      spawn: () => ({ pid: 1, kill: () => true }) as never,
      makeUserDataDir: async () => '/tmp/ud',
      readFile: async () => '53187\n/devtools/browser/a\n',
      portPollIntervalMs: 1,
      delay: async () => undefined,
      createClient: () =>
        ({
          isConnected: true,
          connect: async () => undefined,
          send: async () => ({}),
          on: () => () => undefined,
          close: async () => undefined,
        }) as never,
    });
    const tool = new BrowserNavigateTool(() => controller);
    const bad = await tool.execute({ url: 'file:///etc/passwd' }, {
      workspaceRoot: undefined,
      signal: new AbortController().signal,
      taskId: 't',
      toolCallId: 'c',
    });
    expect(bad.ok).toBe(false);
  });

  it('evaluate 经假连接返回序列化结果', async () => {
    const controller = new BrowserController({
      detectExecutable: () => '/usr/bin/chromium',
      spawn: () => ({ pid: 1, kill: () => true }) as never,
      makeUserDataDir: async () => '/tmp/ud',
      readFile: async () => '1\n/devtools/browser/a\n',
      portPollIntervalMs: 1,
      delay: async () => undefined,
      createClient: () =>
        ({
          isConnected: true,
          connect: async () => undefined,
          send: async (method: string) =>
            method === 'Runtime.evaluate' ? { result: { value: { ok: true } } } : {},
          on: () => () => undefined,
          close: async () => undefined,
        }) as never,
    });
    const tool = new BrowserEvaluateTool(() => controller);
    const res = await tool.execute({ expression: '({ok:true})' }, {
      workspaceRoot: undefined,
      signal: new AbortController().signal,
      taskId: 't',
      toolCallId: 'c',
    });
    expect(res.ok).toBe(true);
    expect(res.content).toContain('ok');
  });
});
