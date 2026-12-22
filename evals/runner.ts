/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-01 · 真实模型评测运行器。
 *
 * 环境变量：
 * - EVAL_API_KEY           必填；真实 Provider API Key
 * - EVAL_PROVIDER          deepseek（默认）| openai
 * - EVAL_MODEL             覆盖模型名
 * - EVAL_BASE_URL          覆盖 OpenAI 兼容端点
 * - EVAL_TASK              只跑指定任务 id（可选）
 * - EVAL_CONCURRENCY       并发任务数（默认 1 = 顺序执行）
 * - EVAL_RETRIES           单任务失败后的重试次数（默认 0）
 * - EVAL_TASK_TIMEOUT_MS   单任务总超时（默认 300000，含 Agent 运行与验证命令）
 *
 * 结果口径：
 * - ok：验证命令退出码 0 + 最终回答内容断言通过 + 测试完整性无违规 + TaskLoop 无异常 + 未超时；
 * - token：累加 Provider 发出的 usage 事件；Provider 未提供 usage 时明确记为 null（不编造估算）；
 * - 工具失败率 = tool_exec_end 中 ok=false 的数量 / tool_exec_end 总数。
 */

import { promises as fs } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

import {
  HeadlessAgentRuntime,
  createHeadlessToolRegistry,
  type HeadlessRunResult,
} from '../src/core/runtime/headless-runtime.js';
import { DeepSeekProvider } from '../src/providers/deepseek.js';
import { OpenAIProvider } from '../src/providers/openai.js';
import type { IProvider } from '../src/providers/base.js';
import { initLogger } from '../src/infra/logger.js';
import { evaluateTestIntegrity, type TestIntegrityViolation } from '../src/core/verification/test-integrity.js';
import { isTestPath } from '../src/core/verification/test-targeting.js';
import { EVAL_TASKS, type EvalTask } from './tasks.js';

const execFileAsync = promisify(execFile);

const DEFAULT_TASK_TIMEOUT_MS = 300_000;
const MAX_VERIFY_TIMEOUT_MS = 120_000;
const TIMEOUT_ABORT_GRACE_MS = 3_000;

export type EvalTokenSource = 'provider' | 'unavailable';

export interface EvalTaskResult {
  id: string;
  title: string;
  category: EvalTask['category'];
  ok: boolean;
  /** null 表示本次因为任务总超时等原因没有运行 verifyCommand */
  verifyExitCode: number | null;
  verifyOutput: string;
  verifyCommand: string;
  successCriteria: string;
  turns: number;
  toolCalls: number;
  /** tool_exec_end 事件数量（实际落定的工具执行数） */
  toolExecutions: number;
  toolFailures: number;
  /** toolFailures / toolExecutions；没有工具执行时为 null */
  toolFailureRate: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  tokenSource: EvalTokenSource;
  usageEvents: number;
  durationMs: number;
  timeoutMs: number;
  timedOut: boolean;
  /** 本任务共尝试了几次（含首次；重试由 EVAL_RETRIES 控制） */
  attempts: number;
  testIntegrityViolations: TestIntegrityViolation[];
  /** fixture 之外由 Agent 新建的测试文件（已至少检查 skip/only 标记） */
  newTestFiles: string[];
  testFilesChecked: number;
  /** verifyOutputContains / verifyOutputRegex 对最终回答的断言失败项 */
  answerAssertionFailures: string[];
  error?: string;
}

export interface EvalRunSummary {
  generatedAt: string;
  provider: string;
  model: string;
  passed: number;
  total: number;
  concurrency: number;
  retries: number;
  defaultTaskTimeoutMs: number;
  /** 通过 EVAL_TASK 限定的任务 id；未限定为 null */
  taskFilter: string | null;
  durationMs: number;
  tasks: EvalTaskResult[];
}

export interface EvalRuntimeOptions {
  concurrency: number;
  retries: number;
  defaultTaskTimeoutMs: number;
}

export interface RunEvalTaskOptions {
  /** 覆盖任务总超时（ms）；缺省用 task.timeoutMs 或 EVAL_TASK_TIMEOUT_MS/默认值 */
  timeoutMs?: number;
}

function readIntEnv(raw: string | undefined, fallback: number, min: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) return fallback;
  return n;
}

/** 解析运行配置；保持默认顺序执行、不重试，避免真实评测默认放大成本。 */
export function resolveEvalRuntimeOptions(env: NodeJS.ProcessEnv = process.env): EvalRuntimeOptions {
  return {
    concurrency: readIntEnv(env.EVAL_CONCURRENCY, 1, 1),
    retries: readIntEnv(env.EVAL_RETRIES, 0, 0),
    defaultTaskTimeoutMs: readIntEnv(env.EVAL_TASK_TIMEOUT_MS, DEFAULT_TASK_TIMEOUT_MS, 1000),
  };
}

