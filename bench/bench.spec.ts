/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-A · 基准跑批入口（vitest 承载，不占常规单测池）
 *
 * 运行：`npm run bench`（= vitest run -c vitest.bench.config.ts + node bench/report.mjs）
 * 产出：`bench/out/metrics.json` → `bench/report.mjs` 渲染 `docs/BENCH.md`
 *
 * 用 BENCH_LABEL 给一次跑批打标（如 `baseline-0.9.9` / `after-m7-0`），
 * 报告会把同 label 的历史结果并排成差值表。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { aggregate, runBenchTask, type BenchRunResult } from './harness.js';
import { BENCH_TASKS } from './tasks.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, 'out');
const OUT_FILE = join(OUT_DIR, 'metrics.json');

export interface BenchRunFile {
  generatedAt: string;
  label: string;
  /** 指标口径说明（报告中必须展示，防止被读成"模型对比"） */
  note: string;
  tasks: BenchRunResult['metrics'][];
  summary: ReturnType<typeof aggregate>;
}

describe('M7-A harness bench', () => {
  it('runs the full task set and writes metrics.json', async () => {
    const results: BenchRunResult[] = [];
    for (const spec of BENCH_TASKS) {
      results.push(await runBenchTask(spec));
    }

    const payload: BenchRunFile = {
      generatedAt: new Date().toISOString(),
      label: process.env.BENCH_LABEL ?? 'unlabeled',
      note: 'Harness 侧指标：脚本化 Provider 驱动 TaskLoop，不调用真实模型，不代表模型质量。',
      tasks: results.map((r) => r.metrics),
      summary: aggregate(results),
    };

    await mkdir(OUT_DIR, { recursive: true });

    // 保留历史 label，报告需要 baseline 与 after 并排
    const historyFile = join(OUT_DIR, 'history.json');
    let history: BenchRunFile[] = [];
    try {
      history = JSON.parse(await readFile(historyFile, 'utf-8')) as BenchRunFile[];
    } catch {
      history = [];
    }
    history.push(payload);
    await writeFile(historyFile, JSON.stringify(history, null, 2), 'utf-8');
    await writeFile(OUT_FILE, JSON.stringify(payload, null, 2), 'utf-8');

    // 跑批本身的健全性断言：任务集非空且每条都真的跑完（turns>0）
    expect(payload.tasks.length).toBeGreaterThan(0);
    for (const t of payload.tasks) {
      expect(t.turns, `${t.id} 应至少产生一轮 LLM 调用`).toBeGreaterThan(0);
    }
  }, 120_000);
});
