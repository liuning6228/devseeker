/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  snapshotTestConfig,
  evaluateTestConfigIntegrity,
} from '../../src/core/verification/test-config-baseline.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'test-config-baseline-'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { test: 'vitest run', build: 'tsc' } }),
  );
  await writeFile(join(root, 'vitest.config.ts'), 'export default { test: { include: ["tests/**"] } };\n');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe('test-config-baseline', () => {
  it('修改/删除 test script 或测试配置文件会被报告', async () => {
    const before = await snapshotTestConfig(root);
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { test: 'true', build: 'tsc' } }),
    );
    await writeFile(join(root, 'vitest.config.ts'), 'export default { test: { exclude: ["tests/**"] } };\n');
    const after = await snapshotTestConfig(root);
    const violations = evaluateTestConfigIntegrity(before, after);
    expect(violations.map((v) => v.kind)).toEqual(['test-config-changed', 'test-config-changed']);
    expect(violations.some((v) => v.message.includes('scripts.test'))).toBe(true);
    expect(violations.some((v) => v.message.includes('vitest.config.ts'))).toBe(true);
  });

  it('新增非测试配置文件或新增 script 不误报', async () => {
    const before = await snapshotTestConfig(root);
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run', build: 'tsc', 'test:new': 'vitest run x' } }),
    );
    await writeFile(join(root, 'vite.config.ts'), 'export default {};\n');
    const after = await snapshotTestConfig(root);
    expect(evaluateTestConfigIntegrity(before, after)).toEqual([]);
  });

  it('新增 vitest 配置会被报告', async () => {
    await rm(join(root, 'vitest.config.ts'));
    const before = await snapshotTestConfig(root);
    await writeFile(join(root, 'vitest.config.ts'), 'export default {};\n');
    const after = await snapshotTestConfig(root);
    expect(evaluateTestConfigIntegrity(before, after).some((v) => v.message.includes('新增测试配置文件'))).toBe(true);
  });
});
