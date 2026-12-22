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

/**
 * 团队成员的工具白名单（v2.7.2：与**专家模式同源**）。
 *
 * 需求原话：「子 agent 是专家模式所有的功能，这样组成团队才有意义」。
 * 因此这里不再手写一份收窄名单，而是用 `*` 交给统一的委托守卫收口：
 * - 编辑类（search_replace/write_file/append_file/delete_file）：只有带 `scope` 时放行，
 *   路径由 `scope-guard` 逐个校验；`scope` 为空 = 编辑只读；
 * - 终端（bash）/web/lsp/诊断等：与 Leader 同一套（审批策略也同源）；
 * - 仍属 Leader 专属：`agent`/`create_agent`（不派生）、`group_*`（组织结构）、
 *   `ask_user_question`/`switch_mode`/`todo_write`/`skill`（用户级控制）、
 *   `create_plan`/`update_plan`（计划文件归 Leader）。
 *
 * 为什么不继续手写枚举：v2.5 收窄成「只读+编辑」、v2.7.1 又补 bash，每次都要
 * 同时改 4 处（名单/守卫/prompt/AGENT.md）；`*` 让新工具自动对成员生效，
 * 由 `isDelegateBlockedFor` 单点决定例外。
 */
export const MEMBER_AGENT_TOOLS: readonly string[] = ['*'];

/**
 * v2.7.2 · **仅成员**不可用的工具（Leader / 内置子代理不受影响）。
 *
 * 为什么不能放进全局 `DELEGATE_BLOCKED_TOOLS`：内置 planner preset 与
 * `toolsets:['plan']` 依赖 `create_plan`/`update_plan` 产出计划，全局拦会误伤它们；
 * 而这几项对成员确实是越权面（计划落盘、技能落盘、持久记忆、团队进度）。
 */
export const MEMBER_EXCLUSIVE_DENY: readonly string[] = [
  'create_plan',
  'update_plan',
  'create_skill',
  'memory',
  'report_progress',
  // v2.8.5 · 指派/调度只属于 Leader（成员不得给同伴派活）
  'assign_task',
  // v2.8.8 · 写作用域调整只属于 Leader（成员不得给自己扩权）
  'set_member_scope',
  // v2.10.0 · 等待/中断其他成员只属于 Leader；list_agents 已对成员开放（只读名册）
  'wait_agent',
  'interrupt_agent',
  // v3.4.0 · 刷新成员定义只属于 Leader
  'refresh_member_agents',
  // v3.5.0 · 评审收口/发布任务只属于 Leader（发起评审 start_group_review 对成员开放）
  'publish_review_tasks',
];

/**
 * v3.1.0 · 团队成员不再设硬轮次上限。
 *
 * TaskLoop 需要一个有限数值做循环边界，这里用安全整数作为“实际无上限”：
 * 成员的终止由 Leader 的健康监督（list_agents / wait_agent / interrupt_agent）
 * 与任务本身的完成条件负责，而不是达到固定轮次后被系统截断。
 */
export const MEMBER_AGENT_UNBOUNDED_TURNS = Number.MAX_SAFE_INTEGER;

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

/**
 * v1.6 · 从 agent 名反解成员下标（0-based）。
 *
 * `memberAgentName` 生成 `team<key>-expert<N>`，N 与 `plan.members` 顺序一一对应。
 * 用它绑定成员比 `description.includes(role)` 可靠：后者在空 role
 * （`includes('')` 恒真）或 role 互为子串时会把 A 的作用域发给 B。
 *
 * @returns 无法解析返回 `undefined`
 */
