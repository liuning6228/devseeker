/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队组建领域逻辑（FR-2 四阶段）—— 状态机、组织架构方案、创建守卫。
 *
 * 四阶段（不可跳跃）：
 * ```
 * requirement  ── 用户发出「开始组建」──▶  planning  ── 批准 ──▶  executing
 *      │                                      │
 *      │◀──── 用户撤回/重来 ──────────────────┘
 *      └──────── 调整后重出方案（planning → planning）
 * ```
 *
 * **硬规则**：
 * - 创建团队时**原子性**同时创建主智能体（FR-2.6）；否则用户没人可对话；
 * - 子智能体**只能**在 `executing` 阶段由 Leader 创建；
 * - 方案（`OrgPlan`）以 `kind: 'org_plan'` 的消息呈现，用户直接回消息审批。
 */

import type { AgentRole } from './mode.js';

/** 团队阶段 */
export type TeamPhase = 'requirement' | 'planning' | 'executing';

/** 允许的迁移（含「同阶段自环」用于重新出方案） */
const ALLOWED_TRANSITIONS: Readonly<Record<TeamPhase, readonly TeamPhase[]>> = {
  requirement: ['planning'],
  // planning 自环 = 调整后重出 v2
  planning: ['planning', 'executing'],
  // executing 不再回到方案阶段：要改组请新建方案或新建团队
  executing: [],
};

/** 该迁移是否合法 */
export function canTransition(from: TeamPhase, to: TeamPhase): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** 断言式迁移（非法即抛，便于在状态机层尽早暴露） */
export function assertTransition(from: TeamPhase, to: TeamPhase): void {
  if (!canTransition(from, to)) {
    throw new Error(`非法团队阶段迁移：${from} → ${to}`);
  }
}

/** 方案成员（一行 = 一个拟创建的子智能体） */
export interface OrgPlanMember {
  readonly name: string;
  readonly role: string;
  readonly duty: string;
  /** 为什么需要它（给用户看的理由，避免"凭空多一个人"） */
  readonly reason: string;
}

/** 组织架构方案 */
export interface OrgPlan {
  /** 版本号，调整后递增（v1 → v2） */
  readonly version: number;
  readonly teamId: string;
  readonly goal: string;
  /** 分组依据（如「按后端/前端/质量三条线并行」） */
  readonly rationale: string;
  /** 并行度（= 同时工作的子智能体数） */
  readonly parallelism: number;
  readonly members: readonly OrgPlanMember[];
  readonly createdAt: number;
}

/** 创建守卫结果 */
export type CreateGuardResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

export interface CreateGuardInput {
  /** 当前团队已有子智能体数（不含 Leader） */
  readonly currentCount: number;
  /** 上限（来自 `devSeeker.collab.team.maxSubAgents`） */
  readonly maxSubAgents: number;
  /** 本次创建者的层级（Leader = 0） */
  readonly depth: number;
  readonly maxDepth: number;
  /** 创建者角色 */
  readonly requesterRole: AgentRole;
}

/**
 * 创建子智能体守卫（在真正 `create_agent` 之前调用）。
 *
 * 三道闸（顺序固定）：
 * 1. 只有 Leader 能派生（子智能体不可再派生，避免树爆炸）；
 * 2. 数量上限（只限制新建，不影响已有）；
 * 3. 深度上限。
 */
export function guardCreateSubAgent(input: CreateGuardInput): CreateGuardResult {
  if (input.requesterRole !== 'main') {
    return { allowed: false, reason: '只有主智能体可以创建子智能体' };
  }
  if (input.currentCount >= input.maxSubAgents) {
    return {
      allowed: false,
      reason: `子智能体数量已达上限（${input.maxSubAgents} 个），可在设置→协作中调整`,
    };
  }
  if (input.depth >= input.maxDepth) {
    return {
      allowed: false,
      reason: `派生深度已达上限（${input.maxDepth} 层）`,
    };
  }
  return { allowed: true };
}

/**
 * 派生的最大层级。当前固定 1（Leader → 子智能体），
 * 子智能体不再派生（与 `guardCreateSubAgent` 的角色闸一致）。
 */
export const MAX_DELEGATION_DEPTH = 1;

/**
 * 生成模糊追问的候选理解（FR-2.2 R8）。
 *
 * 规则：
 * - 最多 3 项，**最后一项固定**「都保留，先不动」（安全出口）；
 * - 前几项从方案里挑「最可能被嫌多」的成员，给出"去掉它"的具体后果；
 * - 若方案只有 1 个成员，只给 2 项（去不掉 + 安全出口）。
 */
export function buildClarifyCandidates(plan: OrgPlan, maxCandidates = 3): string[] {
  const total = plan.members.length;
  const slots = Math.max(1, Math.min(maxCandidates - 1, total));
  const picked = plan.members.slice(0, slots);

  const lines = picked.map((m, i) => {
    const mark = ['①', '②', '③'][i] ?? `${i + 1}.`;
    const left = total - 1;
    return `${mark} 先不要「${m.role}」（并行度降到 ${left}）`;
  });

  lines.push(`${['①', '②', '③'][lines.length] ?? `${lines.length + 1}.`} 都保留，先不动`);
  return lines;
}

/**
 * 方案是否可以进入执行阶段。
 *
 * 允许 0 成员（用户可能说"先只要主智能体"），但必须显式批准过。
 */