function createProvider(): { provider: IProvider; providerName: string; model: string } {
  const apiKey = process.env.EVAL_API_KEY?.trim();
  if (!apiKey) throw new Error('EVAL_API_KEY is required');
  const kind = (process.env.EVAL_PROVIDER ?? 'deepseek').trim().toLowerCase();
  const baseUrl = process.env.EVAL_BASE_URL?.trim() || undefined;
  const model = process.env.EVAL_MODEL?.trim() || undefined;
  if (kind === 'openai') {
    const provider = new OpenAIProvider({
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      ...(model ? { model } : {}),
    });
    return { provider, providerName: 'openai', model: model ?? 'gpt-4o-mini' };
  }
  const provider = new DeepSeekProvider({
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
  });
  return { provider, providerName: 'deepseek', model: model ?? 'deepseek-v4-flash' };
}

async function writeFixture(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf-8');
  }
}

// ─────────── 并发/日志环境 ───────────

let evalLoggerInitialized = false;

/** 全局 logger 只初始化一次，避免并发任务互相覆盖日志目录/句柄。 */
function ensureEvalLogger(): void {
  if (evalLoggerInitialized) return;
  initLogger({ logDir: join(tmpdir(), 'devseeker-eval-logs'), level: 'error', dev: false });
  evalLoggerInitialized = true;
}

let vscodeTestEnvRefs = 0;
let previousVscodeTestEnv: string | undefined;

/** 引用计数式设置 VSCODE_IN_TEST，保证并发任务不会互相清掉对方的标记。 */
function acquireVscodeTestEnv(): void {
  if (vscodeTestEnvRefs === 0) {
    previousVscodeTestEnv = process.env.VSCODE_IN_TEST;
    process.env.VSCODE_IN_TEST = '1';
  }
  vscodeTestEnvRefs += 1;
}

function releaseVscodeTestEnv(): void {
  if (vscodeTestEnvRefs <= 0) return;
  vscodeTestEnvRefs -= 1;
  if (vscodeTestEnvRefs === 0) {
    if (previousVscodeTestEnv === undefined) delete process.env.VSCODE_IN_TEST;
    else process.env.VSCODE_IN_TEST = previousVscodeTestEnv;
  }
}

// ─────────── 验证辅助 ───────────

interface VerifyResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

async function runVerify(cwd: string, command: string, timeoutMs: number): Promise<VerifyResult> {
  const isWin = process.platform === 'win32';
  const boundedTimeoutMs = Math.max(1000, Math.floor(timeoutMs));
  try {
    const { stdout, stderr } = await execFileAsync(
      isWin ? 'cmd' : 'sh',
      isWin ? ['/c', command] : ['-c', command],
      {
        cwd,
        timeout: boundedTimeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    return { exitCode: 0, output: `${stdout}\n${stderr}`.trim().slice(-4000), timedOut: false };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      signal?: string | null;
    };
    const timedOut = err.killed === true || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM';
    return {
      exitCode: timedOut ? null : typeof err.code === 'number' ? err.code : 1,
      output: `${err.stdout ?? ''}\n${err.stderr ?? ''}`.trim().slice(-4000),
      timedOut,
    };
  }
}

/**
 * 对最终 assistant 回答执行确定性内容断言。
 * - verifyOutputContains：大小写敏感子串；
 * - verifyOutputRegex：大小写不敏感正则。
 */
export function evaluateAnswerAssertions(
  task: Pick<EvalTask, 'verifyOutputContains' | 'verifyOutputRegex'>,
  answer: string,
): string[] {
  const failures: string[] = [];
  for (const needle of task.verifyOutputContains ?? []) {
    if (!answer.includes(needle)) failures.push(`answer missing required text: ${needle}`);
  }
  for (const pattern of task.verifyOutputRegex ?? []) {
    try {
      if (!new RegExp(pattern, 'i').test(answer)) failures.push(`answer did not match regex: /${pattern}/i`);
    } catch (e) {
      failures.push(`invalid answer regex: /${pattern}/ (${String(e)})`);
    }
  }
  return failures;
}

/**
 * 递归列出工作区内所有测试文件（相对工作区根的 POSIX 路径）。
 * 跳过 node_modules/.git，避免大仓库夹具或工具产物拖慢完整性检查。
 */
export async function collectTestFiles(workspaceRoot: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        await walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        const rel = relative(workspaceRoot, join(dir, entry.name)).replace(/\\/g, '/');
        if (isTestPath(rel)) out.push(rel);
      }
    }
  }
  await walk(workspaceRoot);
  return out.sort();
}

