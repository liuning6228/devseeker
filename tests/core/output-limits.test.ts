/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-U4 白盒 · 工具结果语义压缩。
 *
 * 缺陷复现（修复前必失败）：
 * 旧实现是纯位置截断（头 80% + 尾 15%）。构建/测试日志的失败块几乎总在中段，
 * 被整段丢掉后，模型只看到“跑了两千行、没有报错”，于是重跑同一条命令。
 *
 * 守的行为：
 * - 未超限时原样返回（零额外开销）；
 * - bash/终端：失败信号行被提前成块，且明确告知是“摘录”；
 * - grep/语义检索：附按文件聚类的命中分布（知道该去读哪个文件）；
 * - 其余工具：维持原 cap 策略。
 */

import { describe, it, expect } from 'vitest';
import {
  capToolOutput,
  clusterMatchLines,
  extractFailureLines,
  summarizeToolOutput,
  TOOL_OUTPUT_LIMITS,
} from '../../src/core/tools/output-limits.js';

const BASH_LIMIT = TOOL_OUTPUT_LIMITS.bash!;

describe('extractFailureLines', () => {
  it('抽取构建/测试失败行（中英文、assertion、ERR_ 代码）', () => {
    const log = [
      'starting build...',
      'ok 1 - compiles',
      'ERROR in src/core/a.ts(12,5): TS2322',
      'Tests: 3 failed, 10 passed',
      'AssertionError: expected 1 to be 2',
      'npm ERR! code ELIFECYCLE',
      '构建失败：缺少依赖',
      'done',
    ].join('\n');
    const lines = extractFailureLines(log);
    expect(lines.some((l) => l.includes('ERROR in src/core/a.ts'))).toBe(true);
    expect(lines.some((l) => l.includes('3 failed'))).toBe(true);
    expect(lines.some((l) => l.includes('AssertionError'))).toBe(true);
    expect(lines.some((l) => l.includes('npm ERR!'))).toBe(true);
    expect(lines.some((l) => l.includes('构建失败'))).toBe(true);
    expect(lines.some((l) => l.includes('starting build'))).toBe(false);
  });

  it('去重、保序、限量', () => {
    const log = Array.from({ length: 60 }, () => 'error: boom').join('\n');
    const lines = extractFailureLines(log);
    expect(lines).toHaveLength(1);

    const many = Array.from({ length: 60 }, (_, i) => `error: ${i}`).join('\n');
    expect(extractFailureLines(many, 10)).toHaveLength(10);
  });

  it('无失败行时返回空数组', () => {
    expect(extractFailureLines('all good\n0 failed')).toEqual([]);
  });
});

describe('clusterMatchLines', () => {
  it('按文件聚类并统计行数', () => {
    const out = [
      'src/a.ts:1: login()',
      'src/a.ts:9: logout()',
      'src/b.ts:3: login()',
      'not a match line',
    ].join('\n');
    const { total, clusters } = clusterMatchLines(out);
    expect(total).toBe(3);
    expect(clusters.find((c) => c.file === 'src/a.ts')?.count).toBe(2);
    expect(clusters.find((c) => c.file === 'src/b.ts')?.count).toBe(1);
  });

  it('无命中行时聚类为空', () => {
    expect(clusterMatchLines('plain text\nno matches').clusters).toEqual([]);
  });
});

describe('summarizeToolOutput', () => {
  it('未超限时原样返回同一个字符串引用', () => {
    const small = 'hello';
    expect(summarizeToolOutput('bash', small)).toBe(small);
    expect(summarizeToolOutput('grep_code', small)).toBe(small);
  });

  it('bash：中段的失败行被提前成块（修复前会被头尾截断丢掉）', () => {
    // 失败行藏在 10KB 之后的中段
    const content = 'x'.repeat(10_000) + '\nERROR: cannot find module "foo"\n' + 'z'.repeat(10_000);
    expect(content.length).toBeGreaterThan(BASH_LIMIT);

    const out = summarizeToolOutput('bash', content);
    expect(out).toContain('关键失败行');
    expect(out).toContain('cannot find module');
    // 头部与尾部仍在
    expect(out.startsWith('xxx')).toBe(true);
    expect(out.endsWith('zzz')).toBe(true);
  });

  it('bash：没有失败信号时退回普通截断，并给出续读指引', () => {
    const content = 'y'.repeat(BASH_LIMIT + 5000);
    const out = summarizeToolOutput('bash', content);
    expect(out).toContain('输出过大');
    expect(out).toContain('重定向到临时文件');
    expect(out).not.toContain('关键失败行');
  });

  it('get_terminal_output 与 bash 同等对待', () => {
    const content = 'x'.repeat(9000) + '\nfailed: 2 tests\n' + 'z'.repeat(9000);
    const out = summarizeToolOutput('get_terminal_output', content);
    expect(out).toContain('关键失败行');
  });

  it('grep_code：附命中聚类，便于直接去读文件', () => {
    const lines: string[] = [];
    for (let i = 0; i < 400; i++) lines.push(`src/module-${i % 7}.ts:${i + 1}: login related code ${i}`);
    const content = lines.join('\n');
    expect(content.length).toBeGreaterThan(TOOL_OUTPUT_LIMITS.grep_code!);

    const out = summarizeToolOutput('grep_code', content);
    expect(out).toContain('命中聚类');
    expect(out).toContain('src/module-0.ts');
  });

  it('read_file 维持原 cap 策略（分段续读提示）', () => {
    const content = 'line\n'.repeat(30_000);
    const out = summarizeToolOutput('read_file', content);
    expect(out).toBe(capToolOutput('read_file', content));
    expect(out).toContain('start_line');
  });
});
