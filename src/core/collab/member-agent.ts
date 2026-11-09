/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队成员 → 专属子代理定义（v2.3.7）
 *
 * ## 为什么需要
 *
 * 旧实现用同一个内置 `Research` 类型派发**所有**成员，成员差异只体现在 prompt 文本里。
 * 用户看到的就是“一堆通用子代理”，而不是方案里那四个有名字、有职责的专家。
 *
 * 设计允许这样做：`Agent` 工具的 `subagent_type` 接受
 * `.devseeker/agents/<name>/AGENT.md` 定义的自定义 agent
 * （见 `src/core/agents/loader.ts`），而团队成员的 role/duty 正好是它的
 * `description` + `system_prompt`。
 *
 * ## 边界（不改设计）
 *
 * 子代理**仍然不是独立 TaskLoop**（设计要求：单 loop、写操作 Leader 独占、
 * `Thread 的 agent 不占 maxConcurrent`）。这里只解决“身份与职责”，
 * 不改变调度模型。
 */

import type { OrgPlan, OrgPlanMember } from './team.js';

/** 成员用到的只读工具白名单（团队模式下写操作由 Leader 独占） */
export const MEMBER_AGENT_TOOLS: readonly string[] = [
  'read_file',
  'list_dir',
  'search_codebase',
  'search_knowledge',
  'get_repo_map',
  'grep_code',
  'fetch_content',
  'read_url',
];

/**
 * 生成稳定的 agent 名（同时是 `.devseeker/agents/<name>/` 目录名）。
 *
 * 为什么不用成员名直译：成员名多为中文（“门禁与迁移治理”），
 * `slugifyAgentName` 会得到空串。所以按“团队序号 + 成员序号”生成 ASCII 名，
 * 保证：① 多次批准得到同一个名字（幂等）；② 不撞内置类型（research/verify…）。
 */
export function memberAgentName(teamKey: string | number, memberIndex: number): string {
  const idx = Math.max(1, Math.floor(memberIndex));
  if (typeof teamKey === 'number') {
    return `team${Math.max(1, Math.floor(teamKey))}-expert${idx}`;
  }
  // v2.3.10 · 用 teamId 派生稳定短键：重启/增删团队都不会变，删团队时才能反算目录名
  const key = teamKey.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(-6) || '1';
  return `team${key}-expert${idx}`;
}

/**
 * v2.3.11 · 是否为 v2.3.7~v2.3.9 时期的旧命名（`team1-expert1` 这类纯数字短键）。
 *
 * 为什么要能区分：那些目录在改名后不会被新前缀的清理命中，会永久残留；
 * 更糟的是它们仍在 agent 注册表里，Leader 沿用它历史里见过的旧 `subagent_type`
 * 会静默派发到职责过期的专家。物化时按这个判据做一次性清扫。
 */
export function isLegacyMemberAgentName(name: string): boolean {
  return /^team\d{1,2}-expert\d+$/.test(name);
}

/** 该成员作为子代理的一句话描述（Agent 工具的选择依据） */
export function memberAgentDescription(teamName: string, member: OrgPlanMember): string {
  return `[${teamName}] ${member.name} —— ${member.role}：${member.duty}`;
}

/**
 * 成员专属 systemPrompt。
 *
 * 要点：
 * - 明确“你是团队里的 X，不是通用助手”；
 * - 写清职责边界与交付物；
 * - 明确只读约束：不要试图改文件，改由 Leader 执行；
 * - 要求回报格式，便于 Leader 汇总。
 */
export function memberAgentSystemPrompt(input: {
  readonly teamName: string;
  readonly member: OrgPlanMember;
}): string {
  const { teamName, member } = input;
  return [
    `你是团队「${teamName}」的成员 **${member.name}**，担任 **${member.role}**。`,
    '',
    '## 你的职责',
    member.duty || '（方案未写具体职责，请围绕你的角色给出可执行结论）',
    '',
    '## 工作方式',
    '- 只做与职责相关的事，不要越界去改别的成员的领域；',
    '- 你只有只读工具：不要尝试修改工作区（写操作由主智能体独占执行）；',
    '- 结论优先：先说结论，再给依据（文件路径 / 行号 / 命令输出）；',
    '- 发现阻塞或需要决策时，把「问题 + 你倾向的方案 + 备选」一次写清；',
    '- 不要向用户直接提问——你不是与用户对话的窗口，把问题交回主智能体。',
    '',
    '## 回报格式',
    '1. 结论（一句话）',
    '2. 依据（可核对的路径/证据）',
    '3. 风险或未决项（没有就写“无”）',
  ].join('\n');
}

/**
 * 把一个方案渲染成“成员 → 专属 agent 定义”列表。
 *
 * 纯函数：不碰文件系统，便于单测；写盘由调用方负责。
 */
export interface MemberAgentSpec {
  readonly agentName: string;
  readonly member: OrgPlanMember;
  readonly description: string;
  readonly systemPrompt: string;
  readonly tools: readonly string[];
  /** 建议的 maxTurns：给复杂角色多一点轮次，但不无限 */
  readonly maxTurns: number;
}

export function buildMemberAgentSpecs(
  plan: Pick<OrgPlan, 'members'>,
  teamName: string,
  /**
   * 团队标识（建议直接传 teamId）；v2.3.9 修掉硬编码 1，v2.3.10 改为 teamId 派生：
   * 会话内增删团队都不会重命名，删团队时也能反算目录。
   */
  teamKey: string | number = 1,
): MemberAgentSpec[] {
  return plan.members.map((member, i) => ({
    agentName: memberAgentName(teamKey, i + 1),
    member,
    description: memberAgentDescription(teamName, member),
    systemPrompt: memberAgentSystemPrompt({ teamName, member }),
    tools: MEMBER_AGENT_TOOLS,
    maxTurns: 20,
  }));
}
