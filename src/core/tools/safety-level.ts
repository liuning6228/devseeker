/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 按**单次调用参数**求有效安全级（MM-3 · 聚合工具的唯一正确做法）
 *
 * 背景：`ITool.safetyLevel` 是静态只读字段，一个工具只有一档。
 * 聚合工具（`browser`）把 `snapshot`（只读）与 `navigate`/`click`/`evaluate`
 * （外部副作用）塞进同一个工具名，于是：
 *
 * - 若静态写 `read_only` → 点击/导航**绕过审批**，是安全事故；
 * - 若静态写 `external` → 连读快照也要用户点一次，用户会用"记住"把整个工具放行，
 *   之后任何 `operation` 都不再问（这就是 R20 说的"一次放行=全程放行"）。
 *
 * 解法两条，缺一不可：
 * 1. 本模块的 `effectiveSafetyLevel` —— 让 registry / 审批卡按 args 求级别；
 * 2. `approvalMemoryKey` —— 把"记住"的键从 `approval:<tool>` 细化为
 *    `approval:<tool>:<operation>`，用户放行 `snapshot` 不等于放行 `evaluate`。
 *
 * 纪律：静态 `safetyLevel` 必须是**最严的那一档**。因为三处兜底都会回退到它：
 * 工具未实现 `resolveSafetyLevel`、`args` 缺失（如启动时过滤工具清单）、解析器抛错。
 */

import type { ToolSafetyLevel } from './types.js';

/** 能按参数细化安全级的工具形状（结构化类型，便于单测构造） */
export interface SafetyLevelResolvable<A = Record<string, unknown>> {
  readonly safetyLevel: ToolSafetyLevel;
  readonly resolveSafetyLevel?: (args: A) => ToolSafetyLevel;
}

const LEVELS: ReadonlySet<string> = new Set<string>([
  'read_only',
  'workspace_write',
  'destructive',
  'network',
  'external',
]);

/**
 * 求本次调用的有效安全级。
 *
 * 解析器抛错或返回非法值时**回退到静态级别**（而非最宽松的 read_only）：
 * 宁可多问一次，也不能把未知操作误判成只读放行。
 */
export function effectiveSafetyLevel<A>(
  tool: SafetyLevelResolvable<A>,
  args: A | undefined,
): ToolSafetyLevel {
  const resolve = tool.resolveSafetyLevel;
  if (typeof resolve !== 'function') return tool.safetyLevel;
  const raw = args ?? ({} as A);
  try {
    const level = resolve.call(tool, raw);
    return LEVELS.has(level) ? level : tool.safetyLevel;
  } catch {
    return tool.safetyLevel;
  }
}

/**
 * 审批"记住"的键。
 *
 * 只有带 `operation` 的聚合工具才细分——单用途工具的键必须保持
 * `approval:<tool>` 原样，否则用户升级后此前记住的授权全部失效，
 * 会突然收到一堆本该自动放行的审批卡。
 */
export function approvalMemoryKey(
  toolName: string,
  args?: unknown,
  agentId?: string,
): string {
  const op = (args as Record<string, unknown> | undefined)?.['operation'];
  const base = typeof op === 'string' && op.trim().length > 0
    ? `approval:${toolName}:${op.trim()}`
    : `approval:${toolName}`;
  // v3.1.0 · 成员授权不能复用 Leader 的“记住”：按 agentId 隔离。
  // Leader 保持原键，避免升级后已有授权全部失效。
  return agentId && agentId !== 'leader' && agentId !== 'main'
    ? `${base}:agent:${agentId}`
    : base;
}
