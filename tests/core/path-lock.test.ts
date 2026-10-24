/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-B3 白盒回归 · 并行写同一文件必须串行 / 跨 owner 覆盖必须拒绝。
 *
 * 缺陷复现（修复前必失败）：
 * `write_file` 是「整文件覆盖」，同一轮并行调用或并行可写子代理同时编辑同一文件时，
 * 双方都基于各自读到的旧内容写入，后写者静默覆盖前者，而**双方都返回成功**——
 * 用户只看到一半改动。
 *
 * 修复分两层：
 * 1. `path-lock`：编辑类工具执行前按目标路径排队（同路径串行、异路径并行）；
 * 2. `FileStateCache.writtenBy`：即使 mtime 已被刷新，另一个 owner 的整文件覆盖也被拒。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  acquirePathLock,
  pendingPathLockCount,
  resetPathLocks,
  withPathLock,
} from '../../src/core/tools/path-lock.js';
import {
  FileStateCache,
  refreshFileStateCacheAfterWrite,
} from '../../src/core/tools/file-state-cache.js';
import { WriteFileTool } from '../../src/core/tools/write_file.js';
import { ErrorCodes } from '../../src/core/errors/index.js';
import { initLogger } from '../../src/infra/logger.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('M5-B3 · path-lock 串行语义', () => {
  beforeEach(() => resetPathLocks());
  afterEach(() => resetPathLocks());

  it('同一路径的两个写入不重叠（严格串行）', async () => {
    const events: string[] = [];
    await Promise.all([
      withPathLock('/ws/a.ts', async () => {
        events.push('a:start');
        await sleep(15);
        events.push('a:end');
      }),
      withPathLock('/ws/a.ts', async () => {
        events.push('b:start');
        await sleep(5);
        events.push('b:end');
      }),
    ]);
    expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
  });

  it('不同路径可并行（并发度不被牺牲）', async () => {
    let active = 0;
    let peak = 0;
    const task = async (): Promise<void> => {
      await withPathLock(`/ws/${Math.random()}.ts`, async () => {
        active++;
        peak = Math.max(peak, active);
        await sleep(10);
        active--;
      });
    };
    await Promise.all([task(), task(), task()]);
    expect(peak).toBeGreaterThan(1);
  });

  it('release 幂等：重复释放不会误删后来者的排队链', async () => {
    const release1 = await acquirePathLock('/ws/dup.ts');
    const waiting = withPathLock('/ws/dup.ts', async () => 'done');
    release1();
    release1(); // 第二次必须是空操作
    await expect(waiting).resolves.toBe('done');
    expect(pendingPathLockCount()).toBe(0);
  });

  it('异常路径也会释放锁（withPathLock 的 finally）', async () => {
    await expect(
      withPathLock('/ws/boom.ts', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(pendingPathLockCount()).toBe(0);
    // 锁已释放 → 后续写入不会被永久挂起
    await expect(withPathLock('/ws/boom.ts', async () => 'ok')).resolves.toBe('ok');
  });

  it('Windows 路径大小写不敏感（同一文件只有一个锁）', async () => {
    if (process.platform !== 'win32') return; // 仅在 Windows 上要求大小写归一
    const events: string[] = [];
    await Promise.all([
      withPathLock('C:\\WS\\A.TS', async () => {
        events.push('upper:start');
        await sleep(15);
        events.push('upper:end');
      }),
      withPathLock('c:\\ws\\a.ts', async () => {
        events.push('lower:start');
        events.push('lower:end');
      }),
    ]);
    expect(events).toEqual(['upper:start', 'upper:end', 'lower:start', 'lower:end']);
  });
});

describe('M5-B3 · FileStateCache 的 owner / writtenBy 语义', () => {
  it('record 记录读取者；markWritten 保留 owner 并写入 writtenBy', () => {
    const cache = new FileStateCache();
    cache.record('/ws/a.ts', 100, 'task-a');
    expect(cache.get('/ws/a.ts')?.owner).toBe('task-a');
    expect(cache.get('/ws/a.ts')?.writtenBy).toBeUndefined();

    cache.markWritten('/ws/a.ts', 200, 'task-b');
    const entry = cache.get('/ws/a.ts');
    expect(entry?.recordedMtimeMs).toBe(200);
    expect(entry?.owner).toBe('task-a');
    expect(entry?.writtenBy).toBe('task-b');
  });

  it('重新 record（新的读取）会清掉旧的 writtenBy', () => {
    const cache = new FileStateCache();
    cache.markWritten('/ws/a.ts', 200, 'task-b');
    cache.record('/ws/a.ts', 300, 'task-a');
    expect(cache.get('/ws/a.ts')?.writtenBy).toBeUndefined();
  });
});

describe('M5-B3 · 跨 owner 整文件覆盖被拒绝（端到端）', () => {
  let tmpRoot: string;
  let filePath: string;

  beforeEach(async () => {
    initLogger({ logDir: path.join(os.tmpdir(), 'devseeker-test-logs'), level: 'error', dev: false });
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'm5b3-'));
    filePath = path.join(tmpRoot, 'a.ts');
    await fs.writeFile(filePath, 'v1\n', 'utf-8');
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function ctx(taskId: string, cache: FileStateCache) {
    return {
      workspaceRoot: tmpRoot,
      signal: new AbortController().signal,
      taskId,
      toolCallId: `c-${taskId}`,
      fileStateCache: cache,
    };
  }

  it('task-b 写过之后，task-a 的整文件覆盖被拒（修复前会静默覆盖）', async () => {
    const cache = new FileStateCache();
    const tool = new WriteFileTool();

    // task-a 读取（记录 owner），task-b 读取并写入
    const stat = await fs.stat(filePath);
    cache.record(filePath, stat.mtimeMs, 'task-a');
    cache.record(filePath, stat.mtimeMs, 'task-b');
    await fs.writeFile(filePath, 'v2-from-b\n', 'utf-8');
    await refreshFileStateCacheAfterWrite(cache, filePath, { owner: 'task-b' });
    expect(cache.get(filePath)?.writtenBy).toBe('task-b');

    const res = await tool.execute({ file_path: 'a.ts', content: 'v3-from-a\n' }, ctx('task-a', cache));
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(ErrorCodes.TOOL_PATCH_CONFLICT);
    expect(res.content).toContain('task-b');
    // 文件内容没有被覆盖
    expect(await fs.readFile(filePath, 'utf-8')).toBe('v2-from-b\n');
  });

  it('同一 owner 的连续写入不被误拦（自写不算冲突）', async () => {
    const cache = new FileStateCache();
    const tool = new WriteFileTool();

    await fs.writeFile(filePath, 'v2\n', 'utf-8');
    await refreshFileStateCacheAfterWrite(cache, filePath, { owner: 'task-a' });

    const res = await tool.execute({ file_path: 'a.ts', content: 'v3\n' }, ctx('task-a', cache));
    expect(res.ok).toBe(true);
    expect(await fs.readFile(filePath, 'utf-8')).toBe('v3\n');
  });

  it('无 owner 的旧缓存条目（未写过）不触发跨任务拒绝', async () => {
    const cache = new FileStateCache();
    const tool = new WriteFileTool();
    const stat = await fs.stat(filePath);
    cache.record(filePath, stat.mtimeMs);

    const res = await tool.execute({ file_path: 'a.ts', content: 'v9\n' }, ctx('task-z', cache));
    expect(res.ok).toBe(true);
  });
});
