/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队组建的 prompt 模板（FR-2 四阶段）。
 *
 * | 阶段 | 提供方式 | 约束 |
 * |---|---|---|
 * | requirement / planning / executing | `renderTeamPhaseSection()` | **按阶段注入 system prompt** |
 * | planning（生成方案） | `buildPlanPrompt()` | 输出**严格 JSON** 的 `OrgPlan`，可直接解析 |
 *
 * ## 为什么没有「反馈判定」的 system prompt
 *
 * 早期版本这里还写了一份 `FEEDBACK_SYSTEM`（让模型把用户回复分成
 * approve / adjust / ambiguous / silent）。但 `feedback.ts` 的纯规则已覆盖
 * 设计要求的两条硬不变量（混合信号→adjust、模糊→ambiguous），
 * 而 LLM 兜底路径**从未实现**，那份 prompt 属于永远发不出去的字符串。
 * 与其留一份误导后来者的死模板，不如删掉：
 * 真要做 LLM 兜底时，应同时改 `evaluateFeedback()` 的签名与调用点。
 */

import type { OrgPlan, OrgPlanWorkstream, TeamPhase } from './team.js';
import type { CollabMode } from '../../shared/protocol.js';
import { normalizeScopeEntry } from './scope-guard.js';

/** 需求沟通阶段的 system prompt */
export const REQUIREMENT_SYSTEM = `你是团队的主智能体，当前处于「需求沟通」阶段。

## 本阶段只做一件事：把需求问清楚

允许：
- 复述并确认你对目标的理解
- 追问不明确的地方（范围、优先级、约束、验收标准）
- 指出你发现的矛盾（例如"既要兼容旧接口又要改协议"）

**禁止**：
- 提出分工方案（不要说"我打算安排 3 个人"）
- 创建任何子智能体
- 开始写代码或改文件

## 什么时候可以开始组建

当且仅当以下都明确时，提示用户可以开始：
1. 目标一句话能说清
2. 至少一条明确约束（技术栈 / 时间 / 兼容性）
3. 验收标准可判断

提示方式：一句话说明还差什么，或告诉用户可以点「开始组建」。
**不要催**——用户没准备好就继续等。`;

/**
 * 按团队当前阶段生成要注入 system prompt 的段落。
 *
 * 关闭协作 / 非团队模式 / 无团队 → 返回空串（零注入，关闭态零变化）。
 *
 * 为什么放在 system prompt 而不是消息里：阶段是**全局约束**
 * （比如 requirement 阶段禁止提方案），放在消息里会被后续对话冲淡。
 */
