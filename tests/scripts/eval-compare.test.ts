/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'eval-compare.mjs');

function run(js: string): unknown {
  const code =
    `import(${JSON.stringify(pathToFileURL(SCRIPT).href)}).then(m=>process.stdout.write(JSON.stringify(${js})));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  return JSON.parse(out);
}

const task = (over: Record<string, unknown>) => ({
  id: 't1',
  title: 'T',
  ok: true,
  turns: 5,
  toolCalls: 5,
  toolExecutions: 5,
  toolFailures: 0,
  promptTokens: 100,
  completionTokens: 50,
  durationMs: 1000,
  ...over,
});

describe('eval-compare', () => {
  it('统计改善/回归与聚合差异', () => {
    const baseline = {
      provider: 'p', model: 'm', generatedAt: 'a',
      tasks: [task({ id: 'improved', ok: false, turns: 5 }), task({ id: 'regressed', ok: true, turns: 4 })],
    };
    const candidate = {
      provider: 'p', model: 'm', generatedAt: 'b',
      tasks: [task({ id: 'improved', ok: true, turns: 3 }), task({ id: 'regressed', ok: false, turns: 6 })],
    };
    const result = run(
      `m.compareEvalRuns(${JSON.stringify(baseline)}, ${JSON.stringify(candidate)})`,
    ) as {
      improved: string[];
      regressed: string[];
      passedDelta: number;
      aggregate: Record<string, { before: number | null; after: number | null; delta: number | null }>;
    };
    expect(result.improved).toEqual(['improved']);
    expect(result.regressed).toEqual(['regressed']);
    expect(result.passedDelta).toBe(0);
    expect(result.aggregate.turns).toMatchObject({ before: 9, after: 9, delta: 0 });
    expect(result.aggregate.totalTokens).toMatchObject({ before: 300, after: 300 });
  });

  it('缺失 token 时不伪造估算值', () => {
    const baseline = { tasks: [task({ id: 'a', promptTokens: null, completionTokens: null })] };
    const candidate = { tasks: [task({ id: 'a', promptTokens: 10, completionTokens: 5 })] };
    const result = run(
      `m.compareEvalRuns(${JSON.stringify(baseline)}, ${JSON.stringify(candidate)})`,
    ) as { aggregate: Record<string, { before: number | null; after: number | null; delta: number | null }> };
    expect(result.aggregate.totalTokens.before).toBeNull();
    expect(result.aggregate.totalTokens.after).toBe(15);
    expect(result.aggregate.totalTokens.delta).toBeNull();
  });

  it('格式化报告包含任务与聚合指标', () => {
    const baseline = { tasks: [task({ id: 'a', ok: false })] };
    const candidate = { tasks: [task({ id: 'a', ok: true })] };
    const md = run(
      `m.formatEvalComparison(m.compareEvalRuns(${JSON.stringify(baseline)}, ${JSON.stringify(candidate)}))`,
    ) as string;
    expect(md).toContain('# 真实模型评测对比');
    expect(md).toContain('| 助手轮次 |');
    expect(md).toContain('| a | FAIL | PASS | 改善 |');
  });
});
