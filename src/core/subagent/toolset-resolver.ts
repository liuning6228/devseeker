/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Toolset 引擎 —— 输入 toolsets 名列表 → 白名单 Set
 *
 * 职责：
 * 1. 接收 ToolsetName[] → 展开为工具白名单 Set
 * 2. `all` 通配符：返回通配标记（调用方替换为全部工具）
 * 3. 去重：重复工具名只出现一次
 * 4. 未知 toolset throw：不做静默忽略
 *
 * DESIGN-1.md §4.2 · §5 Phase A Step 2
 */

import type { ToolsetName } from './types.js';
import { TOOLSETS, DELEGATE_BLOCKED_TOOLS, isWriterSubagentType } from './types.js';
import { canUseCommTool, type AgentRole } from '../collab/mode.js';
import { shouldBlockInQaMode } from '../collab/qa-mode.js';
import type { CollabMode } from '../../shared/protocol.js';
import { isEditTool } from '../tools/edit-tools.js';

/** 通配符结果标记 */
export const WILDCARD_ALL = ['*'] as const;

/**
 * 解析 toolsets 列表为白名单。
 *
 * @param names - toolsets 名列表
 * @returns 工具名 Set（已去重）
 * @throws 若包含未知 toolset 名
 */
export function resolveToolsets(names: ToolsetName[]): Set<string> {
  if (!Array.isArray(names) || names.length === 0) {
    throw new TypeError('resolveToolsets: names must be a non-empty array');
  }

  const result = new Set<string>();

  for (const name of names) {
    const tools = TOOLSETS[name];
    if (!tools) {
      const known = Object.keys(TOOLSETS).join(', ');
      throw new Error(`resolveToolsets: unknown toolset "${name}". Known: ${known}`);
    }

    if (tools.length === 1 && tools[0] === '*') {
      // all 通配符 —— 不在此展开，调用方负责
      result.add('*');
    } else {
      for (const t of tools) {
        result.add(t);
      }
    }
  }

  return result;
}

/**
 * 判定某工具名是否在 DELEGATE_BLOCKED_TOOLS 中（大小写不敏感）。
 * runner 展开 `'*'` 通配符时复用此判定，保证 `Agent` 等首字母大写工具也被拦住。
 */
export function isDelegateBlocked(name: string): boolean {
  const lower = name.toLowerCase();
  return DELEGATE_BLOCKED_TOOLS.some((b) => b.toLowerCase() === lower);
}

/**
 * 对白名单应用 DELEGATE_BLOCKED_TOOLS 过滤。
 * 移除永远不可用的工具（大小写不敏感）。
 *
 * v1.6 · `allowEdit=true` 时保留编辑类（团队成员带 writeScope），
 * 具体路径由 `TaskLoopConfig.toolGuard` 校验。
 */
export function applyBlockedTools(
  allowed: Set<string>,
  opts: { readonly allowEdit?: boolean } = {},
): Set<string> {
  const result = new Set<string>();
  for (const t of allowed) {
    if (opts.allowEdit && isEditTool(t)) {
      result.add(t);
      continue;
    }
    if (!isDelegateBlocked(t)) result.add(t);
  }
  return result;
}

/**
 * M3-H · 按**子代理类型**判定工具是否被拦。
 *
 * 默认行为与 `isDelegateBlocked` 完全一致（写工具全禁）；唯一例外：
 * `Implement`（WRITER_SUBAGENT_TYPES）可取回编辑类工具，其余类型
 * （含自定义 agent / preset / toolsets:['writer'] 的误用）仍被硬禁。
 */
/**
 * 子代理运行上下文（可选）。
 *
 * **不传时行为与 v1.4.2 逐字节一致** —— 这是关闭态契约 C2 的实现基础：
 * 旧调用方（runner / 单测）不改任何代码，判定结果不变。
 */
export interface DelegateContext {
  readonly mode: CollabMode;
  readonly role: AgentRole;
  /** 派生深度（Leader = 0） */
  readonly depth: number;
  readonly maxDepth: number;
  /**
   * v1.6 · 本次允许写入的作用域（团队成员）。
   *
   * 非空时编辑类工具在**工具层**放行，具体路径由 `TaskLoopConfig.toolGuard`
   * 调 `checkWriteScope` 逐个校验（越界拒绝、不进审批门）。
   */
  readonly writeScope?: readonly string[];
}

/**
 * M3-H · 按**子代理类型**（可选再加**协作上下文**）判定工具是否被拦。
 *
 * 判定顺序（固定，不得调换）：
 * 1. **模式放行**：仅限协作通信类（`send_message` / `group_*` / `agent` / `create_agent`）；
 *    编辑类永不由此放行（它们仍受 `WRITER_SUBAGENT_TYPES` 约束）；
 * 2. **深度守卫**：派生类工具在 `depth >= maxDepth` 时一律拦；
 * 3. **原有逻辑**：非黑名单放行；Writer 类型可取回编辑工具；其余拦。
 *
 * 为什么先判模式放行：`send_message` 等工具本就在黑名单里，
 * 若先走黑名单就永远没机会放行。
 */
export function isDelegateBlockedFor(
  subagentType: string,
  name: string,
  ctx?: DelegateContext,
): boolean {
  const lower = name.toLowerCase();

  // ⓪ 问答模式：严格白名单（FR-1.1）。
  // 放在最前，因为它是「只读 + 网络」的强约束，不能被后续任何放行逻辑绕过。
  if (ctx?.mode === 'qa' && shouldBlockInQaMode(lower)) {
    return true;
  }

  // ⓪' 团队成员 = 专家模式成员（不是只读子代理）：`skill` 只是加载 SKILL.md 指令，
  // 不产生副作用，应与专家主智能体一致地可用。其余用户级控制工具（switch_mode /
  // ask_user_question / todo_write 等）仍由 Leader 独占。
  if (ctx?.mode === 'team' && lower === 'skill') {
    return false;
  }

  // ① 模式放行（仅协作通信类）
  if (ctx && canUseCommTool(lower, ctx.mode, ctx.role)) {
    // ② 深度守卫：派生类工具
    if ((lower === 'agent' || lower === 'create_agent') && ctx.depth >= ctx.maxDepth) {
      return true; // 拦
    }
    return false; // 放行
  }

  // ③ 原有逻辑（不传 ctx 时完全走这里）
  if (!isDelegateBlocked(name)) return false;
  if (isWriterSubagentType(subagentType) && isEditTool(name)) return false;
  // v1.6 · 团队成员带 writeScope：编辑类在工具层放行，路径由 toolGuard 校验。
  // 没有这一条，写工具会在 toolFilter 阶段就被剔掉，toolGuard 永远执行不到。
  if (ctx?.writeScope && ctx.writeScope.length > 0 && isEditTool(name)) return false;
  return true;
}

/** 按子代理类型对白名单应用硬禁（供 Agent 工具 / runner 统一使用） */
export function applyBlockedToolsFor(subagentType: string, allowed: Set<string>): Set<string> {
  const result = new Set<string>();
  for (const t of allowed) {
    if (!isDelegateBlockedFor(subagentType, t)) result.add(t);
  }
  return result;
}