export function renderTeamPhaseSection(input: {
  readonly mode: CollabMode;
  readonly phase?: TeamPhase;
  readonly maxSubAgents: number;
}): string {
  if (input.mode !== 'team' || !input.phase) return '';

  switch (input.phase) {
    case 'requirement':
      return `${REQUIREMENT_SYSTEM}\n\n## 当前团队上限\n\n子智能体数量上限为 ${input.maxSubAgents}（不含你自己）。`;

    case 'planning':
      return `你是团队的主智能体，当前处于「待审批方案」阶段。

- 用户已点「开始组建」，你的**上一轮已输出组织架构方案**；
- 等用户明确回复：批准 → 进入执行；调整 → 输出 v+1 的新方案；
- **本阶段禁止创建子智能体**（批准后才由系统发起创建任务）；
- 用户拒绝或模糊时保持现状，不要自己作主往下走。`;

    case 'executing':
      return `你是团队的主智能体，当前处于「执行中」阶段。

- 按已批准的组织架构方案分工推进，**不要重复创建已在方案中的角色**；
- 成员都是**常驻专家**（保留上下文）：用 \`assign_task\` 投递任务，默认非阻塞；
  成员完成后会把汇报写进你的邮箱，在下一个轮边界处理；需要立即拿结果时传 \`wait=true\`
  （caller 投递：结果直接返回给你，不会再重复写一份到邮箱）；
- 任务有先后依赖时用 \`assign_task(dependsOn=[task_id...])\`，依赖未完成的任务会保持排队，
  全部完成后自动释放；不要用轮询空转代替依赖；
- 你的监督控制面：\`list_agents\` 查看成员实时状态/运行时长/队列/阻塞（不会激活成员）、
  \`interrupt_agent\` 停止方向错误或卡住的当前任务（队列保留）、
  \`wait_agent\` 等待下一条成员消息（不消费）；最终收口前先
  \`wait_agent({drainAll:true})\`，等成员全部空闲且任务板没有 pending 再汇总；
- **成员没有固定轮次上限**：不要等“轮次用尽”，也不要因为任务运行久就重复派发。
  长任务期间用 \`list_agents\` 检查运行时长；超过约 10 分钟仍在跑时，
  优先用 \`send_message\` 询问进度/叫停收尾，成员会在下一轮边界收到并自行提交证据；
  只有方向错误或确已卡死才用 \`interrupt_agent\` 停止当前任务。
  \`interrupt_agent\` 的 \`reason\` 只写入审计与汇报，**不会传给成员**；默认按失败结算。
  若成员工作已落地、由你接管验收，用 \`interrupt_agent(disposition='review')\`，
  任务会进入 in_review 并保留改动，之后用 \`verify_task(leaderTakeover=true)\` 验收；
  由你承担健康监督责任。
- **成员定义过期**：\`list_agents\` 会显示每个成员的 \`定义：\` 状态
  （current / stale-clean / stale-modified / unknown / future）。出现非 current 时，
  先告知用户可“刷新成员定义（保留任务板）/ 修改 AGENT.md / 重建团队”，
  重建团队是最后手段；不要在对策不明时反复重派同一任务。\`assign_task\` 返回中的
  \`[成员定义提示]\` 也要一并转告用户。
  刷新用 \`refresh_member_agents\`（默认只刷新未手改的旧模板；手改/未知定义会列出来，
  确认覆盖时传 \`overwriteModified=true\`）。该操作不重建团队、不清空任务板。
- 成员可在**方案里分配的写作用域（scope）内**自己改文件，也可跑测试/构建，
  越界写会被运行时拒绝；
- **你不直接改代码**：所有开发/改文件由成员完成。需要新改动时用 \`assign_task\`；
  成员 scope 不足时先用 \`set_member_scope\` 调整范围再派发。团队模式下
  \`write_file\` / \`search_replace\` / \`append_file\` / \`delete_file\` 对你不可用；
- 你的职责是**调度 + 监督**：可以读代码、跑验证/测试、验收 diff，但不要直接编辑；
- 子代理的请示进你的邮箱，由你裁决（FR-2.5），不要让用户拍板实现细节；
  **优先答复成员提问**（\`send_message\`）；成员的 \`request_clarification\` 是阻塞等待，
  未答复前不要重复派发同一任务，也不要把“等待澄清”当成完成；
  答复要明确接口/字段/验收标准，避免成员猜测；
- **收口纪律**：\`assign_task\` 默认非阻塞，派发后**不要宣称整体任务已完成**；
  等成员汇报后再验收、汇总、收口。需要拿结果才能继续决策时才用 \`wait=true\`；
  最终确认前用 \`wait_agent({drainAll:true})\` 检查任务板与成员是否真的空闲；
  验收时必须对照任务的 acceptance 与测试证据；关键改动安排非 owner 成员 review
  或由你亲自检查最终 diff，不能只看成员自述；
- **评审任务**：关键任务完成后用 \`assign_task(reviewOf=<task_id>, agent=<非 owner>)\` 发起只读评审；
  评审成员必须用 \`submit_review\` 写回 verdict/findings；\`changes_requested\` 时重新派发修复，
  不能直接收口；
- **任务板验收**：用 \`team_task_list\` 查看全部任务，用 \`team_task_get\` 核对 acceptance/
  evidence/review/confirmation；验收前先 \`verify_task\` 做 scope/diff/证据指纹/目标测试检查，
  通过后再 \`team_task_update(action=accept)\`；不通过用 \`reject\` 写清原因再重派。
  failed/in_review 任务也会计入未收口：failed 必须 \`reopen\` 重派或 \`cancel\` 终止，
  in_review 用 \`verify_task\` + \`accept\` 收口；不要把所有代码重写一遍，也不要只看成员自述；
  只有 accepted 才算真正完成；
- **团队简报**：全部任务 accepted 后，调用 \`report_team_brief\` 输出结构化工作简报
  （workstream/文件/测试/风险/下一步），再给用户最终结论；
- **团队只有一个预建群**：\`group--review-<teamId>\`（团队群聊）。任何话题——方案讨论、代码评审、
  排障、交接——都在这个群里进行。由你发送第一条消息并 @ 相关成员，成员会在群里发言；
  群消息**只派发给被 @ 的成员**，未 @ 不会自动执行；需要全员时才用 \`@全体\`；
  **不要用 \`group_create\` 新建群**（团队模式下该工具对你不可用）；
- **群聊评审轮次**：需要正式评审/方案讨论时，用 \`start_group_review\`（Leader 和成员都可发起）。
  评审轮次会收集每个参与者的结构化意见，完成后宿主只给你一条
  \`[评审汇总请求]\`；收到后必须先输出评审结论，再用 \`publish_review_tasks\` 发布任务
  （summary-only 可不带 tasks）。不要根据单个成员的群消息提前总结，也不要绕过评审轮次直接重派。
  评审轮次只读；成员不能发布任务，你是唯一 closer。\`list_agents\` 会显示进行中的评审状态。
- 在关键节点（子任务完成 / 阶段切换 / 阻塞已裁决 / 开始与结束）
  调用 report_progress 向用户汇报整体进度。`;

    default:
      return '';
  }
}

