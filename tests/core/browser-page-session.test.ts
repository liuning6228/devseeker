/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * B0 · CDP page 会话与 console 可用性（v1.1.1 阻断修复）
 *
 * 三个已发布阻断的同源根因是「命令/事件发错会话」：
 * - B1：`Page.*` 发到 browser 级会话 → 真实 Chrome 返回 `-32601 'Page.navigate' wasn't found`；
 * - B2：`Log.enable` / `Runtime.enable` 同样发错会话，且失败被 `.catch(() => undefined)` 吞掉
 *   → `browser_console` 在真机上恒返回「无错误」（比导航失败更危险）。
 *
 * 本文件把三条不变量固化下来：
 * 1. `sendTo(sessionId, …)` 的帧带 `sessionId`，响应仍按 `id` 路由；
 * 2. `on(event, cb, sessionId)` 只收该 session 的事件，全局监听保持旧行为；
 * 3. page 会话不可用（Target 域缺失）时回退 browser 级 `send`，且 console 采集失败
 *    **不得**伪装成「没有报错」。
 */

import { describe, it, expect } from 'vitest';
import { WebSocketServer } from 'ws';
import { CdpClient } from '../../src/core/browser/cdp-client.js';
import { BrowserSession, type BrowserClient } from '../../src/core/browser/session.js';
import { BrowserController, BrowserConsoleTool } from '../../src/core/tools/browser.js';

interface RecordingCdp {
  url: string;
  frames: Array<Record<string, unknown>>;
  pushEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
  close: () => Promise<void>;
}

