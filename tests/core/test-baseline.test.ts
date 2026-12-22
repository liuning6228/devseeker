/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotTestFiles } from '../../src/core/verification/test-baseline.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'test-baseline-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe('snapshotTestFiles', () => {
  it('只采集测试文件，忽略 node_modules 等噪声目录', async () => {
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'tests'), { recursive: true });
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(root, 'src/a.ts'), 'export const a = 1;\n');
    await writeFile(join(root, 'tests/a.test.ts'), 'it("a", () => expect(1).toBe(1));\n');
    await writeFile(join(root, 'node_modules/pkg/b.test.ts'), 'it("b", () => {});\n');
    const snap = await snapshotTestFiles(root);
    expect([...snap.files.keys()]).toEqual(['tests/a.test.ts']);
    expect(snap.stats.get('tests/a.test.ts')?.size).toBeGreaterThan(0);
    expect(snap.complete).toBe(true);
  });
});
