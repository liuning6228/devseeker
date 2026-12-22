/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 任务收敛与预算守卫（Phase 2）
 *
 * 目标：长任务在「连续多轮无新增文件/无新测试通过」或超出 token/时长预算时
 * 主动收口，避免 150 轮空转把上下文和成本耗光。
 *
 * 纯状态机，不依赖 vscode / provider，便于单测。
 */

import { EDIT_TOOL_NAMES } from '../tools/edit-tools.js';

const READ_PATH_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'grep_code',
  'search_codebase',
  'get_repo_map',
  'lsp',
  'find_references',
  'goto_definition',
  'call_hierarchy',
  'document_symbol',
  'get_problems',
  'fetch_content',
  'read_url',
]);

const PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'file'] as const;

/**
 * v3.9.3 · 协作/交付状态推进工具。
 *
 * 这些工具成功返回即代表任务状态发生实质变化（任务派发/状态流转/评审/证据/澄清解除），
 * 团队 Leader 与只读评审任务大量轮次都在调用它们；旧实现只统计编辑与首次读文件，
 * 会把正常协作误判为「连续 25 轮无进展」并触发错误降级。
 */
const COORDINATION_PROGRESS_TOOLS: ReadonlySet<string> = new Set([
  'assign_task',
  'team_task_update',
  'verify_task',
  'submit_review',
  'report_task_evidence',
  'confirm_task',
  'request_clarification',
  'send_message',
  'wait_agent',
]);

const COMMAND_TOOLS: ReadonlySet<string> = new Set(['bash', 'run_in_terminal']);

export interface TaskBudgetConfig {
  /** 任务累计 prompt+completion token 上限；0/undefined = 不限制 */
  maxTokens?: number;
  /** 任务活跃时长上限（毫秒）；0/undefined = 不限制 */
  maxDurationMs?: number;
  /** 连续无进展轮次上限；0/undefined = 禁用（默认由 TaskLoop 设为 25） */
  noProgressTurns?: number;
}

export interface TaskProgressObservation {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly ok: boolean;
  /** 本轮测试摘要出现新的全部通过结果（由 TaskLoop 在解析测试输出后传入） */
  readonly verificationPassed?: boolean;
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function pickPath(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const key of PATH_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return normalizePath(value);
  }
  return undefined;
}

function pickCommand(args: Readonly<Record<string, unknown>>): string | undefined {
  const value = args['command'] ?? args['cmd'];
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().replace(/\s+/g, ' ');
  return normalized || undefined;
}

/** 无 path 的检索/读取工具（如 search_codebase / grep_code）用参数指纹判断是否是新检索。 */
function stableArgsSignature(args: Readonly<Record<string, unknown>>): string {
  try {
    const keys = Object.keys(args).sort();
    const pairs = keys.map((k) => [k, args[k]] as const);
    return JSON.stringify(pairs).slice(0, 512);
  } catch {
    return '';
  }
}

/**
 * 任务进展追踪器：
 * - 成功的编辑工具调用
 * - 首次读取/检索到的路径
 * - 出现新的测试通过结果
 * 视为「有进展」；一整轮都没有这些信号 → noProgressStreak +1。
 */
export class TaskProgressTracker {
  private readonly seenPaths = new Set<string>();
  private readonly seenBashCommands = new Set<string>();
  private readonly seenReadSignatures = new Set<string>();
  private turnHadProgress = false;
  private noProgressStreak = 0;

  reset(): void {
    this.seenPaths.clear();
    this.seenBashCommands.clear();
    this.seenReadSignatures.clear();
    this.turnHadProgress = false;
    this.noProgressStreak = 0;
  }

  /** v3.9.3 · 新用户指令/协作消息是新一轮意图，重置连续无进展计数（保留已见路径集合）。 */
  resetStreak(): void {
    this.noProgressStreak = 0;
  }

  beginTurn(): void {
    this.turnHadProgress = false;
  }

  observe(observation: TaskProgressObservation): void {
    if (!observation.ok) return;
    if (observation.verificationPassed === true) {
      this.turnHadProgress = true;
      return;
    }
    const name = observation.name;
    const path = pickPath(observation.args);
    if (EDIT_TOOL_NAMES.has(name)) {
      this.turnHadProgress = true;
      // v3.9.3 · 编辑后允许重新读取同一路径计为进展（验证改动需要重读）
      if (path) this.seenPaths.delete(path);
      this.seenBashCommands.clear();
      return;
    }
    if (COORDINATION_PROGRESS_TOOLS.has(name)) {
      this.turnHadProgress = true;
      return;
    }
    if (COMMAND_TOOLS.has(name)) {
      const command = pickCommand(observation.args);
      if (command && !this.seenBashCommands.has(command)) {
        this.seenBashCommands.add(command);
        this.turnHadProgress = true;
      }
      return;
    }
    if (READ_PATH_TOOLS.has(name)) {
      if (path) {
        if (!this.seenPaths.has(path)) {
          this.seenPaths.add(path);
          this.turnHadProgress = true;
        }
      } else {
        // 例如 grep_code / search_codebase 不传 path：新查询也算新信息
        const sig = `${name}|${stableArgsSignature(observation.args)}`;
        if (!this.seenReadSignatures.has(sig)) {
          this.seenReadSignatures.add(sig);
          this.turnHadProgress = true;
        }
      }
    }
  }

  /** 一轮结束：返回更新后的连续无进展轮次数 */
  endTurn(): number {
    if (this.turnHadProgress) {
      this.noProgressStreak = 0;
    } else {
      this.noProgressStreak += 1;
    }
    this.turnHadProgress = false;
    return this.noProgressStreak;
  }

  getNoProgressStreak(): number {
    return this.noProgressStreak;
  }
}

export type TaskBudgetViolation =
  | { readonly kind: 'tokens'; readonly used: number; readonly limit: number }
  | { readonly kind: 'duration'; readonly elapsedMs: number; readonly limitMs: number }
  | { readonly kind: 'no_progress'; readonly turns: number; readonly limit: number };

export function checkTaskBudget(input: {
  readonly maxTokens?: number;
  readonly maxDurationMs?: number;
  readonly usedTokens: number;
  readonly elapsedMs: number;
}): TaskBudgetViolation | undefined {
  if (typeof input.maxTokens === 'number' && input.maxTokens > 0 && input.usedTokens >= input.maxTokens) {
    return { kind: 'tokens', used: input.usedTokens, limit: input.maxTokens };
  }
  if (
    typeof input.maxDurationMs === 'number'
    && input.maxDurationMs > 0
    && input.elapsedMs >= input.maxDurationMs
  ) {
    return { kind: 'duration', elapsedMs: input.elapsedMs, limitMs: input.maxDurationMs };
  }
  return undefined;
}

export function formatTaskBudgetViolation(v: TaskBudgetViolation): string {
  switch (v.kind) {
    case 'tokens':
      return `任务 token 预算已用尽（${v.used} / ${v.limit}）`;
    case 'duration':
      return `任务时长预算已用尽（${Math.round(v.elapsedMs / 1000)}s / ${Math.round(v.limitMs / 1000)}s）`;
    case 'no_progress':
      return `连续 ${v.turns} 轮无新增文件/测试进展，已收敛终止`;
  }
}
