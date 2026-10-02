/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * TerminalProcess · read() 流挂起 / 命令结束事件竞态回归
 *
 * 线上现象（2026-10）：命令实际已执行完，但工具一直等到外层 timeoutMs（最高 300s）
 * 才返回 timedOut → 误报 TOOL.EXEC.TIMEOUT。根因：shell integration 的
 * execution.read() 流既不发射 633;D 也不自然结束（已知竞态 microsoft/vscode#316556，
 * 复合/管道命令尤易触发），而旧实现的读流循环只与「流数据 / continue()」竞速，
 * 权威「命令结束」事件 onDidEndTerminalShellExecution 仅在循环退出后才消费。
 *
 * 修复：把该事件纳入循环竞速——流挂起时凭事件及时收口并取回 exitCode。
 *
 * R1 加固（本次）：结束事件先到、但流里还压着已排队的尾块（含尾部输出 / 633;D）时，
 * 不立即 break，而是开一个短暂「排空窗口」把已排队 chunk 抽干再收口，避免丢失输出尾巴。
 *
 * 覆盖：
 *  1. 干净挂起 + 事件 → 及时收口取回 exitCode（原用例）
 *  2. R1：事件先到、随后到达的尾块被排空窗口捕获（输出不被截断）
 *  3. 事件从不触发 → 不提前假成功，只能靠 continue() 收口
 *  4. 正常 633;D 完成且事件也触发 → 输出完整、exitCode 正确、不重复不丢失
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  TerminalProcess,
  type TerminalCompletionDetails,
} from '../../src/core/tools/vscode-terminal.js';
// 经 vitest alias，源码 `import * as vscode` 与本 mock 为同一模块实例，
// 因此这里触发的是 run() 实际注册的那批监听器。
import { __fireEndTerminalShellExecution } from 'vscode';
import { initLogger } from '../../src/infra/logger.js';
import * as os from 'node:os';
import * as path from 'node:path';

type TerminalLike = Parameters<TerminalProcess['run']>[0];

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** 构造一个 read() 永不 resolve next（既不发射也不结束）的假终端 */
function makeHangingTerminal(capture: { execution?: unknown }): TerminalLike {
  return {
    shellIntegration: {
      executeCommand: (_cmd: string) => {
        // 返回的 execution 对象即 run() 内 `const execution = ...executeCommand(cmd)` 拿到的引用，
        // onDidEndTerminalShellExecution 靠 event.execution === execution 匹配，必须捕获这个返回对象。
        const execution = {
          read: () => ({
            [Symbol.asyncIterator]: () => ({
              next: () => new Promise<IteratorResult<string>>(() => {
                /* 永挂：模拟 execution.read() 卡死 */
              }),
              return: () => Promise.resolve({ done: true, value: undefined }),
            }),
          }),
        };
        capture.execution = execution;
        return execution;
      },
    },
  } as unknown as TerminalLike;
}

/**
 * 手动队列流：push() 推入一块数据；若此刻有挂起的 next() 立即喂给它，否则入队。
 * 用于精确编排「事件」与「尾块」的先后到达顺序。
 */
function makeStreamQueue() {
  const queued: string[] = [];
  let waiter: ((r: IteratorResult<string>) => void) | null = null;
  let closed = false;
  return {
    push(s: string): void {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w({ done: false, value: s });
      } else {
        queued.push(s);
      }
    },
    close(): void {
      closed = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w({ done: true, value: undefined });
      }
    },
    next(): Promise<IteratorResult<string>> {
      if (queued.length) return Promise.resolve({ done: false, value: queued.shift()! });
      if (closed) return Promise.resolve({ done: true, value: undefined });
      return new Promise<IteratorResult<string>>((resolve) => {
        waiter = resolve;
      });
    },
  };
}

function makeQueueTerminal(capture: { execution?: unknown; stream?: ReturnType<typeof makeStreamQueue> }): TerminalLike {
  return {
    shellIntegration: {
      executeCommand: (_cmd: string) => {
        const stream = makeStreamQueue();
        const execution = {
          read: () => ({
            [Symbol.asyncIterator]: () => ({
              next: () => stream.next(),
              return: () => {
                stream.close();
                return Promise.resolve({ done: true, value: undefined });
              },
            }),
          }),
        };
        capture.execution = execution;
        capture.stream = stream;
        return execution;
      },
    },
  } as unknown as TerminalLike;
}

