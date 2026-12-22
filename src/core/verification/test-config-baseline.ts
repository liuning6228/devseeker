/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-04 · 测试配置/脚本基线。
 *
 * 测试完整性门禁此前只比较测试文件内容；模型可以通过修改 package.json 的
 * test script、或修改 vitest/jest/pytest 配置排除测试来绕过验证。这里在任务
 * 开始时快照相关脚本与配置，验证门前再对比。
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { TestIntegrityViolation } from './test-integrity.js';

export interface TestConfigSnapshot {
  /** package.json 中与测试相关的 script 名 → 命令 */
  scripts: Map<string, string>;
  /** 测试配置文件相对路径 → 内容（含任务开始时存在与否的显式记录） */
  files: Map<string, string | null>;
}

/** 需要纳入基线的常见测试配置文件（工作区根） */
export const TEST_CONFIG_FILES = [
  'vitest.config.ts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
  'jest.config.ts',
  'jest.config.js',
  'jest.config.mjs',
  'jest.config.cjs',
  'jest.config.json',
  'pytest.ini',
  '.mocharc.json',
  '.mocharc.js',
] as const;

function isTestScriptKey(key: string): boolean {
  return /(^|:)(test|tests|spec|vitest|jest|e2e|coverage)(:|$)/i.test(key);
}

function isTestCommand(command: string): boolean {
  return /\b(vitest|jest|mocha|pytest|ava|tap|playwright|cucumber)\b/i.test(command);
}

export async function snapshotTestConfig(workspaceRoot: string): Promise<TestConfigSnapshot> {
  const scripts = new Map<string, string>();
  const files = new Map<string, string | null>();
  try {
    const raw = await fs.readFile(join(workspaceRoot, 'package.json'), 'utf-8');
    const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    for (const [key, value] of Object.entries(pkg.scripts ?? {})) {
      if (typeof value !== 'string') continue;
      if (isTestScriptKey(key) || isTestCommand(value)) scripts.set(key, value);
    }
  } catch {
    /* package.json 缺失/不是合法 JSON：不产生脚本基线 */
  }
  for (const rel of TEST_CONFIG_FILES) {
    try {
      files.set(rel, await fs.readFile(join(workspaceRoot, rel), 'utf-8'));
    } catch {
      files.set(rel, null);
    }
  }
  return { scripts, files };
}

export function evaluateTestConfigIntegrity(
  before: TestConfigSnapshot,
  after: TestConfigSnapshot,
): TestIntegrityViolation[] {
  const out: TestIntegrityViolation[] = [];
  for (const [key, value] of before.scripts) {
    const now = after.scripts.get(key);
    if (now === value) continue;
    out.push({
      filePath: 'package.json',
      kind: 'test-config-changed',
      message:
        now === undefined
          ? `测试脚本被删除：scripts.${key}`
          : `测试脚本被修改：scripts.${key}`,
    });
  }
  for (const [rel, value] of before.files) {
    const now = after.files.get(rel) ?? null;
    if (now === value) continue;
    if (value === null) {
      // 新增配置文件：只对明确的测试器配置告警，避免把新增 vite/pyproject/go.mod
      // 这类正常工程文件误报为“测试削弱”。
      if (!/^(?:vitest|jest)\.config\.|^pytest\.ini$|^\.mocharc\./.test(rel)) continue;
    }
    out.push({
      filePath: rel,
      kind: 'test-config-changed',
      message:
        value === null
          ? `新增测试配置文件：${rel}`
          : now === null
            ? `测试配置文件被删除：${rel}`
            : `测试配置文件被修改：${rel}`,
    });
  }
  return out;
}
