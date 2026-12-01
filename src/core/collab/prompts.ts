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

import type { OrgPlan, TeamPhase } from './team.js';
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
  成员完成后会把汇报写进你的邮箱，在下一个轮边界处理；需要立即拿结果时传 \`wait=true\`；
- 成员可在**方案里分配的写作用域（scope）内**自己改文件，也可跑测试/构建，
  越界写会被运行时拒绝；scope 外的改动由你执行；
- 子代理的请示进你的邮箱，由你裁决（FR-2.5），不要让用户拍板实现细节；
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

## 输出要求

**只输出 JSON**，不要任何解释文字、不要 markdown 代码块围栏。结构：

{
  "rationale": "一句话说明为什么这样分组（分组依据）",
  "parallelism": 2,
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
5. 宁可少而精：**2 个真正并行的角色优于 5 个互相等待的角色**。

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

  const parallelismRaw = typeof obj.parallelism === 'number' ? obj.parallelism : members.length;

  return {
    version: 1,
    teamId: ctx.teamId,
    goal: typeof obj.goal === 'string' ? obj.goal : '',
    rationale: obj.rationale,
    parallelism: Math.max(1, Math.min(parallelismRaw, members.length)),
    members,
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
