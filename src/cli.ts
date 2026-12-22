/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11 · DevSeeker Headless CLI。
 *
 * 用法：
 *   DEVCSEEKER_API_KEY=sk-xxx node out/cli.js -p "修复 src/a.ts 的 bug" -w .
 *
 * 环境变量：
 *   DEVCSEEKER_API_KEY（或 EVAL_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY）
 *   DEVCSEEKER_PROVIDER=deepseek|openai（默认 deepseek）
 *   DEVCSEEKER_MODEL / DEVCSEEKER_BASE_URL
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HeadlessAgentRuntime } from './core/runtime/headless-runtime.js';
import { DeepSeekProvider } from './providers/deepseek.js';
import { OpenAIProvider } from './providers/openai.js';
import type { IProvider } from './providers/base.js';
import { initLogger } from './infra/logger.js';

interface CliOptions {
  prompt: string;
  workspace: string;
  provider: string;
  model?: string;
  baseUrl?: string;
  maxTurns: number;
  json: boolean;
}

function usage(): string {
  return [
    'DevSeeker Headless CLI',
    '',
    'Usage: node out/cli.js -p "<prompt>" [-w <workspace>] [options]',
    '',
    'Options:',
    '  -p, --prompt <text>       任务描述（必填，或作为位置参数）',
    '  -w, --workspace <dir>     工作区根（默认当前目录）',
    '  --provider <name>         deepseek（默认）| openai',
    '  --model <id>              覆盖模型名',
    '  --base-url <url>          覆盖 OpenAI 兼容端点',
    '  --max-turns <n>           最大轮次（默认 50）',
    '  --json                    以 JSON 输出最终结果',
    '  -h, --help                显示帮助',
  ].join('\n');
}

function parseArgs(argv: readonly string[]): CliOptions | null {
  const opts: Partial<CliOptions> = { workspace: process.cwd(), provider: process.env.DEVCSEEKER_PROVIDER ?? 'deepseek', maxTurns: 50, json: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') return null;
    if (a === '-p' || a === '--prompt') { opts.prompt = argv[++i] ?? ''; continue; }
    if (a === '-w' || a === '--workspace') { opts.workspace = argv[++i] ?? process.cwd(); continue; }
    if (a === '--provider') { opts.provider = argv[++i] ?? 'deepseek'; continue; }
    if (a === '--model') { opts.model = argv[++i]; continue; }
    if (a === '--base-url') { opts.baseUrl = argv[++i]; continue; }
    if (a === '--max-turns') { opts.maxTurns = Math.max(1, Number(argv[++i]) || 50); continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a.startsWith('-')) throw new Error(`未知参数：${a}`);
    positional.push(a);
  }
  if (!opts.prompt && positional.length > 0) opts.prompt = positional.join(' ');
  if (!opts.prompt || !opts.prompt.trim()) throw new Error('缺少 --prompt');
  return opts as CliOptions;
}

function createProvider(opts: CliOptions): IProvider {
  const apiKey = (process.env.DEVCSEEKER_API_KEY
    ?? process.env.EVAL_API_KEY
    ?? process.env.DEEPSEEK_API_KEY
    ?? process.env.OPENAI_API_KEY
    ?? '').trim();
  if (!apiKey) {
    throw new Error('缺少 API Key：请设置 DEVCSEEKER_API_KEY / EVAL_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY');
  }
  const baseUrl = (opts.baseUrl ?? process.env.DEVCSEEKER_BASE_URL ?? '').trim() || undefined;
  const model = (opts.model ?? process.env.DEVCSEEKER_MODEL ?? '').trim() || undefined;
  if (opts.provider.toLowerCase() === 'openai') {
    return new OpenAIProvider({ apiKey, ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}) });
  }
  return new DeepSeekProvider({ apiKey, ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}) });
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let opts: CliOptions | null;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`[error] ${(e as Error).message}\n\n${usage()}`);
    return 2;
  }
  if (!opts) {
    console.log(usage());
    return 0;
  }
  const workspaceRoot = resolve(opts.workspace);
  try {
    const st = await fs.stat(workspaceRoot);
    if (!st.isDirectory()) throw new Error('不是目录');
  } catch {
    console.error(`[error] 工作区不存在或不可访问：${workspaceRoot}`);
    return 2;
  }

  let provider: IProvider;
  try {
    provider = createProvider(opts);
  } catch (e) {
    console.error(`[error] ${(e as Error).message}`);
    return 2;
  }

  process.env.VSCODE_IN_TEST = '1';
  initLogger({ logDir: join(tmpdir(), 'devseeker-cli-logs'), level: 'error', dev: false });

  const runtime = new HeadlessAgentRuntime({
    provider,
    workspaceRoot,
    maxTurns: opts.maxTurns,
    onEvent: (event) => {
      if (event.type === 'text_delta') {
        if (!opts.json) process.stdout.write(event.text);
      } else if (event.type === 'tool_exec_start') {
        if (!opts.json) process.stderr.write(`\n[tool] ${event.name}\n`);
      }
    },
  });
  const onSigint = (): void => runtime.abort();
  process.once('SIGINT', onSigint);
  try {
    const result = await runtime.run(opts.prompt);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      process.stdout.write('\n');
      if (!result.ok) console.error(`[task failed] ${result.errorCode ?? ''} ${result.errorMessage ?? ''}`.trim());
    }
    return result.ok ? 0 : 1;
  } catch (e) {
    console.error(`[error] ${(e as Error).message}`);
    return 1;
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

if (process.argv[1] && resolve(process.argv[1]).endsWith('cli.js')) {
  void runCli(process.argv.slice(2)).then((code) => process.exit(code));
}