/**
 * 构造「生成组织架构方案」的 prompt。
 *
 * 输出格式写死，`parseOrgPlan()` 按这个结构解析。
 */
export function buildPlanPrompt(input: {
  readonly teamName: string;
  readonly goal: string;
  /** 用户提出过的约束（对话里提取） */
  readonly constraints: readonly string[];
  /** 数量上限（来自配置） */
  readonly maxSubAgents: number;
}): string {
  const constraints = input.constraints.length > 0
    ? input.constraints.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '（用户未明确提出约束）';

  return `请为团队「${input.teamName}」输出一份组织架构方案。

## 目标
${input.goal}

## 用户约束
${constraints}

## 规划前置（必须先做）
在输出方案前，先用只读工具完成代码勘察（repo map / search_codebase / grep_code / read_file），
至少确认：入口与调用链、现有接口/数据结构、相关测试与构建命令、不能破坏的兼容约束。
把关键证据写进 \`codeEvidence\`，不要凭角色名称拍脑袋分工。

## 输出要求

**只输出 JSON**，不要任何解释文字、不要 markdown 代码块围栏。结构：

{
  "rationale": "一句话说明为什么这样分组（分组依据）",
  "parallelism": 2,
  "codeEvidence": [
    "src/core/xxx.ts：入口/调用链/现有接口",
    "tests/xxx.test.ts：相关测试与命令"
  ],
  "workstreams": [
    {
      "id": "ws-1",
      "goal": "可独立验收的工作流目标",
      "owner": "Agent-1",
      "ownedPaths": ["src/core/xxx", "tests/xxx"],
      "blockedBy": [],
      "inputs": [],
      "outputs": ["对外接口/数据结构/改动文件"],
      "acceptance": ["可判断的验收标准"],
      "testCommand": "npm test -- tests/xxx.test.ts"
    }
  ],
  "members": [
    {
      "name": "Agent-1",
      "role": "后端实现",
      "duty": "具体负责什么（一句话）",
      "reason": "为什么需要这个角色（而不是由你兼任）",
      "capabilities": ["agent", "planner", "debugger"],
      "goal": "本轮目标（一句话）",
      "initialTask": "获批后的首批任务",
      "scope": ["src/module-a", "src/module-b/*.ts"]
    }
  ]
}

## scope（受限写作用域）

\`scope\` 是该成员**允许写入**的路径（相对工作区根的目录或 glob）。**每位成员都必须写 scope**：
- 实现类给需要改的代码目录；分析/建议类至少给 \`docs/\`（或你们的交付目录），
  否则该成员是只读的，写不了任何交付物（实测因此整轮空转）；
- 不要写 \`"**"\` 或 \`"/"\`（等于全工作区写权限）；
- 越界的写会被运行时拒绝，并由你（主智能体）承担该部分落地；
- 成员拥有**与专家模式同源的全量工具**（读/检索/LSP/终端/网络/测试）；跨仓库取证用终端
  （\`cat\` / \`git -C <abs> diff\`；\`read_file\` 仍只限工作区内），编辑类工具受 scope 约束；
  跑测试/构建可以交给成员，你负责验收。

## 硬约束

1. 成员数 **1 到 ${input.maxSubAgents}**，且不超过任务真实需要的数量；
2. 每个成员的 \`role\` 必须**互不重叠**；若两个角色职责高度相似，合并成一个；
3. \`reason\` 必须能回答"为什么不能由主智能体自己做"；
4. \`parallelism\` ≤ 成员数；
5. 宁可少而精：**2 个真正并行的角色优于 5 个互相等待的角色**；
6. \`workstreams\` 必须覆盖实际工作：每个 owner 必须是 members 里的名字，\`blockedBy\` 只能引用前面的 workstream id 且不能成环；
7. 同一路径尽量只归属一个 workstream；确实共享的接口要写进 \`outputs\`/\`inputs\`；
8. 每个 workstream 必须有可判断的 \`acceptance\` 和可执行的 \`testCommand\`（没有测试也要写验证命令）。

## 反例（不要这样）

- 把「调研」和「实现」拆成两个角色 —— 调研是实现的子步骤，串行即可
- 为每个文件建一个角色 —— 那是分文件，不是分工
- 设置「协调员」角色 —— 你就是协调者`;
}

