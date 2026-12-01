/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 重复调用机械防护（M5-U5）。
 *
 * 问题：模型在工具失败后经常**原样重试**（同 tool、同参数），而结果必然相同。
 * 失败策略目前只是提示词层面的劝告，实测一次调研任务里同一 `read_file` 会连续出现 3–4 次。
 *
 * 方案：按 `tool + 规范化参数` 记账，仅对「只读发现类工具」且「上一次就失败」的
 * 原样重试做拦截。刻意**不拦** 这些情况：
 * - `bash` 等命令类：失败 → 改代码 → 重跑同一条测试命令是正确行为；
 * - 编辑类工具：参数相同但文件已变（例如上一次冲突失败后重读再写）；
 * - 上次成功：重复读取可能是文件已变更后的正当行为。
 */

/** 参与防护的工具（只读发现类：重复调用几乎不可能是正确行为） */
export const REPEAT_GUARDED_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'grep_code',
  'search_codebase',
  'lsp',
  'get_repo_map',
  'search_memory',
  'fetch_content',
  'read_url',
  'search_web',
  'trace_error',
]);

export interface RepeatRecord {
  count: number;
  lastOk: boolean;
  /** 已被拦截过的次数：每个指纹最多拦 1 次，避免把合理重试也永远封死 */
  blocked?: number;
}

/** 同一指纹最多拦截次数 */
export const MAX_BLOCKS_PER_FINGERPRINT = 1;

/** 最长参与指纹的参数值（超长内容用长度+前缀代替，避免指纹本身成为内存负担） */
const MAX_ARG_VALUE_LEN = 120;

/** 稳定序列化参数（key 排序；长字符串截断） */
function stableArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      parts.push(`${key}=${value.length > MAX_ARG_VALUE_LEN ? `${value.slice(0, MAX_ARG_VALUE_LEN)}#${value.length}` : value}`);
    } else {
      parts.push(`${key}=${JSON.stringify(value)}`);
    }
  }
  return parts.join('|');
}

/** 生成调用指纹（tool + 规范化参数） */
export function fingerprintToolCall(name: string, args: Record<string, unknown>): string {
  return `${name}::${stableArgs(args)}`;
}

/**
 * 是否应拦截本次调用。
 * @param toolName 工具名
 * @param prev 同名同参的上一条记账（不存在则为 undefined）
 */
export function shouldBlockRepeat(toolName: string, prev: RepeatRecord | undefined): boolean {
  if (!prev) return false;
  if (!REPEAT_GUARDED_TOOLS.has(toolName)) return false;
  if ((prev.blocked ?? 0) >= MAX_BLOCKS_PER_FINGERPRINT) return false;
  return prev.lastOk === false;
}

/** 本轮拦截后写回的记账（保留次数，blocked+1） */
export function applyRepeatBlock(prev: RepeatRecord | undefined): RepeatRecord {
  return {
    count: (prev?.count ?? 0) + 1,
    lastOk: false,
    blocked: (prev?.blocked ?? 0) + 1,
  };
}

/** 拦截时返回给模型的内容：必须说明“为什么拦 + 该怎么做” */
export function buildRepeatBlockMessage(toolName: string, count: number): string {
  return (
    `Error: 检测到对「${toolName}」的重复调用（相同参数已第 ${count + 1} 次，且上次执行失败）。` +
    '相同调用会得到相同结果，本次已直接拦截，未浪费一次工具往返。\n' +
    '请换一个角度：\n' +
    '- 检查参数（路径/正则/范围）是否本身就是错的；\n' +
    '- 改用其他工具取证（如 list_dir / grep_code / search_codebase）；\n' +
    '- 若上一次是「文件不存在」，先用 list_dir 确认父目录结构。'
  );
}

// ─────────── v2.8.6 · 重复调用“提醒”（对齐 deepseek-harness guard/repeat-tool-reminder） ───────────

/**
 * 与上面的机械拦截互补：拦截只覆盖「只读发现类 + 上次失败」的一小片；
 * 这里按**连续相同调用**做计数，在 3/5/8 次时给模型一条**不阻断**的提醒。
 *
 * 为什么不拦：等待类/轮询类调用（get_terminal_output）是合法的；
 * 提醒只是让模型先分析上一次结果，避免空转烧 token。
 */
export const REPEAT_REMINDER_THRESHOLDS: readonly number[] = [3, 5, 8];

/** 这些工具不参与计数（状态更新类，不构成“原地打转”） */
export const REPEAT_REMINDER_EXCLUDE: ReadonlySet<string> = new Set([
  'todo_write',
  'report_progress',
  'update_plan',
  'create_plan',
]);

/** 这些工具会**重置**连续计数但自身不计数（轮询/等待是正常行为） */
export const REPEAT_REMINDER_RESTART: ReadonlySet<string> = new Set([
  'get_terminal_output',
]);

/** 生成提醒文本（3 次简版；5/8 次带参数预览） */
export function renderRepeatReminder(
  toolName: string,
  count: number,
  args: Record<string, unknown>,
): string {
  const detail = count >= 5 ? `\n调用参数：${stableArgs(args).slice(0, 300)}` : '';
  if (count >= 8) {
    return (
      `[repeat-guard] 同一调用（${toolName}）已连续 ${count} 次，结果不会改变。` +
      `请停止重复：换参数/换工具，或基于已有结果给出结论并结束。${detail}`
    );
  }
  if (count >= 5) {
    return (
      `[repeat-guard] 同一调用（${toolName}）已连续 ${count} 次。` +
      `请先分析上一次结果，再决定继续还是换方法。${detail}`
    );
  }
  return (
    `[repeat-guard] 你正在用相同参数重复调用 ${toolName}（第 ${count} 次）。` +
    '请检查上一次结果，必要时换一种方法或结束任务。'
  );
}

/**
 * 连续重复调用追踪（按 agent loop 实例持有；新用户消息时 reset）。
 *
 * 语义对齐 harness：
 * - 只统计**连续**相同指纹；中间插入被排除的工具不打断连续性；
 * - 重启类工具清零计数；
 * - 触发阈值时返回提醒文本，其余返回 null。
 */
export class RepeatReminderTracker {
  private lastFingerprint?: string;
  private count = 0;

  reset(): void {
    this.lastFingerprint = undefined;
    this.count = 0;
  }

  /** 观察一次工具调用；返回需要注入的提醒文本（无则 null）。 */
  observe(toolName: string, args: Record<string, unknown>, fingerprint: string): string | null {
    if (REPEAT_REMINDER_EXCLUDE.has(toolName)) return null;
    if (REPEAT_REMINDER_RESTART.has(toolName)) {
      this.reset();
      return null;
    }
    if (fingerprint === this.lastFingerprint) {
      this.count += 1;
    } else {
      this.lastFingerprint = fingerprint;
      this.count = 1;
    }
    if (!REPEAT_REMINDER_THRESHOLDS.includes(this.count)) return null;
    return renderRepeatReminder(toolName, this.count, args);
  }
}
