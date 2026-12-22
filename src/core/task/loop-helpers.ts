/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11/12 · TaskLoop 纯辅助函数（从 loop.ts 拆出，loop.ts 保持 re-export 兼容）。
 */

import { evaluateTaskComplexity } from './task-complexity.js';

/**
 * 截断 argsRaw 中大字段，防止历史消息内存爆炸。
 * 方案 B：对 write_file/append_file 的 content 等大 payload，直接整个移除。
 *
 * 实测教训（2026-09-29 会话）：截断标记不能用 `_truncated: true` —— LLM 会把
 * {"file_path":"...","_truncated":true} 误读为「成功模板」（因紧随其后的工具结果
 * 显示 Created/Overwrote 成功），进而误以为「不提供 content 也能写入」，
 * 对新文件生成无 content 的调用 → TOOL.ARGS.INVALID。
 * 因此标记改为自解释说明字符串，让模型在历史中读到正确信息：
 * content 只是「历史展示」时被省略，每次真实调用都必须提供完整 content。
 *
 * 对其他工具（bash.command、search_replace.new_string 等），保留前 5_000 字符
 * 作为参考（这些没有 StreamingFileWriter 兜底）。
 */
export function truncateArgsRawForHistory(argsRaw: string, toolName: string): string {
  if (argsRaw.length < 10_000) return argsRaw;
  try {
    const parsed = JSON.parse(argsRaw) as Record<string, unknown>;
    const REMOVE_KEYS: string[] = [];
    const TRUNCATE_KEYS: string[] = [];
    if (toolName === 'write_file' || toolName === 'append_file') {
      // 方案 B：完全移除 content（StreamingFileWriter 已写入临时文件）
      REMOVE_KEYS.push('content');
    } else if (toolName === 'create_file') {
      REMOVE_KEYS.push('file_content');
    } else if (toolName === 'search_replace') {
      TRUNCATE_KEYS.push('new_string', 'old_string');
    } else if (toolName === 'bash') {
      TRUNCATE_KEYS.push('command');
    }
    let truncated = false;
    for (const key of REMOVE_KEYS) {
      const val = parsed[key];
      if (typeof val === 'string' && val.length > 5_000) {
        delete parsed[key];
        truncated = true;
      }
    }
    for (const key of TRUNCATE_KEYS) {
      const val = parsed[key];
      if (typeof val === 'string' && val.length > 5_000) {
        parsed[key] = val.slice(0, 5_000) + '\n…[截断，原始 ' + val.length + ' 字符]';
        truncated = true;
      }
    }
    if (truncated) {
      (parsed as Record<string, unknown>)._truncated =
        toolName === 'write_file' || toolName === 'append_file' || toolName === 'create_file'
          ? '会话历史截断显示：本次调用的 content 大字段已从历史中省略（真实调用携带了完整内容，此处仅历史展示差异）。禁止复制本标记；新的调用必须自行提供完整 content。'
          : '会话历史截断显示：本次调用的超大参数已截断，仅保留前段供参考；禁止照抄，重新调用时必须提供完整参数。';
    }
    return JSON.stringify(parsed);
  } catch {
    // 非法 JSON，原样返回
    return argsRaw;
  }
}

/**
 * M1-B · 解析本次任务生效的 `reasoning_effort`。
 *
 * `auto` 时按任务复杂度分级（同一需求重跑时行为一致，不会因模型即兴发挥而漂移）：
 * - spec（跨模块/新系统） → high
 * - plan（多文件改造） → medium
 * - vibe（单文件小改/bug fix） → low
 *
 * `undefined` 表示不注入（完全交给服务端默认）。
 */
export function resolveReasoningEffort(
  configured: 'low' | 'medium' | 'high' | 'auto' | undefined,
  userInput: string,
): 'low' | 'medium' | 'high' | undefined {
  if (!configured) return undefined;
  if (configured !== 'auto') return configured;
  if (!userInput.trim()) return 'medium';
  const level = evaluateTaskComplexity(userInput).level;
  if (level === 'spec') return 'high';
  if (level === 'plan') return 'medium';
  return 'low';
}

/**
 * 默认最大轮次 —— 防死循环（DESIGN §error-model TASK_LOOP_INFINITE）
 *
 * rc.4 调整为 150：
 * - rc.3 的 25 在真实长任务（跨 44+ 文件重构、批量接口改写）中已被观测到 hard-stop
 *   （见 .devseeker/g2-evidence/T4/reply.md：Batch 2/5 截断），与业界参考值
 *   （Claude Code ~200 / Cursor ~100）存在 4–8× 差距。
 * - 150 为平衡值：留足完成中型重构，又不至于在真正失控时浪费过多 token。
 * - 用户可经 VS Code Settings · devSeeker.maxTurns 覆盖（范围 25–500）。
 */
export const DEFAULT_MAX_TURNS = 150;

/** M5-C5 · 含 Agent 的并行组硬上限（与 package.json `subagent.parallelLimit` 的 max 对齐） */
export const MAX_AGENT_PARALLEL_HARD_CAP = 8;

/**
 * M5-C5 · 计算一个并行组的实际并发度。
 *
 * 旧实现把 `MAX_PARALLEL_TOOLS=4` 写死在 runConcurrent 调用处，`subagent.parallelLimit`
 * 设 5–8 时完全不生效（配置项形同虚设）。现在：普通组保持 4；含 Agent 的组
 * 取 `max(4, min(parallelLimit, 8))`，让配置真正控制子代理并发。
 */
export function resolveGroupConcurrency(
  calls: readonly { name: string }[],
  agentParallelLimit: number,
  baseLimit = 4,
): number {
  if (!calls.some((c) => c.name === 'Agent')) return baseLimit;
  const configured =
    Number.isFinite(agentParallelLimit) && agentParallelLimit > 0
      ? Math.floor(agentParallelLimit)
      : 3;
  return Math.max(baseLimit, Math.min(configured, MAX_AGENT_PARALLEL_HARD_CAP));
}

export type ParseToolArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * 解析 LLM 生成的工具 arguments（严格版，W7b5a）。
 * - 空串/纯空白 → `{ ok:true, args:{} }`（部分工具允许无参）
 * - 合法 JSON 对象 → `{ ok:true, args }`
 * - 非对象（数组 / 原子值）→ `{ ok:false, error }`
 * - JSON.parse 抛异常 → `{ ok:false, error: SyntaxError.message }`
 *
 * 与旧 `safeParseArgs` 的差异：不再吞异常，保留错误供 tool-healing 生成 hint。
 */
export function parseToolArgs(raw: string): ParseToolArgsResult {
  if (!raw || !raw.trim()) return { ok: true, args: {} };
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    return { ok: true, args: obj as Record<string, unknown> };
  }
  return { ok: false, error: `arguments 必须是 JSON 对象，实际类型：${Array.isArray(obj) ? 'array' : typeof obj}` };
}

export function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + `\n… (truncated, total ${s.length} chars)`;
}

// ─────────── §8.12.2 · 编辑失败路由降级 ───────────

/** 编辑失败路由降级时使用的推理模型（原先散落在 TaskLoop 静态字段与函数局部变量两处） */
export const DEGRADED_REASONING_MODEL = 'deepseek-v4-pro';

/** 获取降级后的模型 override */
export function getEffectiveModelOverride(
  baseModelOverride: string | undefined,
  isDegraded: boolean,
): string | undefined {
  if (isDegraded) return DEGRADED_REASONING_MODEL;
  return baseModelOverride;
}