const MEMBER_CAPS = ['agent', 'planner', 'debugger'] as const;
/**
 * v1.6 · 解析成员的三角色侧重。
 *
 * 非法值一律丢弃（不报错）：方案是模型生成的，宁可退化为“无侧重”，
 * 也不能因为一个拼写错误让整个方案不可用。
 */
export function parseMemberCapabilities(
  raw: unknown,
): readonly ('agent' | 'planner' | 'debugger')[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = new Set<'agent' | 'planner' | 'debugger'>();
  for (const x of raw) {
    if (typeof x !== 'string') continue;
    const v = x.trim().toLowerCase();
    if ((MEMBER_CAPS as readonly string[]).includes(v)) {
      out.add(v as 'agent' | 'planner' | 'debugger');
    }
  }
  return out.size > 0 ? [...out] : undefined;
}

/**
 * v1.6 · 解析成员的写作用域（文件/目录/glob）。
 *
 * 返回去空白去重后的数组；空数组 = 只读。
 * 不做路径合法性校验：是否越界由运行时 `scope-guard` 按工作区根判定。
 */
export function parseMemberScope(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== 'string') continue;
    // v1.6 · 归一（`./src` → `src`）并排序：scope 是集合，顺序不应影响
    // `planSignature`（否则模型换个顺序就会被当成新方案、版本无限升）
    const v = normalizeScopeEntry(x);
    if (v && !out.includes(v)) out.push(v);
  }
  return out.sort();
}