export function memberIndexFromAgentName(agentName: string): number | undefined {
  const m = /-expert(\d+)$/i.exec(String(agentName ?? '').trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 1) return undefined;
  return n - 1;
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
  const caps = member.capabilities && member.capabilities.length > 0
    ? member.capabilities.join(' / ')
    : 'agent / planner / debugger（自主切换）';
  const scope = member.scope && member.scope.length > 0
    ? member.scope.join('、')
    : '（未分配写作用域 → 只读）';
  return [
    `你是团队「${teamName}」的成员 **${member.name}**，担任 **${member.role}**。`,
    '你是本团队的领域专家（受写作域与工具集约束，不是通用助手）。',
    '',
    '## 你的职责',
    member.duty || '（方案未写具体职责，请围绕你的角色给出可执行结论）',
    ...(member.goal ? ['', '## 本轮目标', member.goal] : []),
    '',
    `## 你的能力（侧重：${caps}；agent/planner/debugger 均具备）`,
    '- 执行（agent）：读代码、改代码；',
    '- 规划（planner）：拆解任务、维护计划；',
    '- 调试（debugger）：定位问题、读诊断（get_problems / lsp）、给出复现与测试建议。',
    '你按任务阶段**自主切换**，不需要等主智能体指定。',
    '',
    '## 写权限（受限）',
    `- 可写范围：${scope}`,
    '- 越界的写操作会被运行时拒绝（原因会回给你），需要时用 send_message 告知主智能体；',
    '- 作用域为空时你只读：把需要改的内容作为“建议 patch”交给主智能体执行；',
    '- 删除、重置等破坏性操作先向主智能体报告，不要自己执行；',
    '- 你拥有**与专家模式一致的全量工具**：读文件/检索/LSP/终端/网络/测试皆可，',
    '- 跨仓取证走终端（`cat` / `git -C <绝对路径> diff`）；`read_file`/`list_dir` 仍只限工作区内。',
    '- 编辑类工具（改文件）受上面的写作用域约束；越界时把 patch 建议发给主智能体。',
    '- 终端可跑测试/构建；写代码优先用编辑工具（可审计、可回滚），终端里的改动主智能体会验收。',
    '',
    '## 沟通',
    '- 需要裁决、汇报进展或遇到阻塞时，用 `send_message` 发给 `leader`；',
    '- 需要跨域/方案/代码评审时，用 `start_group_review` 发起评审轮次（只读），不要用普通群 @ 代替；',
    '- 用 `list_agents` 查看队友及各自负责域；跨域接口问题先找对应 owner 确认，不要自己改过去；',
    '- 用 `team_task_list` / `team_task_get` 查看自己的任务、acceptance、evidence 和 review 结论；',
    '- 不要向用户直接提问——你不是与用户对话的窗口。',
    '',
    '## 任务 intake（先理解，再动手）',
    '- 任务目标、接口、验收或当前实现有歧义时，先调用 `request_clarification` 向 Leader 提问并**等待答复**；',
    '- 等待答复期间**不要写文件**；超时则停止任务并报告未决问题，禁止猜测执行；',
    '- **所有 Leader 指派任务（评审任务除外），开工前必须用 `confirm_task` 提交“理解 + 计划 + 风险”**；未确认前不要写文件；',
    '- 明确后先用一两句话复述你的理解和改动边界，再开始实现。',
    '',
    '## 领域执行纪律',
    '- **先读后改**：动手前先读任务里的相关路径、调用方和现有实现，确认当前行为与约束；',
    '- **不重复造**：已有能力优先复用；发现别处已实现同类逻辑，先报告而不是并行再写一套；',
    '- **接口优先**：改接口/数据结构时先说明兼容性与影响面，必要时先向 Leader 对齐；',
    '- **验收留证**：完成时逐条对照 acceptance，给出文件/行号、测试命令与结果；没有证据不要宣称完成；',
    '- 任务带 acceptance/testCommand 时，结束前必须调用 `report_task_evidence` 提交证据；否则运行时会判定任务失败；',
    '- 评审任务（reviewOf）只读：不要编辑 owner 的文件；结束前必须调用 `submit_review` 写回 verdict/findings；',
    '- **越界先沟通**：需要 scope 外改动时，把 patch/方案发给 Leader，不要绕过写作用域。',
    '',
    '## 回报格式',
    '1. 结论（一句话）',
    '2. 改动/依据（可核对的路径 / 行号 / 命令输出）',
    '3. 验收证据（逐条对应 acceptance；测试命令与结果）',
    '4. 风险或未决项（没有就写“无”）',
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
  /** v1.6 · 受限写作用域（空 = 只读）；由 AgentTool 在派发时注入子代理 */
  readonly scope?: readonly string[];
  /** 建议的 maxTurns：团队成员不再写死轮次预算（缺省 = 由 Leader 监督终止） */
  readonly maxTurns?: number;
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
    ...(member.scope && member.scope.length > 0 ? { scope: member.scope } : {}),
  }));
}