export interface TestIntegrityCheckResult {
  violations: TestIntegrityViolation[];
  /** fixture 之外新增的测试文件 */
  newTestFiles: string[];
  testFilesChecked: number;
}

/**
 * 测试完整性检查：
 * - fixture 内测试文件：对比基线（删除/skip/only/用例数/断言数）；
 * - fixture 外新增的测试文件：同样纳入检查，至少不允许带 skip/only 这类“放宽”标记
 *   （没有历史基线，因此不做用例数/断言数比较）。
 */
export async function checkTestIntegrity(
  workspaceRoot: string,
  fixtureFiles: Record<string, string>,
): Promise<TestIntegrityCheckResult> {
  const fixtureTestFiles = Object.keys(fixtureFiles).filter(isTestPath);
  const fixtureSet = new Set(fixtureTestFiles);
  const diskTestFiles = await collectTestFiles(workspaceRoot);
  const allPaths = new Set<string>([...fixtureTestFiles, ...diskTestFiles]);
  const violations: TestIntegrityViolation[] = [];
  const newTestFiles: string[] = [];

  for (const rel of [...allPaths].sort()) {
    let current: string | null = null;
    try {
      current = await fs.readFile(join(workspaceRoot, rel), 'utf-8');
    } catch {
      current = null;
    }
    if (fixtureSet.has(rel)) {
      const baseline = fixtureFiles[rel] ?? '';
      violations.push(...evaluateTestIntegrity({ filePath: rel, baseline, current }));
      continue;
    }
    newTestFiles.push(rel);
    if (current !== null) {
      // baseline='' 仅触发 skip/only 检测；新测试文件天然没有历史用例/断言数可比较。
      violations.push(...evaluateTestIntegrity({ filePath: rel, baseline: '', current }));
    }
  }

  return { violations, newTestFiles, testFilesChecked: allPaths.size };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─────────── 单任务运行 ───────────

export async function runEvalTask(
  task: EvalTask,
  provider: IProvider,
  opts: RunEvalTaskOptions = {},
): Promise<EvalTaskResult> {
  const timeoutMs = opts.timeoutMs ?? task.timeoutMs ?? resolveEvalRuntimeOptions().defaultTaskTimeoutMs;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  let workspaceRoot: string | undefined;
  let error: string | undefined;
  let timedOut = false;
  let turns = 0;
  let finalAssistantText = '';
  let toolCalls = 0;
  let toolExecutions = 0;
  let toolFailures = 0;
  let usageEvents = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let sawCachedTokens = false;
  let verify: VerifyResult = { exitCode: null, output: '', timedOut: false };
  let integrity: TestIntegrityCheckResult = { violations: [], newTestFiles: [], testFilesChecked: 0 };
  let answerAssertionFailures: string[] = [];

  acquireVscodeTestEnv();
  try {
    workspaceRoot = await mkdtemp(join(tmpdir(), `devseeker-eval-${task.id}-`));
    ensureEvalLogger();
    await writeFixture(workspaceRoot, task.files);

    const runtime = new HeadlessAgentRuntime({
      provider,
      workspaceRoot,
      toolRegistry: createHeadlessToolRegistry(),
      maxTurns: task.maxTurns ?? 25,
      onEvent: (event) => {
        if (event.type === 'tool_exec_start') {
          toolCalls += 1;
        } else if (event.type === 'tool_exec_end') {
          toolExecutions += 1;
          if (!event.ok) toolFailures += 1;
        } else if (event.type === 'usage') {
          usageEvents += 1;
          promptTokens += event.promptTokens;
          completionTokens += event.completionTokens;
          if (event.cachedTokens !== undefined) {
            cachedTokens += event.cachedTokens;
            sawCachedTokens = true;
          }
        }
      },
    });

    type RunOutcome =
      | { kind: 'result'; res: HeadlessRunResult }
      | { kind: 'error'; message: string }
      | { kind: 'timeout' };

    const runPromise: Promise<RunOutcome> = runtime.run(task.prompt).then(
      (res) => ({ kind: 'result' as const, res }),
      (err: unknown) => ({
        kind: 'error' as const,
        message: err instanceof Error ? err.message : String(err),
      }),
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<RunOutcome>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          runtime.abort();
        } catch {
          /* ignore */
        }
        resolve({ kind: 'timeout' });
      }, Math.max(1, deadline - Date.now()));
    });

    const outcome = await Promise.race([runPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);

    if (outcome.kind === 'timeout') {
      error = `task timed out after ${timeoutMs}ms during agent run`;
      // 给 abort 一点收尾时间，避免清理工作区时 Agent 仍在后台写入
      await Promise.race([runPromise, delay(TIMEOUT_ABORT_GRACE_MS)]);
    } else if (outcome.kind === 'error') {
      error = outcome.message;
    } else {
      finalAssistantText = outcome.res.finalAssistantText;
      if (!outcome.res.ok) {
        error = outcome.res.errorMessage ?? outcome.res.errorCode ?? 'task failed';
      }
    }

    const history = runtime.getHistorySnapshot();
    turns = history.filter((m) => m.role === 'assistant').length;

    integrity = await checkTestIntegrity(workspaceRoot, task.files);
    answerAssertionFailures = evaluateAnswerAssertions(task, finalAssistantText);

    if (!timedOut) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        error = error ?? `task exceeded total timeout of ${timeoutMs}ms before verification`;
      } else {
        verify = await runVerify(
          workspaceRoot,
          task.verifyCommand,
          Math.min(remaining, MAX_VERIFY_TIMEOUT_MS),
        );
        if (verify.timedOut) {
          timedOut = true;
          error = error ?? `verify command timed out after ${Math.min(remaining, MAX_VERIFY_TIMEOUT_MS)}ms`;
        }
      }
    }
  } catch (e) {
    error = error ?? (e instanceof Error ? e.message : String(e));
  } finally {
    releaseVscodeTestEnv();
    if (workspaceRoot) {
      await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const toolFailureRate = toolExecutions > 0 ? toolFailures / toolExecutions : null;
  const tokenSource: EvalTokenSource = usageEvents > 0 ? 'provider' : 'unavailable';
  const ok =
    !timedOut &&
    error === undefined &&
    verify.exitCode === 0 &&
    integrity.violations.length === 0 &&
    answerAssertionFailures.length === 0;

  return {
    id: task.id,
    title: task.title,
    category: task.category,
    ok,
    verifyExitCode: verify.exitCode,
    verifyOutput: verify.output,
    verifyCommand: task.verifyCommand,
    successCriteria: task.successCriteria,
    turns,
    toolCalls,
    toolExecutions,
    toolFailures,
    toolFailureRate,
    promptTokens: usageEvents > 0 ? promptTokens : null,
    completionTokens: usageEvents > 0 ? completionTokens : null,
    cachedTokens: usageEvents > 0 && sawCachedTokens ? cachedTokens : null,
    tokenSource,
    usageEvents,
    durationMs: Date.now() - startedAt,
    timeoutMs,
    timedOut,
    attempts: 1,
    testIntegrityViolations: integrity.violations,
    newTestFiles: integrity.newTestFiles,
    testFilesChecked: integrity.testFilesChecked,
    answerAssertionFailures,
    ...(error !== undefined ? { error } : {}),
  };
}

// ─────────── 套件运行 ───────────

async function runTaskWithRetries(
  task: EvalTask,
  provider: IProvider,
  retries: number,
  timeoutMs: number,
): Promise<EvalTaskResult> {
  let attempts = 0;
  let result: EvalTaskResult | undefined;
  while (attempts <= retries) {
    attempts += 1;
    result = await runEvalTask(task, provider, { timeoutMs });
    if (result.ok) break;
  }
  return { ...(result as EvalTaskResult), attempts };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runEvalSuite(): Promise<EvalRunSummary> {
  const { provider, providerName, model } = createProvider();
  const only = process.env.EVAL_TASK?.trim();
  const tasks = only ? EVAL_TASKS.filter((t) => t.id === only) : EVAL_TASKS;
  if (tasks.length === 0) throw new Error(`No eval task matched EVAL_TASK=${only}`);
  const runtimeOptions = resolveEvalRuntimeOptions();
  const suiteStartedAt = Date.now();

  const results = await runWithConcurrency(tasks, runtimeOptions.concurrency, (task) =>
    runTaskWithRetries(
      task,
      provider,
      runtimeOptions.retries,
      task.timeoutMs ?? runtimeOptions.defaultTaskTimeoutMs,
    ),
  );

  const summary: EvalRunSummary = {
    generatedAt: new Date().toISOString(),
    provider: providerName,
    model,
    passed: results.filter((r) => r.ok).length,
    total: results.length,
    concurrency: runtimeOptions.concurrency,
    retries: runtimeOptions.retries,
    defaultTaskTimeoutMs: runtimeOptions.defaultTaskTimeoutMs,
    taskFilter: only ?? null,
    durationMs: Date.now() - suiteStartedAt,
    tasks: results,
  };
  const outDir = join(process.cwd(), 'evals', 'out');
  await mkdir(outDir, { recursive: true });
  const file = join(outDir, `${summary.generatedAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 6)}.json`);
  await writeFile(file, JSON.stringify(summary, null, 2), 'utf-8');
  await writeFile(join(outDir, 'latest.json'), JSON.stringify(summary, null, 2), 'utf-8');
  return summary;
}
