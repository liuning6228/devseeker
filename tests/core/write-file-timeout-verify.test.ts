/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 写类工具「假超时」回归（2026-10）
 *
 * 线上现象：write_file 报 TOOL.EXEC.TIMEOUT（30000ms），但目标文件其实已写成。
 * 根因：ToolRunner.withTimeout 只竞速、不取消底层 Promise；本地 fs 写在 Windows
 * 上因 Defender 实时扫描 / 监听器占用句柄 / libuv 线程池争用被拖过默认 30s，
 * 判定超时后 fs 才落盘 → 假阴性诱导无谓重试。
 *
 * 修复：
 *  1) write_file / append_file / search_replace 的 executionTimeoutMs 放宽到 120s；
 *  2) 工具声明 verifyTimeoutSuccess，registry 在 TOOL_EXEC_TIMEOUT 时回查目标文件
 *     mtime 是否落在本次调用窗口内 → 已落盘则改判成功，无法确认则维持超时。
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { WriteFileTool } from '../../src/core/tools/write_file.js';
import { AppendFileTool } from '../../src/core/tools/append_file.js';
import { SearchReplaceTool } from '../../src/core/tools/search_replace.js';
import { ToolRegistry, ToolRunner } from '../../src/core/tools/registry.js';
import type { ITool, ToolContext, ToolResult } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';
import { initLogger } from '../../src/infra/logger.js';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dualmind-wfverify-'));
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  initLogger({ logDir: path.join(os.tmpdir(), 'dualmind-test-logs'), level: 'error', dev: false });
});

function makeCtx(workspaceRoot: string | undefined = tmpRoot): ToolContext {
  return {
    workspaceRoot,
    signal: new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
  } as unknown as ToolContext;
}

describe('写类工具假超时修复', () => {
  it('1) 预算放宽到 120s（不再吃默认 30s）', () => {
    expect(new WriteFileTool().executionTimeoutMs).toBe(120_000);
    expect(new AppendFileTool().executionTimeoutMs).toBe(120_000);
    expect(new SearchReplaceTool().executionTimeoutMs).toBe(120_000);
  });

  it('2) verifyTimeoutSuccess：文件在本次窗口内已落盘 → 判定成功', async () => {
    const tool = new WriteFileTool();
    await fs.writeFile(path.join(tmpRoot, 'landed.txt'), 'hello', 'utf8');
    const since = Date.now() - 1000; // 写入发生在 since 之后
    const res = await tool.verifyTimeoutSuccess!(
      { file_path: 'landed.txt', content: 'hello' },
      makeCtx(),
      since,
    );
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(true);
    expect(res!.content).toContain('超时回查');
  });

  it('3) verifyTimeoutSuccess：文件不存在 → null', async () => {
    const tool = new WriteFileTool();
    const res = await tool.verifyTimeoutSuccess!(
      { file_path: 'nope-does-not-exist.txt', content: 'x' },
      makeCtx(),
      Date.now() - 1000,
    );
    expect(res).toBeNull();
  });

  it('4) verifyTimeoutSuccess：文件 mtime 早于本次窗口（非本次写入）→ null', async () => {
    const tool = new WriteFileTool();
    const fp = path.join(tmpRoot, 'old.txt');
    await fs.writeFile(fp, 'x', 'utf8');
    const st = await fs.stat(fp);
    const res = await tool.verifyTimeoutSuccess!(
      { file_path: 'old.txt', content: 'x' },
      makeCtx(),
      st.mtimeMs + 60_000, // sinceMs 远晚于 mtime → 判定非本次写入
    );
    expect(res).toBeNull();
  });

  it('5) verifyTimeoutSuccess：无 workspaceRoot → null', async () => {
    const tool = new WriteFileTool();
    const res = await tool.verifyTimeoutSuccess!(
      { file_path: 'a.txt', content: 'x' },
      makeCtx(undefined),
      Date.now(),
    );
    expect(res).toBeNull();
  });

  it('6) ToolRunner 集成：execute 超时但 verify 回查确认 → 改判成功', async () => {
    const registry = new ToolRegistry();
    const lateWrite: ITool<Record<string, unknown>, ToolResult> = {
      name: 'fake_late_write',
      description: '',
      parameters: {},
      safetyLevel: 'read_only',
      executionTimeoutMs: 120_000,
      async execute() {
        // 慢于外层 timeoutMs(40) 才完成，模拟「超时判定后才落盘」
        await new Promise((r) => setTimeout(r, 300));
        return { ok: true, content: 'late-but-completed' };
      },
      async verifyTimeoutSuccess() {
        return { ok: true, content: 'verified applied' };
      },
    };
    registry.register(lateWrite);
    const runner = new ToolRunner(registry);
    const result = await runner.run({
      toolCallId: 'c',
      name: 'fake_late_write',
      args: {},
      workspaceRoot: tmpRoot,
      signal: new AbortController().signal,
      taskId: 't',
      timeoutMs: 40,
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('verified applied');
  });

  it('7) ToolRunner 集成：execute 超时且 verify 返回 null → 维持 TOOL.EXEC.TIMEOUT', async () => {
    const registry = new ToolRegistry();
    const realTimeout: ITool<Record<string, unknown>, ToolResult> = {
      name: 'fake_real_timeout',
      description: '',
      parameters: {},
      safetyLevel: 'read_only',
      executionTimeoutMs: 120_000,
      async execute() {
        await new Promise((r) => setTimeout(r, 300));
        return { ok: true, content: 'never-reached' };
      },
      async verifyTimeoutSuccess() {
        return null;
      },
    };
    registry.register(realTimeout);
    const runner = new ToolRunner(registry);
    const result = await runner.run({
      toolCallId: 'c',
      name: 'fake_real_timeout',
      args: {},
      workspaceRoot: tmpRoot,
      signal: new AbortController().signal,
      taskId: 't',
      timeoutMs: 40,
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe(ErrorCodes.TOOL_EXEC_TIMEOUT);
  });
});