function collectCompleted(proc: TerminalProcess): Promise<TerminalCompletionDetails> {
  return new Promise((resolve) => {
    proc.once('completed', (d) => resolve(d ?? {}));
  });
}

describe('TerminalProcess · read() 流挂起时靠命令结束事件收口', () => {
  it('1) 流既不吐 633;D 也不结束 → 触发 onDidEndTerminalShellExecution 即完成（不再挂到超时）', async () => {
    const capture: { execution?: unknown } = {};
    const terminal = makeHangingTerminal(capture);

    const proc = new TerminalProcess();
    const completed = collectCompleted(proc);

    const runPromise = proc.run(
      terminal,
      'npx vitest run packages --reporter=basic > .m.txt 2>&1; node -e "x"',
    );

    // 让 executeCommand 与监听器注册完成，循环阻塞在 Promise.race
    await tick(30);
    __fireEndTerminalShellExecution({ execution: capture.execution, exitCode: 0 });

    const details = await Promise.race([
      completed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('run() 未收口：疑似仍挂到超时')), 3_000),
      ),
    ]);

    expect(details.exitCode).toBe(0);
    await runPromise;
  }, 8_000);

  it('2) R1：结束事件先到、随后到达的尾块被排空窗口捕获（输出不被截断）', async () => {
    const capture: { execution?: unknown; stream?: ReturnType<typeof makeStreamQueue> } = {};
    const terminal = makeQueueTerminal(capture);

    const proc = new TerminalProcess();
    const completed = collectCompleted(proc);
    const runPromise = proc.run(terminal, 'some-command');

    // 先推一块「不含 633;D」的输出，循环消费后再次阻塞在 next()
    capture.stream!.push('alpha\n');
    await tick(30);

    // 事件先到 → 进入排空窗口；紧接着推入携带尾块输出 + 633;D;3 的 chunk
    __fireEndTerminalShellExecution({ execution: capture.execution, exitCode: 3 });
    await tick(5);
    capture.stream!.push('TAIL-MARKER-line\n]633;D;3');

    const details = await Promise.race([
      completed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('未在排空窗口内收口')), 3_000)),
    ]);
    await runPromise;

    // 尾块输出被排空捕获（事件路径本身不会把 TAIL 写入 fullOutput）
    expect(proc.getFullOutput()).toContain('TAIL-MARKER-line');
    expect(details.exitCode).toBe(3);
  }, 8_000);

  it('3) 事件从不触发 → 不提前假成功，只能靠 continue() 收口', async () => {
    const capture: { execution?: unknown } = {};
    const terminal = makeHangingTerminal(capture);

    const proc = new TerminalProcess();
    let completedSeen = false;
    proc.once('completed', () => {
      completedSeen = true;
    });
    const runPromise = proc.run(terminal, 'long-running-command');

    // 事件不触发：一段时间内不应完成（不被 120s safety / 排空窗口误判提前结束）
    await tick(300);
    expect(completedSeen).toBe(false);

    // 外部中止（对应 runCommand 命中 timeoutMs 调 process.continue()）→ 收口
    proc.continue();
    await runPromise;
    expect(completedSeen).toBe(true);
  }, 8_000);

  it('4) 正常 633;D 完成且事件也触发 → 输出完整、exitCode 正确、不重复不丢失', async () => {
    const capture: { execution?: unknown; stream?: ReturnType<typeof makeStreamQueue> } = {};
    const terminal = makeQueueTerminal(capture);

    const proc = new TerminalProcess();
    const completed = collectCompleted(proc);
    const runPromise = proc.run(terminal, 'echo-and-done');

    capture.stream!.push('one\n');
    await tick(20);
    capture.stream!.push('two\n]633;D;0');
    // 命令在流里已正常结束；随后事件也触发（模拟双来源），不应造成额外输出或异常
    __fireEndTerminalShellExecution({ execution: capture.execution, exitCode: 0 });

    const details = await Promise.race([
      completed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('未正常收口')), 3_000)),
    ]);
    await runPromise;

    const out = proc.getFullOutput();
    expect(out).toContain('one');
    expect(out).toContain('two');
    expect(details.exitCode).toBe(0);
  }, 8_000);
});
