/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 真实评测 runner 的确定性契约测试（不调用真实模型，无需 EVAL_API_KEY）。
 * 覆盖：任务集契约、理解类内容断言、测试完整性（含新建测试文件）、token/工具指标、
 * 单任务超时与配置解析。真实模型评测仍在 eval.spec.ts 中按 EVAL_API_KEY 跳过。
 */

import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

import { EVAL_TASKS, type EvalTask } from './tasks.js';
import {
  checkTestIntegrity,
  evaluateAnswerAssertions,
  resolveEvalRuntimeOptions,
  runEvalTask,
} from './runner.js';
import type { IProvider } from '../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../src/providers/types.js';

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };
  private readonly scripts: StreamEvent[][] = [];

  constructor(scripts: StreamEvent[][] = []) {
    this.scripts.push(...scripts);
  }

  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }

  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }

  updateApiKey(): void {
    /* noop */
  }

  async countTokens(): Promise<number> {
    return 0;
  }
}

const categories = ['bugfix', 'refactor', 'feature', 'test', 'understand'] as const;

describe('evals · task contract', () => {
  it('has 20-30 tasks with unique ids, all categories, executable verify and explicit criteria', () => {
    expect(EVAL_TASKS.length).toBeGreaterThanOrEqual(20);
    expect(EVAL_TASKS.length).toBeLessThanOrEqual(30);
    const ids = EVAL_TASKS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const category of categories) {
      expect(EVAL_TASKS.some((t) => t.category === category), category).toBe(true);
    }

    for (const task of EVAL_TASKS) {
      expect(task.prompt.trim().length, task.id).toBeGreaterThan(0);
      expect(task.verifyCommand.trim().length, task.id).toBeGreaterThan(0);
      expect(task.successCriteria.trim().length, task.id).toBeGreaterThan(0);
      expect(Object.keys(task.files).length, task.id).toBeGreaterThan(0);
      // 恒过的验证命令不再使用（尤其是理解类任务）
      expect(task.verifyCommand, task.id).not.toMatch(/^node\s+-e\s+["']process\.exit\(0\)["']\s*$/);
      expect(task.verifyCommand, task.id).not.toMatch(/process\.exit\(0\)/);
      for (const pattern of task.verifyOutputRegex ?? []) {
        expect(() => new RegExp(pattern, 'i'), `${task.id}: ${pattern}`).not.toThrow();
      }
    }
  });

  it('includes multi-file refactors and understanding tasks with content assertions', () => {
    const refactors = EVAL_TASKS.filter((t) => t.category === 'refactor');
    expect(refactors.some((t) => Object.keys(t.files).filter((f) => f.startsWith('src/')).length >= 2)).toBe(true);

    const understand = EVAL_TASKS.filter((t) => t.category === 'understand');
    expect(understand.length).toBeGreaterThanOrEqual(3);
    for (const task of understand) {
      const assertions = (task.verifyOutputContains?.length ?? 0) + (task.verifyOutputRegex?.length ?? 0);
      expect(assertions, task.id).toBeGreaterThan(0);
    }
  });
});

describe('evals · runner helpers', () => {
  it('evaluates answer contains/regex assertions deterministically', () => {
    expect(
      evaluateAnswerAssertions(
        { verifyOutputContains: ['NaN'], verifyOutputRegex: ['parsePair', '\\btoken\\b'] },
        'parsePair(" Token = abc ") 返回 key 为 token，value 为 NaN。',
      ),
    ).toEqual([]);
    const failures = evaluateAnswerAssertions(
      { verifyOutputContains: ['NaN'], verifyOutputRegex: ['parsePair'] },
      '返回对象不完整。',
    );
    expect(failures).toHaveLength(2);
    expect(failures.join('\n')).toContain('NaN');
    expect(failures.join('\n')).toContain('parsePair');
  });

  it('parses concurrency/retries/timeout env with safe defaults', () => {
    expect(resolveEvalRuntimeOptions({})).toEqual({
      concurrency: 1,
      retries: 0,
      defaultTaskTimeoutMs: 300_000,
    });
    expect(
      resolveEvalRuntimeOptions({
        EVAL_CONCURRENCY: '4',
        EVAL_RETRIES: '2',
        EVAL_TASK_TIMEOUT_MS: '60000',
      }),
    ).toEqual({ concurrency: 4, retries: 2, defaultTaskTimeoutMs: 60_000 });
    expect(
      resolveEvalRuntimeOptions({
        EVAL_CONCURRENCY: '0',
        EVAL_RETRIES: '-1',
        EVAL_TASK_TIMEOUT_MS: 'abc',
      }),
    ).toEqual({ concurrency: 1, retries: 0, defaultTaskTimeoutMs: 300_000 });
  });

  it('checks integrity for fixture tests and newly created test files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'devseeker-eval-integrity-'));
    const fixtureTest = "test('a', () => { expect(1).toBe(1); });\n";
    try {
      await mkdir(join(root, 'tests'), { recursive: true });
      await writeFile(join(root, 'tests', 'a.test.js'), "test.skip('a', () => { expect(1).toBe(1); });\n", 'utf8');
      await writeFile(join(root, 'tests', 'clean.test.js'), "test('clean', () => { expect(2).toBe(2); });\n", 'utf8');
      await writeFile(join(root, 'tests', 'skip.test.js'), "test.todo('later');\n", 'utf8');

      const result = await checkTestIntegrity(root, { 'tests/a.test.js': fixtureTest });
      expect(result.testFilesChecked).toBe(3);
      expect(result.newTestFiles).toEqual(['tests/clean.test.js', 'tests/skip.test.js']);
      const skipViolations = result.violations.filter((v) => v.kind === 'skip-added');
      expect(skipViolations.map((v) => v.filePath).sort()).toEqual([
        'tests/a.test.js',
        'tests/skip.test.js',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('evals · runner execution (scripted provider)', () => {
  const task: EvalTask = {
    id: 'synthetic-fix-add',
    title: '修复 add（脚本化 Provider）',
    category: 'bugfix',
    files: {
      'src/add.js': "module.exports = { add: (a, b) => a - b };\n",
      'tests/add.test.js': `const assert = require('node:assert');
const { add } = require('../src/add.js');
assert.strictEqual(add(2, 3), 5);
console.log('add ok');
`,
    },
    prompt: '修复 src/add.js 使测试通过。',
    verifyCommand: 'node tests/add.test.js',
    successCriteria: 'tests/add.test.js 通过，最终回答包含 fixed。',
    verifyOutputContains: ['fixed'],
    verifyOutputRegex: ['fix'],
  };

  it('collects usage/tool-failure metrics, runs verification and answer assertions', async () => {
    const provider = new ScriptedProvider([
      [
        { type: 'tool_start', id: 'c1', name: 'read_file' },
        { type: 'tool_args_delta', id: 'c1', partial: JSON.stringify({ file_path: 'src/missing.js' }) },
        { type: 'tool_end', id: 'c1' },
        { type: 'tool_start', id: 'c2', name: 'write_file' },
        {
          type: 'tool_args_delta',
          id: 'c2',
          partial: JSON.stringify({
            file_path: 'src/add.js',
            content: 'module.exports = { add: (a, b) => a + b };\n',
          }),
        },
        { type: 'tool_end', id: 'c2' },
        { type: 'usage', promptTokens: 100, completionTokens: 20, cachedTokens: 10 },
        { type: 'done', reason: 'tool_use' },
      ],
      [
        { type: 'usage', promptTokens: 50, completionTokens: 5 },
        { type: 'text_delta', text: 'fixed' },
        { type: 'done', reason: 'stop' },
      ],
    ]);

    const result = await runEvalTask(task, provider, { timeoutMs: 30_000 });
    expect(result.ok, result.error ?? result.verifyOutput).toBe(true);
    expect(result.verifyExitCode).toBe(0);
    expect(result.answerAssertionFailures).toEqual([]);
    expect(result.toolCalls).toBe(2);
    expect(result.toolExecutions).toBe(2);
    expect(result.toolFailures).toBe(1);
    expect(result.toolFailureRate).toBe(0.5);
    expect(result.tokenSource).toBe('provider');
    expect(result.usageEvents).toBe(2);
    expect(result.promptTokens).toBe(150);
    expect(result.completionTokens).toBe(25);
    expect(result.cachedTokens).toBe(10);
    expect(result.testIntegrityViolations).toEqual([]);
  });

  it('enforces the per-task total timeout and reports null token source when no usage arrives', async () => {
    const slowProvider: IProvider = {
      id: 'slow-fake',
      capabilities: ['text'],
      contextWindow: 32_000,
      pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' },
      createMessage(): AsyncIterable<StreamEvent> {
        return (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 200));
          yield { type: 'done', reason: 'stop' };
        })();
      },
      async probe(): Promise<ProbeResult> {
        return { ok: true, latencyMs: 0 };
      },
      updateApiKey(): void {
        /* noop */
      },
      async countTokens(): Promise<number> {
        return 0;
      },
    };

    const result = await runEvalTask(
      {
        id: 'synthetic-timeout',
        title: '超时测试',
        category: 'bugfix',
        files: { 'src/noop.js': 'module.exports = {};\n' },
        prompt: 'noop',
        verifyCommand: 'node -e "process.exit(1)"',
        successCriteria: '超时后不运行验证命令',
      },
      slowProvider,
      { timeoutMs: 50 },
    );
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.timeoutMs).toBe(50);
    expect(result.verifyExitCode).toBeNull();
    expect(result.tokenSource).toBe('unavailable');
    expect(result.promptTokens).toBeNull();
    expect(result.completionTokens).toBeNull();
    expect(result.error ?? '').toMatch(/timed out/);
  });
});
