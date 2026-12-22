/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { runEvalSuite } from './runner.js';

const hasKey = Boolean(process.env.EVAL_API_KEY?.trim());

// 24 条任务默认顺序执行；suite 级超时可通过 EVAL_SUITE_TIMEOUT_MS 覆盖。
const suiteTimeoutMs = Number(process.env.EVAL_SUITE_TIMEOUT_MS ?? 7_200_000) || 7_200_000;

describe('evals · real model suite', () => {
  it.skipIf(!hasKey)('runs real-model coding tasks and writes evals/out/latest.json', async () => {
    const summary = await runEvalSuite();
    console.log(
      `[eval] ${summary.provider}/${summary.model}: ${summary.passed}/${summary.total} passed ` +
        `(concurrency=${summary.concurrency}, retries=${summary.retries}, timeout=${summary.defaultTaskTimeoutMs}ms/task, ` +
        `suite=${Math.round(summary.durationMs / 1000)}s)`,
    );
    for (const t of summary.tasks) {
      const tokens =
        t.tokenSource === 'provider'
          ? `${t.promptTokens}/${t.completionTokens}`
          : 'n/a';
      const failureRate = t.toolFailureRate === null ? 'n/a' : `${Math.round(t.toolFailureRate * 100)}%`;
      console.log(
        `- ${t.ok ? 'PASS' : 'FAIL'} ${t.id} [${t.category}] turns=${t.turns} ` +
          `tools=${t.toolCalls} toolFail=${failureRate} tokens=${tokens} ` +
          `attempts=${t.attempts} ms=${t.durationMs}` +
          (t.timedOut ? ' TIMEOUT' : '') +
          (t.answerAssertionFailures.length > 0 ? ` assertions=${t.answerAssertionFailures.length}` : '') +
          (t.error ? ` err=${t.error.slice(0, 120)}` : ''),
      );
    }
    expect(summary.total).toBeGreaterThan(0);
    expect(summary.tasks.length).toBe(summary.total);
  }, suiteTimeoutMs);
});