export function isExecutablePlan(plan: OrgPlan): boolean {
  return plan.version >= 1 && plan.goal.trim().length > 0;
}

/**
 * 团队成员记录（org 树渲染 + 创建进度）。
 *
 * `state` 区分「方案里的计划成员」与「已真正创建」：
 * 用户批准后立刻写入 `pending`，创建成功后再转 `active`。
 */
export interface TeamMemberRecord {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly state: 'pending' | 'active';
}

/** 团队快照（与 `threads` 的 team 维度对齐；持久化由调用方负责） */
export interface TeamSnapshot {
  readonly teamId: string;
  readonly name: string;
  readonly phase: TeamPhase;
  /** Leader 的 agentId（团队名即 Leader 显示名） */
  readonly leaderId: string;
  readonly sessionId: string;
  /** 已创建的子智能体 id */
  readonly memberIds: readonly string[];
  /** 成员详情（含创建状态）；未批准时缺省 */
  readonly members?: readonly TeamMemberRecord[];
  readonly plan?: OrgPlan;
  /** 本轮方案是否已经追问过一次（FR-2.2 R8） */
  readonly clarifiedOnce: boolean;
}

/**
 * 应用「开始组建」信号：`requirement → planning`。
 *
 * 只改阶段，不生成方案 —— 方案由 Leader 在下一轮输出（需要模型参与）。
 */
export function beginPlanning(team: TeamSnapshot): TeamSnapshot {
  assertTransition(team.phase, 'planning');
  return { ...team, phase: 'planning', clarifiedOnce: false };
}

/**
 * 应用「再次调整」：`planning → planning`，版本 +1，追问计数清零。
 */
export function revisePlan(team: TeamSnapshot, next: Omit<OrgPlan, 'version' | 'createdAt' | 'teamId'>): TeamSnapshot {
  assertTransition(team.phase, 'planning');
  const version = (team.plan?.version ?? 0) + 1;
  return {
    ...team,
    phase: 'planning',
    clarifiedOnce: false,
    plan: { ...next, version, teamId: team.teamId, createdAt: Date.now() },
  };
}

/**
 * 方案指纹（v2.3.2，v2.3.5 扩充）——判断“这一轮 Leader 输出的方案是否与已存的相同”。
 *
 * 为何需要：方案出炉时要立即入库并推卡片，而每轮任务结束都会尝试采集，
 * 已存在时不能无脑再 revise，否则一次普通问答会让版本从 v1 涨到 v5。
 *
 * **包含 duty 与 parallelism**（v2.3.5 修正）：之前只比 name+role，
 * 导致“并行度改成 1”“把 Agent-2 职责改成写测试”这类调整永远进不了库，
 * 卡片不刷新、批准后子智能体拿到的仍是旧职责。
 *
 * 仍不含 rationale：改文案不算新方案。
 */
export function planSignature(plan: Pick<OrgPlan, 'members' | 'parallelism'> | undefined): string {
  if (!plan) return '';
  const members = plan.members
    .map((m) => `${m.name}\u0000${m.role}\u0000${m.duty}`)
    .join('\u0001');
  return `${plan.parallelism ?? 0}\u0002${members}`;
}

/** 两个方案是否实质相同（用于避免重复推卡片 / 重复升版） */
export function isSamePlan(
  a: Pick<OrgPlan, 'members' | 'parallelism'> | undefined,
  b: Pick<OrgPlan, 'members' | 'parallelism'> | undefined,
): boolean {
  return planSignature(a) === planSignature(b);
}

/**
 * 应用「批准」：`planning → executing`，并把方案成员登记为待创建。
 *
 * 注意：本函数**只推进状态**，真正创建子智能体由调用方执行
 * （创建是有副作用的，必须在 Work Loop 里做）。
 */
export function approvePlan(team: TeamSnapshot): TeamSnapshot {
  assertTransition(team.phase, 'executing');
  return { ...team, phase: 'executing', clarifiedOnce: false };
}

/** 标记已追问过一次（后续再模糊就 hold） */
export function markClarified(team: TeamSnapshot): TeamSnapshot {
  return { ...team, clarifiedOnce: true };
}

/**
 * v2.1 · 从 `pending` 成员里挑出该被真实 agentId 认领的那个。
 *
 * 为什么需要：团队成员在方案批准时就以占位 id（`member-<teamId>-N`）写进快照，
 * 真正的 agentId 只在子代理**开跑**时才诞生。两者必须对上号，否则
 * - 组织架构树永远停在「计划中」；
 * - `@name` 映射到占位 id，义务与投递全部投不出去。
 *
 * 匹配策略（从精确到宽松）：
 * 1. `description` 含成员 `role`（Leader 通常把职责写进 description）
 * 2. `description` 含成员 `name`
 * 3. 兜底：认领第一个 `pending`
 *
 * **宁可认错也不能不认**：认错会导致 @ 投错人，不认则完全投不出去。
 *
 * @returns 成员下标；没有 pending 成员时返回 -1
 */
export function pickPendingMemberIndex(
  members: readonly TeamMemberRecord[],
  description: string,
): number {
  const desc = description ?? '';
  let idx = members.findIndex((m) => m.state === 'pending' && m.role.length > 0 && desc.includes(m.role));
  if (idx < 0) {
    idx = members.findIndex((m) => m.state === 'pending' && m.name.length > 0 && desc.includes(m.name));
  }
  if (idx < 0) idx = members.findIndex((m) => m.state === 'pending');
  return idx;
}
