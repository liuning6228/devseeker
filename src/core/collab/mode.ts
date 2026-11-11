/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 模式能力矩阵（设计方案 §4.2.1）—— 「某模式下能不能做某事」的**单一事实源**。
 *
 * 三条约束：
 * 1. 所有能力判断必须走 `can()`，禁止在业务代码里散落 `if (mode === 'team')`；
 * 2. `team` 模式的内部分歧用 `role` 区分（Leader 能面向用户/派生，子 agent 不能）；
 * 3. 本文件不 import vscode，纯数据 + 纯函数。
 */

import type { CollabMode } from '../../shared/protocol.js';

/** 智能体在团队内的角色 */
export type AgentRole = 'main' | 'worker';

export interface ModeCapability {
  /** 是否运行 Work Loop（多轮工具调用） */
  readonly runsWorkLoop: boolean;
  /** 工具画像：readonly = 只读+网络；full = 全量；team = 全量但写由 Leader 独占 */
  readonly toolProfile: 'readonly' | 'full' | 'team';
  /** 是否可直接与用户交互 */
  readonly talksToUser: boolean;
  /** 是否可创建子智能体 */
  readonly canSpawn: boolean;
  /** 是否可点对点发消息 */
  readonly canDirectMessage: boolean;
  /** 是否可建群/群发 */
  readonly canGroup: boolean;
}

/**
 * 三模式矩阵。
 *
 * 注意 `team.talksToUser = false` 表述的是**子智能体**；Leader 由 `role='main'` 另行放行，
 * 见 `can()` 的 role 处理。
 */
export const MODE_CAPABILITIES: Readonly<Record<CollabMode, ModeCapability>> = {
  qa: {
    runsWorkLoop: true,      // FR-1.1：就是 agent 模式，可多轮
    toolProfile: 'readonly', // 但禁写
    talksToUser: true,
    canSpawn: false,
    canDirectMessage: false,
    canGroup: false,
  },
  expert: {
    runsWorkLoop: true,
    toolProfile: 'full',
    talksToUser: true,
    // FR-11.1 R4：专家模式允许 create_agent / Agent（受深度约束）。
    // 之前写 false，与设计 §7.2 的 MODE_ALLOW.expert 直接矛盾，
    // 导致专家模式下 Leader 无法派生任何子代理。
    // v1.6：仅限**临时只读子代理**（FR-1.2 R7），不建群、不互发消息。
    canSpawn: true,
    // v1.6 · FR-11.1/FR-11.2 从专家模式迁移到团队模式：
    // 专家模式是“单专家处理简单任务”，没有同伴可聊、也没有群可建。
    canDirectMessage: false,
    canGroup: false,
  },
  team: {
    runsWorkLoop: true,
    toolProfile: 'team',
    talksToUser: false,
    canSpawn: true,          // 受 maxDepth 约束（由调用方判）
    canDirectMessage: true,
    canGroup: true,
  },
};

/**
 * 布尔型能力名（排除 `toolProfile`，它是枚举值不是开关）。
 *
 * `can()` 只接受这一组，避免返回 `string | boolean` 的联合类型。
 */
export type BooleanCapability = Exclude<keyof ModeCapability, 'toolProfile'>;

/**
 * 能力查询（唯一入口）。
 *
 * `team` 模式下三个能力 **先按 role 判，再看矩阵**：
 *
 * | 能力 | 为什么只给 Leader |
 * |---|---|
 * | `talksToUser` | FR-2.4：子智能体不得直接与用户交互 |
 * | `canSpawn` | 子智能体再派生会变成树，无人能管 |
 * | `canGroup` | 群是「组织结构」，拉群等于绕过 Leader 的组织权 |
 *
 * 矩阵里这三项记的是「子智能体」的基线值，若先判 `base[capability]`
 * 会把 Leader 也一起否掉（P3 单测抓到的真 bug）。
 */
export function can(
  mode: CollabMode,
  role: AgentRole,
  capability: BooleanCapability,
): boolean {
  // 派生类能力：worker 在任何模式下都不放行。
  // 这是深度守卫之外的第二道闸（设计 §7.2「团队模式只有 Leader 可派生」的推广）：
  // expert 放开了 canSpawn 之后，若只靠 depth 守卫，一旦调用方把 depth 传错
  // 就会出现无限递归派生。
  if (capability === 'canSpawn' && role === 'worker') return false;

  if (
    mode === 'team'
    && (capability === 'talksToUser' || capability === 'canSpawn' || capability === 'canGroup')
  ) {
    return role === 'main';
  }
  return MODE_CAPABILITIES[mode][capability];
}

/** 便捷判断：该模式是否允许调用通信类工具（send_message / group_* / agent） */
export function allowsCommunicationTools(mode: CollabMode, role: AgentRole): boolean {
  return can(mode, role, 'canDirectMessage') || can(mode, role, 'canGroup');
}

/**
 * 工具名 → 所需能力（用于权限判定时的能力门）。
 *
 * 只列**协作通信类**；编辑类不走本表（仍由 `DELEGATE_BLOCKED_TOOLS` 硬禁）。
 */
export const COMM_TOOL_CAPABILITY: Readonly<Record<string, BooleanCapability>> = {
  send_message: 'canDirectMessage',
  group_create: 'canGroup',
  group_send: 'canGroup',
  // v1.6 · 群成员/改名也属于“组织结构”职责：专家模式无群，成员不得改群
  group_add_member: 'canGroup',
  group_rename: 'canGroup',
  agent: 'canSpawn',
  create_agent: 'canSpawn',
};

/** 该工具是否属于「协作通信类」 */
export function isCommTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(COMM_TOOL_CAPABILITY, name.toLowerCase());
}

/** 协作通信类工具在该模式/角色下是否放行 */
export function canUseCommTool(
  name: string,
  mode: CollabMode,
  role: AgentRole,
): boolean {
  const lower = name.toLowerCase();
  const cap = COMM_TOOL_CAPABILITY[lower];
  if (!cap) return false;
  // v1.6 · 专家模式只保留 `agent`（临时只读子代理）：
  // `create_agent` 会写 `.devseeker/agents/*/AGENT.md`，不属于“临时调研”。
  if (mode === 'expert' && lower === 'create_agent') return false;
  return can(mode, role, cap);
}
