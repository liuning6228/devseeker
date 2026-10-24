/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M6-5 白盒回归 · 补全评审缺陷（CODE-REVIEW-0.9.9 D-06 / D-15 / D-16 / D-17 / D-18 / D-19）
 *
 * - D-06：MCP server 的 stderr 日志被当成 transport error → 拒绝全部在途请求；
 * - D-15：`close()` 的 SIGKILL 兜底以 `child.killed` 判断，SIGTERM 发出后恒为 true → 死代码；
 * - D-16：`initialize()` 失败后 `startedHandshake` 不复位 → 无法重试；
 * - D-17：hook 超时只杀 shell，孙进程持有 stdio 时 close 不来 → hook 链挂起；
 * - D-18：checkpoint `index.json` 非原子写；
 * - D-19：checkpoint 以 utf-8 往返内容 → 非 UTF-8 / 二进制文件回滚后损坏。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { spawn } from 'node:child_process';
import { StdioTransport } from '../../src/core/mcp/stdio-transport.js';
import { McpClient } from '../../src/core/mcp/client.js';
import { TransportBase } from '../../src/core/mcp/transport.js';
import type { JsonRpcMessage, JsonRpcRequest } from '../../src/core/mcp/protocol.js';
import { runHookCommand } from '../../src/core/hooks/executor.js';
import type { HookPayload } from '../../src/core/hooks/types.js';
import { CheckpointStore } from '../../src/core/checkpoints/store.js';
import { CheckpointCoordinator } from '../../src/core/checkpoints/coordinator.js';
import type { Message } from '../../src/providers/types.js';
import { initLogger } from '../../src/infra/logger.js';
import { makeTempDir } from '../helpers/tmp.js';

beforeEach(() => {
  initLogger({ logDir: path.join(os.tmpdir(), 'devseeker-test-logs'), level: 'error', dev: false });
});

// ─────────── D-06 ───────────

describe('D-06 · MCP stderr 不打断在途请求', () => {
  it('server 先刷 stderr 再回包 → 请求成功，stderr 尾部进入退出原因', async () => {
    // 极简 MCP server：每收到一行请求，先写一段 stderr 日志，再回同 id 的结果
    const script = [
      "const rl = require('readline').createInterface({ input: process.stdin });",
      "rl.on('line', (l) => {",
      '  const m = JSON.parse(l);',
      "  if (m.id === undefined) return;",
      "  process.stderr.write('INFO server log line for ' + m.method + '\\n');",
      "  setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: m.method } }) + '\\n'), 30);",
      '});',
    ].join('\n');
    const t = new StdioTransport({ command: process.execPath, args: ['-e', script] });
    const client = new McpClient(t, { requestTimeoutMs: 5000 });
    const closeReasons: string[] = [];
    t.onClose((r) => closeReasons.push(r ?? ''));
    try {
      const init = await client.initialize();
      expect(init).toEqual({ ok: 'initialize' });
      await expect(client.ping()).resolves.toBeUndefined();
    } finally {
      await client.close('test done');
    }
    expect(closeReasons[0]).toBe('test done');
  }, 15_000);
});

// ─────────── D-15 ───────────

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  signals: string[];
  kill(sig?: string): boolean;
};

function fakeSpawn(opts: { exitOnTerm: boolean }): { spawnImpl: typeof spawn; child: () => FakeChild } {
  let current: FakeChild | undefined;
  const spawnImpl = ((): FakeChild => {
    const c = new EventEmitter() as FakeChild;
    c.stdin = new PassThrough();
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.killed = false;
    c.exitCode = null;
    c.signalCode = null;
    c.signals = [];
    c.kill = (sig = 'SIGTERM') => {
      c.signals.push(sig);
      // Node 语义：信号发送成功即 killed=true，与进程是否已退出无关
      c.killed = true;
      if (opts.exitOnTerm || sig === 'SIGKILL') {
        c.signalCode = sig as NodeJS.Signals;
        setImmediate(() => c.emit('exit', null, sig));
      }
      return true;
    };
    current = c;
    return c;
  }) as unknown as typeof spawn;
  return { spawnImpl, child: () => current! };
}