async function startRecordingCdp(): Promise<RecordingCdp> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const frames: Array<Record<string, unknown>> = [];

  wss.on('connection', (sock) => {
    sock.on('message', (raw: Buffer) => {
      const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      frames.push(frame);
      // 响应带同样的 sessionId（真实 CDP 行为），验证仍按 id 路由
      const reply: Record<string, unknown> = { id: frame.id, result: { ok: true } };
      if (frame.sessionId) reply.sessionId = frame.sessionId;
      sock.send(JSON.stringify(reply));
    });
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    frames,
    pushEvent: (method, params, sessionId) => {
      const payload: Record<string, unknown> = { method, params };
      if (sessionId) payload.sessionId = sessionId;
      for (const c of wss.clients) c.send(JSON.stringify(payload));
    },
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}

describe('CdpClient · page session（B1）', () => {
  it('sendTo 的帧带 sessionId，响应仍按 id 解析', async () => {
    const server = await startRecordingCdp();
    const client = new CdpClient(server.url);
    await client.connect();
    try {
      const res = (await client.sendTo('S1', 'Page.navigate', { url: 'https://example.com' })) as {
        ok?: boolean;
      };
      expect(res.ok).toBe(true);
      const frame = server.frames.find((f) => f['method'] === 'Page.navigate');
      expect(frame?.['sessionId']).toBe('S1');

      // 不带 session 的 send 保持旧形状（不能凭空多出 sessionId 字段）
      await client.send('Runtime.evaluate', { expression: '1' });
      const plain = server.frames.find((f) => f['method'] === 'Runtime.evaluate');
      expect(plain && 'sessionId' in plain).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('on(event, cb, sessionId) 只派发该 session 的事件；全局监听仍收全部', async () => {
    const server = await startRecordingCdp();
    const client = new CdpClient(server.url);
    await client.connect();
    try {
      const scoped: string[] = [];
      const global: string[] = [];
      client.on('Log.entryAdded', (p) => scoped.push(String((p as { tag?: string }).tag)), 'S1');
      client.on('Log.entryAdded', (p) => global.push(String((p as { tag?: string }).tag)));

      server.pushEvent('Log.entryAdded', { tag: 'other-session' }, 'S2');
      server.pushEvent('Log.entryAdded', { tag: 'mine' }, 'S1');
      server.pushEvent('Log.entryAdded', { tag: 'no-session' });
      // 事件是异步的：等事件循环把帧读完
      await new Promise((r) => setTimeout(r, 60));

      expect(scoped).toEqual(['mine']);
      expect(global).toEqual(['other-session', 'mine', 'no-session']);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

/** 可编程的假客户端（覆盖 page attach 的三种分支） */
function makeFakeClient(over: {
  targetInfos?: Array<{ targetId: string; type: string; url: string }>;
  targetsThrows?: boolean;
  createdTargetId?: string;
  sessionId?: string;
}): {
  client: BrowserClient;
  calls: Array<{ method: string; sessionId?: string }>;
} {
  const calls: Array<{ method: string; sessionId?: string }> = [];
  const client: BrowserClient = {
    isConnected: true,
    connect: async () => undefined,
    close: async () => undefined,
    on: () => () => undefined,
    send: async (method: string) => {
      calls.push({ method });
      if (method === 'Target.getTargets') {
        if (over.targetsThrows) throw new Error('CDP -32601: Target.getTargets wasn\'t found');
        return { targetInfos: over.targetInfos ?? [] };
      }
      if (method === 'Target.createTarget') return { targetId: over.createdTargetId ?? 'T9' };
      if (method === 'Target.attachToTarget') return { sessionId: over.sessionId ?? 'S1' };
      return {};
    },
    sendTo: async (sessionId: string, method: string) => {
      calls.push({ method, sessionId });
      return {};
    },
  };
  return { client, calls };
}

function sessionWith(client: BrowserClient): BrowserSession {
  return new BrowserSession({
    detectExecutable: () => '/usr/bin/chromium',
    spawn: () => ({ pid: 1, kill: () => true }) as never,
    makeUserDataDir: async () => '/tmp/ud',
    readFile: async () => '1\n/devtools/browser/a\n',
    portPollIntervalMs: 1,
    delay: async () => undefined,
    createClient: () => client,
  });
}

describe('BrowserSession · page attach（B1）', () => {
  it('已有 page → attachToTarget{flatten} → pageSend 走 sendTo', async () => {
    const { client, calls } = makeFakeClient({
      targetInfos: [
        { targetId: 'T0', type: 'browser', url: '' },
        { targetId: 'TX', type: 'page', url: 'about:blank' },
      ],
      sessionId: 'S1',
    });
    const session = sessionWith(client);
    await session.ensureConnected();
    const sid = await session.ensurePageSession();
    expect(sid).toBe('S1');
    expect(session.currentPageTargetId).toBe('TX');

    await session.pageSend('Page.navigate', { url: 'https://example.com' });
    const nav = calls.find((c) => c.method === 'Page.navigate');
    expect(nav?.sessionId).toBe('S1');

    // 幂等：不会重复 attach
    await session.ensurePageSession();
    expect(calls.filter((c) => c.method === 'Target.attachToTarget')).toHaveLength(1);
  });

  it('没有 page target → createTarget 后 attach', async () => {
    const { client, calls } = makeFakeClient({ targetInfos: [], createdTargetId: 'T9', sessionId: 'S2' });
    const session = sessionWith(client);
    await session.ensureConnected();
    expect(await session.ensurePageSession()).toBe('S2');
    expect(calls.some((c) => c.method === 'Target.createTarget')).toBe(true);
    expect(session.currentPageTargetId).toBe('T9');
  });

  it('Target 域不可用（-32601）→ 返回 null 且 pageSend 回退 browser 级 send', async () => {
    const { client, calls } = makeFakeClient({ targetsThrows: true });
    const session = sessionWith(client);
    await session.ensureConnected();
    expect(await session.ensurePageSession()).toBeNull();
    await session.pageSend('Page.navigate', { url: 'https://example.com' });
    const nav = calls.find((c) => c.method === 'Page.navigate');
    expect(nav?.sessionId).toBeUndefined();
  });
});

describe('BrowserController · console 可用性（B2）', () => {
  it('Log/Runtime 域启用全部失败 → consoleUnavailable，且 browser_console 不返回“无错误”', async () => {
    const controller = new BrowserController({
      detectExecutable: () => '/usr/bin/chromium',
      spawn: () => ({ pid: 1, kill: () => true }) as never,
      makeUserDataDir: async () => '/tmp/ud',
      readFile: async () => '1\n/devtools/browser/a\n',
      portPollIntervalMs: 1,
      delay: async () => undefined,
      createClient: () => ({
        isConnected: true,
        connect: async () => undefined,
        close: async () => undefined,
        on: () => () => undefined,
        send: async (method: string) => {
          if (method === 'Target.getTargets') return { targetInfos: [] };
          if (method === 'Target.createTarget') return { targetId: 'T1' };
          if (method === 'Target.attachToTarget') return { sessionId: 'S1' };
          if (method === 'Log.enable' || method === 'Runtime.enable') {
            throw new Error(`CDP -32601: ${method} wasn't found`);
          }
          return {};
        },
        sendTo: async (_sid: string, method: string) => {
          if (method === 'Log.enable' || method === 'Runtime.enable') {
            throw new Error(`CDP -32601: ${method} wasn't found`);
          }
          return {};
        },
      }),
    });

    const tool = new BrowserConsoleTool(() => controller);
    const res = await tool.execute({}, {
      workspaceRoot: undefined,
      signal: new AbortController().signal,
      taskId: 't',
      toolCallId: 'c',
    });

    expect(controller.consoleUnavailable).toBe(true);
    expect(res.content).toContain('不可用');
    expect(res.content).not.toContain('（无 console 错误或警告）');
    // 采集不可用时不得给结构化“0 错误”，否则验证门会把假阴性当证据
    expect(res.display?.['consoleErrors']).toBeUndefined();
  });

  it('Runtime 域启用成功 → 可用，且 consoleAPICalled 被计入错误', async () => {
    let fireConsole: ((params: Record<string, unknown>) => void) | undefined;
    const controller = new BrowserController({
      detectExecutable: () => '/usr/bin/chromium',
      spawn: () => ({ pid: 1, kill: () => true }) as never,
      makeUserDataDir: async () => '/tmp/ud',
      readFile: async () => '1\n/devtools/browser/a\n',
      portPollIntervalMs: 1,
      delay: async () => undefined,
      createClient: () => ({
        isConnected: true,
        connect: async () => undefined,
        close: async () => undefined,
        on: (event: string, cb: (p: Record<string, unknown>) => void) => {
          if (event === 'Runtime.consoleAPICalled') fireConsole = cb;
          return () => undefined;
        },
        send: async (method: string) => {
          if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'T1', type: 'page', url: 'http://localhost' }] };
          if (method === 'Target.attachToTarget') return { sessionId: 'S1' };
          if (method === 'Log.enable') throw new Error('-32601');
          return {};
        },
        sendTo: async (_sid: string, method: string) => {
          if (method === 'Log.enable') throw new Error('-32601');
          return {};
        },
      }),
    });

    await controller.prepare();
    expect(controller.consoleUnavailable).toBe(false);
    fireConsole?.({ type: 'error', args: [{ value: 'boom' }] });
    const errs = controller.drainConsoleErrors();
    expect(errs.join('\n')).toContain('boom');
  });
});
