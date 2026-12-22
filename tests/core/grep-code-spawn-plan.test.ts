/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * grep_code legacy 引擎的 spawn 计划（纯函数，平台参数注入）
 *
 * 为什么单独一个文件：`grep-code.integration.test.ts` 整体 `skipIf(isWin)`，
 * 于是 findstr 分支在任何平台上都没有断言。这里把平台做成入参，
 * Linux CI 也能锁住 Windows 分支的两个不变量：
 * 1. `shell` 恒为 false —— query 来自模型，`shell: true` 会让 cmd.exe 解释
 *    `& | > < ^ %`，构成命令注入（`a&calc` 会真的执行 calc）；
 * 2. query 整体落在 `/c:` 的单个 argv 里，不被改写/拆分/转义。
 */

import { describe, it, expect } from 'vitest';
import { buildLegacySpawnPlan } from '../../src/core/tools/grep_code.js';

/** 会让 cmd.exe 产生额外命令的元字符（以及 %VAR% 展开） */
const SHELL_METAS = ['a&calc', 'a|b', 'a>b', 'a<b', 'a^b', '%PATH%', 'a && shutdown /s', 'a & b'];

describe('buildLegacySpawnPlan · Windows(findstr)', () => {
  it('shell 恒为 false —— 元字符不会进入 cmd.exe', () => {
    for (const q of [...SHELL_METAS, 'say "hi"', 'plain']) {
      expect(buildLegacySpawnPlan(true, q, 50, 3).shell, `query=${q}`).toBe(false);
    }
  });

  it('query 整体作为单个 argv（含空格与元字符都不拆分）', () => {
    const plan = buildLegacySpawnPlan(true, 'a&calc & b', 50, 0);
    expect(plan.cmd).toBe('findstr');
    expect(plan.args).toEqual(['/s', '/n', '/c:a&calc & b', '*']);
    // 反向断言：元字符不能被拆成独立参数（被拆开就等于交给 shell 解释了）
    expect(plan.args).not.toContain('&');
    expect(plan.args).not.toContain('calc');
  });

  it('不做 shell 转义 —— 双引号原样传给 findstr', () => {
    // 旧实现 query.replace(/"/g,'\\"') 是给 shell 用的；数组模式下会把 \" 变成字面量
    expect(buildLegacySpawnPlan(true, 'say "hi"', 50, 0).args).toContain('/c:say "hi"');
  });

  it('context_lines 不泄漏成 -A/-B（findstr 不支持上下文）', () => {
    const args = buildLegacySpawnPlan(true, 'x', 50, 3).args;
    expect(args).not.toContain('-A');
    expect(args).not.toContain('-B');
  });
});

describe('buildLegacySpawnPlan · POSIX(grep)', () => {
  it('shell 恒为 false', () => {
    for (const q of SHELL_METAS) {
      expect(buildLegacySpawnPlan(false, q, 50, 0).shell, `query=${q}`).toBe(false);
    }
  });

  it('query 紧跟 -e —— 以 - 开头的 query 不会被当作选项', () => {
    const args = buildLegacySpawnPlan(false, '-DDEBUG', 50, 0).args;
    const i = args.indexOf('-e');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('-DDEBUG');
  });

  it('固定参数顺序完整：-rn -F ... -m N，排除/包含规则齐全，以 . 收尾', () => {
    const args = buildLegacySpawnPlan(false, 'x', 120, 0).args;
    expect(args.slice(0, 3)).toEqual(['-rn', '-F', '-e']);
    expect(args[args.indexOf('-m') + 1]).toBe('120');
    for (const d of ['node_modules', '.git', 'dist', 'out', '.devseeker']) {
      expect(args).toContain(`--exclude-dir=${d}`);
    }
    expect(args).toContain('--include=*.ts');
    expect(args).toContain('--include=*.md');
    expect(args[args.length - 1]).toBe('.');
  });

  it('context_lines>0 时才追加 -A/-B，且数值正确', () => {
    expect(buildLegacySpawnPlan(false, 'x', 50, 0).args).not.toContain('-A');
    const args = buildLegacySpawnPlan(false, 'x', 50, 2).args;
    expect(args[args.indexOf('-A') + 1]).toBe('2');
    expect(args[args.indexOf('-B') + 1]).toBe('2');
  });
});

describe('buildLegacySpawnPlan · 单文件路径（Phase 2）', () => {
  it('POSIX：单文件去掉递归/include/排除规则，以 -- 隔离目标文件', () => {
    const plan = buildLegacySpawnPlan(false, '-DDEBUG', 50, 0, 'logs/a.txt', true);
    expect(plan.shell).toBe(false);
    expect(plan.args.slice(0, 3)).toEqual(['-n', '-F', '-e']);
    expect(plan.args).not.toContain('-r');
    expect(plan.args).not.toContain('--include=*.ts');
    expect(plan.args.slice(-2)).toEqual(['--', 'logs/a.txt']);
  });

  it('Windows：单文件去掉 /s 且只传目标路径', () => {
    const plan = buildLegacySpawnPlan(true, 'needle', 50, 0, 'logs\\a.txt', true);
    expect(plan.cmd).toBe('findstr');
    expect(plan.args).toEqual(['/n', '/c:needle', 'logs\\a.txt']);
  });
});