describe('D-15 · close() 的 SIGKILL 兜底', () => {
  it('SIGTERM 后仍未退出 → 150ms 后补 SIGKILL', async () => {
    const f = fakeSpawn({ exitOnTerm: false });
    const t = new StdioTransport({ command: 'fake', spawnImpl: f.spawnImpl });
    await t.start();
    await t.close('bye');
    await new Promise((r) => setTimeout(r, 300));
    expect(f.child().signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('SIGTERM 后已退出 → 不再 SIGKILL', async () => {
    const f = fakeSpawn({ exitOnTerm: true });
    const t = new StdioTransport({ command: 'fake', spawnImpl: f.spawnImpl });
    await t.start();
    await t.close('bye');
    await new Promise((r) => setTimeout(r, 300));
    expect(f.child().signals).toEqual(['SIGTERM']);
  });
});

// ─────────── D-16 ───────────

class ScriptedTransport extends TransportBase {
  public sent: JsonRpcMessage[] = [];
  /** 每次收到 initialize 请求时依次取出：true=成功回包，false=错误回包 */
  constructor(private readonly plan: boolean[]) {
    super();
  }
  async start(): Promise<void> {
    this.started = true;
  }
  async send(msg: JsonRpcMessage): Promise<void> {
    this.sent.push(msg);
    const req = msg as JsonRpcRequest;
    if (req.method !== 'initialize' || req.id === undefined) return;
    const ok = this.plan.shift();
    queueMicrotask(() => {
      this.emitMessage(
        ok
          ? ({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 'x', capabilities: {}, serverInfo: { name: 's', version: '1' } } } as JsonRpcMessage)
          : ({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'not ready' } } as unknown as JsonRpcMessage),
      );
    });
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

describe('D-16 · initialize 失败后可重试', () => {
  it('首次握手失败 → 第二次 initialize 正常完成', async () => {
    const t = new ScriptedTransport([false, true]);
    const c = new McpClient(t);
    await expect(c.initialize()).rejects.toBeTruthy();
    expect(c.isInitialized).toBe(false);
    const res = await c.initialize();
    expect(res.serverInfo).toEqual({ name: 's', version: '1' });
    expect(c.isInitialized).toBe(true);
  });
});

// ─────────── D-17 ───────────

describe('D-17 · hook 超时终止进程树且必定 resolve', () => {
  it('孙进程继承 stdio 长时间存活 → 超时后限时内返回 timedOut', async () => {
    const cwd = await makeTempDir('m6-5-hook-');
    // 孙进程 stdio:inherit → 持有 hook 的 stdout/stderr 管道；只杀 shell 时 close 永远不来
    const grand = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'inherit'});setTimeout(()=>{},30000)";
    const command = `"${process.execPath}" -e "${grand.replace(/"/g, '\\"')}"`;
    const payload = { event: 'pre_task', taskId: 't1', timestamp: Date.now(), userInput: '' } as HookPayload;
    const started = Date.now();
    const r = await runHookCommand({ event: 'pre_task', command, timeoutMs: 500 }, payload, { workspaceRoot: cwd });
    const elapsed = Date.now() - started;
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(-1);
    // 超时 500ms + 终止兜底 2s 内必须返回
    expect(elapsed).toBeLessThan(5_000);
  }, 20_000);

  it('abort 同样走进程树终止并返回', async () => {
    const cwd = await makeTempDir('m6-5-hook-abort-');
    const command = `"${process.execPath}" -e "setTimeout(()=>{},30000)"`;
    const payload = { event: 'pre_task', taskId: 't1', timestamp: Date.now(), userInput: '' } as HookPayload;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await runHookCommand({ event: 'pre_task', command, timeoutMs: 30_000 }, payload, {
      workspaceRoot: cwd,
      signal: ac.signal,
    });
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(false);
  }, 20_000);
});

// ─────────── D-18 / D-19 ───────────

const msgs: Message[] = [{ role: 'user', content: 'hi' }];

describe('D-18 / D-19 · checkpoint 原子索引 + 字节级回滚', () => {
  it('非 UTF-8 字节（GBK / 二进制）回滚后逐字节一致，且 precheck 不误报冲突', async () => {
    const root = await makeTempDir('m6-5-cp-');
    const store = new CheckpointStore({ workspaceRoot: root });
    const coord = new CheckpointCoordinator({ store, workspaceRoot: root });
    // "中文" 的 GBK 编码 + 非法 UTF-8 + NUL
    const original = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xff, 0xfe, 0x00, 0x80, 0x0a]);
    const target = path.join(root, 'gbk.txt');
    await fs.writeFile(target, original);

    coord.beginTurn();
    const cp = await coord.createStepCheckpoint({
      sessionId: 's1',
      messages: msgs,
      toolName: 'write_file',
      toolArgs: { file_path: 'gbk.txt' },
    });
    expect(cp).toBeDefined();

    // 快照 hash 与磁盘原始字节一致 → 未修改时无冲突
    const pre = await store.precheckRevert(cp!.id, 's1');
    expect(pre.conflicts).toEqual([]);

    await fs.writeFile(target, 'overwritten by tool', 'utf-8');
    const res = await store.revert({ id: cp!.id, sessionId: 's1', currentMessages: msgs });
    expect(res.filesApplied).toBe(1);
    const restored = await fs.readFile(target);
    expect(restored.equals(original)).toBe(true);
  });

  it('索引写入不残留临时文件，且内容可解析', async () => {
    const root = await makeTempDir('m6-5-cp-idx-');
    const store = new CheckpointStore({ workspaceRoot: root });
    const coord = new CheckpointCoordinator({ store, workspaceRoot: root });
    await fs.writeFile(path.join(root, 'a.ts'), 'V1', 'utf-8');
    coord.beginTurn();
    for (let i = 0; i < 3; i++) {
      await coord.createStepCheckpoint({
        sessionId: 's1',
        messages: msgs,
        toolName: 'write_file',
        toolArgs: { file_path: 'a.ts' },
      });
    }
    const list = await store.list('s1');
    expect(list).toHaveLength(3);
    const cpRoot = path.join(root, '.devseeker', 'checkpoints');
    const leftovers: string[] = [];
    for (const dir of [path.join(cpRoot, 's1'), path.join(cpRoot, 'files')]) {
      for (const name of await fs.readdir(dir)) if (name.includes('.tmp-')) leftovers.push(name);
    }
    expect(leftovers).toEqual([]);
  });
});
