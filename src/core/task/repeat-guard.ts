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
