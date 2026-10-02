/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * TerminalProcess · read() 流挂起回归
 *
 * 线上现象（2026-10）：命令实际已执行完，但工具一直等到外层 timeoutMs（最高 300s）
 * 才返回 timedOut → 误报 TOOL.EXEC.TIMEOUT。根因：shell integration 的
 * execution.read() 流既不发射 633;D 也不自然结束（已知竞态 microsoft/vscode#316556，
 * 复合/管道命令尤易触发），而旧实现的读流循环只与「流数据 / continue()」竞速，
 * 权威「命令结束」事件 onDidEndTerminalShellExecution 仅在循环退出后才消费。
 *
 * 修复：把该事件纳入循环竞速——流挂起时凭事件及时收口并取回 exitCode。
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

describe('TerminalProcess · read() 流挂起时靠命令结束事件收口', () => {
  it('流既不吐 633;D 也不结束 → 触发 onDidEndTerminalShellExecution 即完成（不再挂到超时）', async () => {
    const capture: { execution?: unknown } = {};
    const terminal = makeHangingTerminal(capture);

    const proc = new TerminalProcess();
    const completed = new Promise<TerminalCompletionDetails>((resolve) => {
      proc.once('completed', (d) => resolve(d ?? {}));
    });

    const runPromise = proc.run(
      terminal,
      'npx vitest run packages --reporter=basic > .m.txt 2>&1; node -e "x"',
    );

    // 让 executeCommand 与监听器注册完成，循环阻塞在 Promise.race
    await new Promise((r) => setTimeout(r, 30));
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
});