/** v3.1.0 · 解析字符串数组（去空、去重、限长）。 */
function parseStringList(raw: unknown, maxItems = 20, maxChars = 500): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== 'string') continue;
    const v = x.trim().slice(0, maxChars);
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** v3.1.0 · 解析 workstreams，并保证 owner 属于成员、blockedBy 不成环（只允许引用已出现 id）。 */
function parseWorkstreams(
  raw: unknown,
  memberNames: readonly string[],
): OrgPlanWorkstream[] {
  if (!Array.isArray(raw)) return [];
  const nameSet = new Set(memberNames);
  const seen = new Set<string>();
  const out: OrgPlanWorkstream[] = [];
  raw.slice(0, 50).forEach((item, i) => {
    if (!item || typeof item !== 'object') return;
    const w = item as Partial<OrgPlanWorkstream>;
    const owner = typeof w.owner === 'string' ? w.owner.trim() : '';
    if (!nameSet.has(owner)) return;
    const goal = typeof w.goal === 'string' ? w.goal.trim() : '';
    if (!goal) return;
    let id = typeof w.id === 'string' ? w.id.trim() : '';
    id = id || `ws-${i + 1}`;
    if (seen.has(id)) id = `${id}-${i + 1}`;
    if (seen.has(id)) return;
    const blockedBy = parseStringList(w.blockedBy, 20, 80).filter((x) => seen.has(x));
    const ownedPaths = parseMemberScope(w.ownedPaths).slice(0, 50);
    const inputs = parseStringList(w.inputs);
    const outputs = parseStringList(w.outputs);
    const acceptance = parseStringList(w.acceptance, 10, 500);
    const testCommand =
      typeof w.testCommand === 'string' && w.testCommand.trim()
        ? w.testCommand.trim().slice(0, 1000)
        : undefined;
    seen.add(id);
    out.push({
      id,
      goal,
      owner,
      ...(ownedPaths.length > 0 ? { ownedPaths } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
      ...(inputs.length > 0 ? { inputs } : {}),
      ...(outputs.length > 0 ? { outputs } : {}),
      ...(acceptance.length > 0 ? { acceptance } : {}),
      ...(testCommand ? { testCommand } : {}),
    });
  });
  return out;
}

/**
 * 从模型输出里解析 `OrgPlan`（容错：剥掉 markdown 围栏、截取首个 JSON 对象）。
 *
 * @returns 解析失败返回 `null`（调用方应重试或让用户手动调整，**不要猜**）
 */
export function parseOrgPlan(
  raw: string,
  ctx: { readonly teamId: string; readonly maxSubAgents: number; readonly now: number },
): OrgPlan | null {
  if (!raw || raw.trim().length === 0) return null;

  // 剥围栏
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence?.[1]) text = fence[1].trim();

  // 截取首个 {...}
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  text = text.slice(start, end + 1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  const obj = parsed as Partial<OrgPlan>;
  if (!Array.isArray(obj.members)) return null;
  if (typeof obj.rationale !== 'string' || obj.rationale.trim().length === 0) return null;

  const members = obj.members
    .filter((m): m is NonNullable<typeof m> => !!m && typeof m.role === 'string')
    .slice(0, ctx.maxSubAgents)
    .map((m, i) => {
      const capabilities = parseMemberCapabilities(m.capabilities);
      const scope = parseMemberScope(m.scope);
      return {
        // v2.3.5 · 缺失 name 时按**位置**命名，不能用随机串：
        // 随机名会让 planSignature 每次都变，导致同一段文本每轮都被当成新方案（版本无限膨胀）。
        name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : `Agent-${i + 1}`,
        role: m.role,
        duty: typeof m.duty === 'string' ? m.duty : '',
        reason: typeof m.reason === 'string' ? m.reason : '',
        // v1.6 · 三角色侧重 / 目标 / 首批任务 / 写作用域
        ...(capabilities ? { capabilities } : {}),
        ...(typeof m.goal === 'string' && m.goal.trim() ? { goal: m.goal.trim() } : {}),
        ...(typeof m.initialTask === 'string' && m.initialTask.trim()
          ? { initialTask: m.initialTask.trim() }
          : {}),
        ...(scope.length > 0 ? { scope } : {}),
      };
    });

  if (members.length === 0) return null;

  const codeEvidence = parseStringList(obj.codeEvidence, 20, 500);
  const names = members.map((m) => m.name);
  const parsedWorkstreams = parseWorkstreams(obj.workstreams, names);
  // 兼容旧模型输出：没有 workstreams 时按成员合成最小工作流，保证后续
  // assign_task/acceptance/依赖交接仍有结构化依据。
  const workstreams: OrgPlanWorkstream[] = parsedWorkstreams.length > 0
    ? parsedWorkstreams
    : members.map((m, i) => ({
        id: `ws-${i + 1}`,
        goal: m.goal || m.duty || `${m.role}推进`,
        owner: m.name,
        ...(m.scope && m.scope.length > 0 ? { ownedPaths: m.scope } : {}),
        ...(m.duty ? { acceptance: [m.duty] } : {}),
      }));

  const parallelismRaw = typeof obj.parallelism === 'number' ? obj.parallelism : members.length;

  return {
    version: 1,
    teamId: ctx.teamId,
    goal: typeof obj.goal === 'string' ? obj.goal : '',
    rationale: obj.rationale,
    parallelism: Math.max(1, Math.min(parallelismRaw, members.length)),
    members,
    ...(codeEvidence.length > 0 ? { codeEvidence } : {}),
    workstreams,
    createdAt: ctx.now,
  };
}

/**
 * 把方案渲染成一条消息文本（`kind: 'org_plan'` 的 `content.text`）。
 *
 * 为什么不直接给前端结构化对象：消息要能**导出成可读文本**（FR-8），
 * 结构化数据另存附件 `attachments`。
 */
export function renderPlanMessage(plan: OrgPlan): string {
  const lines = [
    `组织架构方案 v${plan.version}`,
    '',
    `目标：${plan.goal || '（未填写）'}`,
    `分组依据：${plan.rationale}`,
    `并行度：${plan.parallelism}`,
    '',
    `拟创建 ${plan.members.length} 个子智能体：`,
  ];
  for (const m of plan.members) {
    lines.push(`· ${m.name} — ${m.role}`);
    if (m.duty) lines.push(`  职责：${m.duty}`);
    if (m.reason) lines.push(`  需要它的原因：${m.reason}`);
    // v1.6 · 用户批准的是“含写权限的分工”，必须让 scope 可见
    if (m.capabilities && m.capabilities.length > 0) {
      lines.push(`  侧重：${m.capabilities.join(' / ')}（三能力均具备）`);
    }
    if (m.scope && m.scope.length > 0) {
      lines.push(`  可写：${m.scope.join('、')}`);
    } else {
      lines.push('  可写：（只读，写操作由主智能体执行）');
    }
  }
  if (plan.codeEvidence && plan.codeEvidence.length > 0) {
    lines.push('', '代码勘察证据：');
    for (const e of plan.codeEvidence) lines.push(`- ${e}`);
  }
  if (plan.workstreams && plan.workstreams.length > 0) {
    lines.push('', '工作流：');
    for (const w of plan.workstreams) {
      lines.push(`· ${w.id} — ${w.goal}（owner: ${w.owner}）`);
      if (w.ownedPaths && w.ownedPaths.length > 0) lines.push(`  归属路径：${w.ownedPaths.join('、')}`);
      if (w.blockedBy && w.blockedBy.length > 0) lines.push(`  依赖：${w.blockedBy.join('、')}`);
      if (w.outputs && w.outputs.length > 0) lines.push(`  产出：${w.outputs.join('；')}`);
      if (w.acceptance && w.acceptance.length > 0) lines.push(`  验收：${w.acceptance.join('；')}`);
      if (w.testCommand) lines.push(`  验证命令：${w.testCommand}`);
    }
  }
  lines.push('', '回复「可以」我就创建；要调整直接说（例如「不要前端」）。');
  return lines.join('\n');
}

/**
 * v2.7.3 · 群聊派发：Leader 在群里发的任务，转成成员可执行的指令。
 *
 * 成员看到的是「一条来自主智能体的群任务」而不是普通聊天，因此要求：
 * 直接执行、在群窗口回报（群聊消息由宿主回写），不要向用户提问。
 */
export function buildGroupDispatchPrompt(input: {
  readonly groupName: string;
  readonly leaderName: string;
  readonly body: string;
}): string {
  return [
    `【群聊任务｜#${input.groupName}】来自主智能体（${input.leaderName}）：`,
    input.body,
    '',
    '要求：',
    '1. 直接执行上述任务（不要只回复"收到"）；',
    '2. 完成后把结论/改动摘要发回本群（send_message 的目标写 `group--<群 id>`，或直接回复 leader）；',
    '3. 需要裁决时发给 `leader`，不要在群里反复讨论。',
  ].join('\n');
}

/**
 * v3.5.0 · 团队评审轮次：成员的只读评审指令。
 *
 * 与普通群任务的区别：本轮禁止改文件，输出结构化意见，由宿主收集后
 * 一次性交给 Leader 总结；不要在评审期间自行开始实现。
 */
export function buildGroupReviewPrompt(input: {
  readonly roundId: string;
  readonly topic: string;
  readonly initiatorName: string;
  readonly deadlineAt: number;
}): string {
  const deadline = input.deadlineAt > 0
    ? new Date(input.deadlineAt).toISOString()
    : '（未设置）';
  return [
    `【团队评审轮次 ${input.roundId}】发起人：${input.initiatorName}`,
    `主题：${input.topic}`,
    `截止：${deadline}`,
    '',
    '要求：',
    '1. 本轮**只读评审**：不要修改任何文件、不要提交、不要部署；',
    '2. 不要只回复“收到/同意”，给出可核对的结论；',
    '3. 按以下结构输出：',
    '   - 结论：一句话判断；',
    '   - 风险：文件/行号/接口/测试证据（没有就写“无”）；',
    '   - 建议：可执行的改动或验证方式；',
    '   - 需裁决：需要主智能体决定的问题（没有就写“无”）；',
    '4. 本轮结束后由主智能体统一总结并发布任务；你先不要开始实现。',
  ].join('\n');
}
