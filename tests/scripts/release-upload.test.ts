/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-9 · release-upload 纯函数白盒测试（scripts/release-upload.mjs）
 *
 * 只测不联网、不需令牌的纯逻辑（deriveVersion / vsixFileNames / extractChangelogSection），
 * 并验证 import 不触发 main（无 GITCODE_TOKEN / 无 argv 也不报错、不联网）——这正是脚本用
 * import guard 的初衷：可测且被 CI 直接执行时才跑真实上传。
 *
 * 脚本带 shebang → spawn 干净 node 取回导出（对齐既有 scripts 测试模式）。网络上传流程不在单测触发。
 */

import { describe, it, expect } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'release-upload.mjs');

function run(js: string): unknown {
  const code =
    `import(${JSON.stringify(pathToFileURL(SCRIPT).href)}).then(m=>process.stdout.write(JSON.stringify(${js})));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  return JSON.parse(out);
}

describe('release-upload · import 不触发副作用', () => {
  it('无令牌 / 无 argv 时 import 仍只暴露纯函数（main 被 guard 挡住）', () => {
    const r = run('{ deriveVersion: typeof m.deriveVersion, vsixFileNames: typeof m.vsixFileNames, extractChangelogSection: typeof m.extractChangelogSection }') as Record<string, string>;
    expect(r).toEqual({ deriveVersion: 'function', vsixFileNames: 'function', extractChangelogSection: 'function' });
  });
});

describe('release-upload · 版本号与文件名派生', () => {
  it('deriveVersion 去前导 v/V', () => {
    expect(run('m.deriveVersion("v0.9.10")')).toBe('0.9.10');
    expect(run('m.deriveVersion("0.9.10")')).toBe('0.9.10');
    expect(run('m.deriveVersion("V1.2.3")')).toBe('1.2.3');
  });

  it('vsixFileNames 按平台展开；默认 5 档', () => {
    const def = run('m.vsixFileNames("0.9.10")') as string[];
    expect(def).toContain('devseeker-0.9.10-win32-x64.vsix');
    expect(def).toContain('devseeker-0.9.10-linux-arm64.vsix');
    expect(def).toHaveLength(5);
    const custom = run('m.vsixFileNames("1.0.0", ["win32-x64"])') as string[];
    expect(custom).toEqual(['devseeker-1.0.0-win32-x64.vsix']);
  });
});

describe('release-upload · CHANGELOG 取段', () => {
  const md = [
    '# Changelog',
    '',
    '## [0.9.10] - 2026-10-25',
    '### Added',
    '- 新功能甲',
    '',
    '## [0.9.9] - 2026-10-01',
    '### Fixed',
    '- 旧修复',
  ].join('\n');

  it('抽出指定版本段并重写标题', () => {
    const seg = run(`m.extractChangelogSection(${JSON.stringify(md)}, "0.9.10")`) as string;
    expect(seg).toContain('## 0.9.10 发布');
    expect(seg).toContain('新功能甲');
    expect(seg).not.toContain('旧修复'); // 不越界到下一段
  });

  it('找不到版本段则抛错（不静默返回空 body）', () => {
    expect(() => run(`m.extractChangelogSection(${JSON.stringify(md)}, "9.9.9")`)).toThrow();
  });
});
