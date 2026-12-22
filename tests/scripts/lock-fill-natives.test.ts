/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-9 · lock-fill-natives 纯函数白盒测试（scripts/lock-fill-natives.mjs）
 *
 * 只测不联网的纯逻辑（nmPrefix / buildEntry / PLATFORM_RE / planQueue）。
 * 脚本带 shebang，vitest 不能直接 import → spawn 干净 node 取回导出（对齐既有 scripts 测试模式）。
 * 网络补齐（manifest 抓取）不在单测内触发。
 */

import { describe, it, expect } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'lock-fill-natives.mjs');

/** spawn node import 被 guard 的 mjs，跑一段 JS 并回传 JSON 结果。 */
function run(js: string): unknown {
  const code =
    `import(${JSON.stringify(pathToFileURL(SCRIPT).href)}).then(m=>process.stdout.write(JSON.stringify(${js})));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  return JSON.parse(out);
}

describe('lock-fill-natives · 纯函数', () => {
  it('nmPrefix：顶层与嵌套 node_modules 前缀', () => {
    expect(run('m.nmPrefix("node_modules/foo")')).toBe('node_modules/');
    expect(run('m.nmPrefix("node_modules/a/node_modules/b")')).toBe('node_modules/a/node_modules/');
  });

  it('PLATFORM_RE：命中平台原生包名、不误报普通包', () => {
    expect(run('m.PLATFORM_RE.test("lightningcss-win32-x64-msvc")')).toBe(true);
    expect(run('m.PLATFORM_RE.test("@img/sharp-darwin-arm64")')).toBe(true);
    expect(run('m.PLATFORM_RE.test("left-pad")')).toBe(false);
  });

  it('buildEntry：只带非空字段、optional 恒真、dev 标记', () => {
    const e = run('m.buildEntry({ version: "1.2.3", os: ["win32"], cpu: ["x64"], license: "MIT" }, false)') as Record<string, unknown>;
    expect(e).toEqual({ version: '1.2.3', cpu: ['x64'], license: 'MIT', optional: true, os: ['win32'] });
    const d = run('m.buildEntry({ version: "0.0.1" }, true)') as Record<string, unknown>;
    expect(d).toEqual({ version: '0.0.1', dev: true, optional: true });
  });

  it('planQueue：只对缺失的平台原生包入队（非平台忽略、已存在跳过）', () => {
    const pkgs = {
      'node_modules/host': {
        optionalDependencies: {
          'foo-win32-x64': '1.0.0', // 缺失 + 平台 → 入队
          bar: '2.0.0', // 非平台 → 忽略
          'baz-linux-x64': '^3.0.0', // 缺失 + 平台（range 检查发生在 main，planQueue 只按平台+缺失筛）→ 入队
          'present-darwin-arm64': '5.0.0', // 已在 lock（hoist 到 node_modules/）→ 跳过
        },
      },
      'node_modules/present-darwin-arm64': { version: '5.0.0' },
    };
    const q = run(`m.planQueue(${JSON.stringify(pkgs)}).map(j => j.depName + '@' + j.range)`) as string[];
    expect(q).toContain('foo-win32-x64@1.0.0');
    expect(q).toContain('baz-linux-x64@^3.0.0');
    expect(q).not.toContain('bar@2.0.0');
    expect(q).not.toContain('present-darwin-arm64@5.0.0');
  });
});
