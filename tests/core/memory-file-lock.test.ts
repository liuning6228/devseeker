/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { withFileLock } from '../../src/core/memory/file-lock.js';
import { makeTempDir } from '../helpers/tmp.js';

describe('withFileLock', () => {
  it('互斥执行并清理锁文件', async () => {
    const dir = await makeTempDir('mem-lock-');
    const file = path.join(dir, 'memories.jsonl');
    const events: string[] = [];
    await Promise.all([
      withFileLock(file, async () => {
        events.push('start-1');
        await new Promise((r) => setTimeout(r, 40));
        events.push('end-1');
      }),
      withFileLock(file, async () => {
        events.push('start-2');
        await new Promise((r) => setTimeout(r, 10));
        events.push('end-2');
      }),
    ]);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    await expect(fs.access(`${file}.lock`)).rejects.toThrow();
  });

  it('清理 stale 锁后继续执行', async () => {
    const dir = await makeTempDir('mem-lock-stale-');
    const file = path.join(dir, 'memories.jsonl');
    const lockPath = `${file}.lock`;
    await fs.writeFile(lockPath, 'dead-process', 'utf-8');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, old, old);

    const value = await withFileLock(file, async () => 42, { staleMs: 5_000 });
    expect(value).toBe(42);
    await expect(fs.access(lockPath)).rejects.toThrow();
  });
});
