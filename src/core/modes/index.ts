/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Mode Scheduler —— 四模式定义 + 白名单 + 状态机
 *
 * 来源：DESIGN §M7.1–§M7.3
 *
 * 职责：
 * 1. 定义四种 Mode（Agent / Plan / Debug / Ask）及其可用工具集
 * 2. 提供工具白名单判定函数（按 safetyLevel + 特殊工具名）
 * 3. 维护 ModeState（current / history / planDoc）+ 切换方法
 *
 * 注意：
 * - Mode 只影响工具可用性 + system prompt 提示段；具体工具执行仍走 ToolRunner
 * - Agent 是默认态；其他模式完成任务后 UI 应提示回到 Agent
 */

import type { ITool, ToolResult } from '../tools/types.js';

/** 四种工作模式 */
export type Mode = 'agent' | 'plan' | 'debug' | 'ask';

export const ALL_MODES: readonly Mode[] = ['agent', 'plan', 'debug', 'ask'] as const;

export const DEFAULT_MODE: Mode = 'agent';

/** Mode 的用户可见元信息 */
export interface ModeInfo {
  id: Mode;
  label: string;
  description: string;
}

export const MODE_INFO: Record<Mode, ModeInfo> = {
  agent: {
    id: 'agent',
    label: '智能体',
    description: '全能模式：可自主读写文件、执行命令、派发子代理，完成编码任务。',
  },
  plan: {
    id: 'plan',
    label: '规划师',
    description: '规划模式：只读调研 + 方案设计，产出计划文档供审批后再实施。',
  },
  debug: {
    id: 'debug',
    label: '调试专家',
    description: '诊断模式：循证排障五步法（复现→取证→定位→修复→验证）。',
  },
  ask: {
    id: 'ask',
    label: '智能问答',
    description: '问答模式：只读检索，只答不改，零代码变更风险。',
  },
};

/**
 * 仅 Plan 模式允许的额外工具白名单。
 * - `create_plan` / `update_plan`：Plan 模式的核心产出工具（W6b2）。
 *
 * 注意：`ask_user_question` 不在此名单里——它由 ITool.interactive 标记统一放行（见下）。
 * 交互类工具的可用性属于工具自身的语义，不应再用每个模式一张硬编码名单叙述一次，
 * 否则名单与标记会分裂成两套真相。
 */
const PLAN_EXTRA_ALLOW_TOOLS = new Set<string>([
  'create_plan',
  'update_plan',
]);

/**
 * 跨所有受限模式都允许的工具（目前仅 switch_mode，供 Agent 侧主动请求切 Plan）。
 * 注意：switch_mode 本身在 Plan 里没必要出现（已经是 Plan），故单独控制。
 */
const MODE_META_TOOLS = new Set<string>(['switch_mode']);

/**
 * 工具档位（M2）。
 *
 * - `core`：只暴露高频且不可替代的工具（≈26 个），降低工具选择噪声；
 *   实测 43 个工具常驻时，模型会反复在 `goto_definition` / `lsp` /
 *   `find_references` 这些功能重叠的入口之间犹豫。
 * - `full`：保持历史行为（全量暴露），用于 A/B 与一键回滚。
 *
 * 默认值由 `devSeeker.tools.profile` 控制（默认 `core`）。
 * 注意：本函数的 `profile` 参数默认 `full`（保持向后兼容），
 * 产品默认 `core` 由调用方（panel）传入。
 */
export type ToolsetProfile = 'core' | 'full';

/**
 * core 档位的工具白名单（单一事实源）。
 *
 * 选取标准：
 * - 缺失就无法完成一次完整“读-改-验”闭环的工具；
 * - 每个能力只留一个入口（聚合 `lsp` 取代 6 个独立 LSP 工具）；
 * - 团队调度工具不在此列（见 TEAM_SCHEDULE_TOOLS，按协作模式动态暴露）。
 */
export const CORE_TOOLS: ReadonlySet<string> = new Set<string>([
  // 文件读写与目录
  'read_file',
  'write_file',
  'append_file',
  'search_replace',
  'apply_patch',
  'list_dir',
  // 检索
  'grep_code',
  'search_codebase',
  'lsp',
  'fetch_rules',
  // 联网（L0 web-research 模块会教模型用这三件，缺一件就会白丢一轮）
  'search_web',
  'fetch_content',
  'read_url',
  // 执行与诊断
  'bash',
  'get_terminal_output',
  'get_problems',
  'trace_error',
  // 安全（M7-5 · L0 security-discipline 要求交接前必用，必须在档位内）
  'security_scan',
  // 规划与委派
  'todo_write',
  'Agent',
  'skill',
  // 运行时验证（MM-3）· 唯一入口是聚合 `browser`：core 档位不暴露 7 个
  // `browser_*` 单用途工具（每份 schema 都要占 tool 定义预算，且模型要在 7 个名字里选）。
  // 它的静态 safetyLevel 是 external（最严），写类 operation 仍会走审批门。
  'browser',
  // 记忆
  'update_memory',
  'search_memory',
  // 大仓库理解：代码骨架下钻 + 知识库检索
  'get_repo_map',
  'search_knowledge',
]);

/**
 * 团队调度/任务板工具（18 个，含 Leader 专用的 scope 调整与进度汇报）。
 *
 * 只在协作开启且处于 team 模式时暴露；协作关闭或 qa/expert 模式下不应常驻
 * tool schema，否则默认 core 档位会被团队工具撑大并制造选择噪声。
 * 由 isToolAllowedInMode 统一判定（Panel 的 toolFilter 与 L1 toolContracts 共用）。
 */
export const TEAM_SCHEDULE_TOOLS: ReadonlySet<string> = new Set<string>([
  'assign_task',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'request_clarification',
  'confirm_task',
  'report_task_evidence',
  'submit_review',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'verify_task',
  'refresh_member_agents',
  'start_group_review',
  'publish_review_tasks',
  'report_team_brief',
  'set_member_scope',
  'report_progress',
]);

/** 工具可用性的可选上下文（由 Panel 按当前协作模式注入）。 */
export interface ModeToolGateOptions {
  /**
   * 协作模式下，Plan 内的 `switch_mode` 是否放行（用于直接切回 agent，无需审批）。
   *
   * 背景（FR-1.4）：协作模式开启时 Composer 只展示 qa/expert/team，不再提供
   * 四模式选择器；若 Plan 没有出口，模型和用户都会卡在只读状态。
   * 调用方须排除 `qa`：它的内部模式是 `ask`（只读），放行 agent 会绕过只读承诺。
   */
  collabPlanReturn?: boolean;
  /** 协作总开关；未传按关闭处理（团队调度工具默认不暴露）。 */
  collabEnabled?: boolean;
  /** 当前协作模式；仅 team 模式暴露团队调度工具。 */
  collabMode?: 'qa' | 'expert' | 'team';
}

/**
 * 判断一个工具在当前 mode 下是否可用。
 *
 * 规则：
 * - 交互类工具（ITool.interactive）：Agent / Debug / Plan 放行，Ask 不放行
 * - 团队调度工具：仅 collabEnabled + collabMode='team' 且非 Ask 放行
 * - Plan 专属工具（create_plan/update_plan）：仅 Plan 放行（不随档位豁免）
 * - Agent / Debug：core 档位内全开，full 档位全开
 * - Plan：safetyLevel === 'read_only' || 'network'
 * - Ask：safetyLevel === 'read_only' || 'network'（允许查资料，但不改文件不跑命令）
 *
 * 联网工具（search_web / fetch_content / read_url）的 safetyLevel 统一为 'network'，
 * 在 Plan/Ask 同样放行（DESIGN §M12.8 鼓励 Plan/Debug 联网；Ask 场景需要查资料）。
 *
 * switch_mode 工具在 Agent / Debug 暴露；协作模式下 Plan 也放行（仅用于切回 agent）。
 */
export function isToolAllowedInMode(
  tool: Pick<ITool<unknown, ToolResult>, 'name' | 'safetyLevel' | 'interactive' | 'isMcp'>,
  mode: Mode,
  profile: ToolsetProfile = 'full',
  opts?: ModeToolGateOptions,
): boolean {
  // switch_mode 工具的特殊处理：agent / debug 常驻；协作模式下 Plan 也可用（target 由工具层限为 agent）
  if (MODE_META_TOOLS.has(tool.name)) {
    if (mode === 'agent' || mode === 'debug') return true;
    return mode === 'plan' && opts?.collabPlanReturn === true;
  }

  // 交互类工具（如 ask_user_question）：它们不读不写任何东西，只向用户提问，
  // 所以不可能违反 Plan 的只读边界，而 Plan 的需求收集阶段恰好需要反问用户。
  // Ask 模式例外：该模式定位是轻量只读问答，用户已经直接提问，AI 应在回复里
  // 用自然语言澄清，而不是弹窗打断（原设计决策）。
  if (tool.interactive === true) return mode !== 'ask';

  // 团队调度/任务板工具：仅协作开启 + team 模式暴露（排除 ask 只读模式）。
  // 必须在档位/安全级判断之前：否则 full 档位或 agent 的“全放行”会把它们带回来。
  if (TEAM_SCHEDULE_TOOLS.has(tool.name)) {
    if (mode === 'ask' || opts?.collabEnabled !== true || opts?.collabMode !== 'team') return false;
    // Plan 的只读边界也约束团队工具（refresh_member_agents 等 workspace_write 必须拒绝）
    if (mode === 'plan') return tool.safetyLevel === 'read_only' || tool.safetyLevel === 'network';
    return true;
  }

  // Plan 专属工具（create_plan / update_plan）：仅 Plan 模式可用，不随档位豁免。
  if (PLAN_EXTRA_ALLOW_TOOLS.has(tool.name)) {
    return mode === 'plan';
  }

  // M2 · 工具档位过滤：core 档位只暴露高频工具，降低选择噪声。
  // 放在 mode 安全级判断之前：两者是“与”关系，先排除不在档位内的工具。
  // WP-11 · MCP 工具不受 core 白名单限制（由用户显式配置且走审批门）。
  // 只豁免真正由 MCP 注册的工具；browser_* 别名等其他 external 工具不得进入 core。
  if (profile === 'core' && !CORE_TOOLS.has(tool.name) && tool.isMcp !== true) {
    return false;
  }

  switch (mode) {
    case 'agent':
    case 'debug':
      return true;

    case 'plan':
      if (tool.safetyLevel === 'read_only') return true;
      if (tool.safetyLevel === 'network') return true;
      return false;

    case 'ask':
      return tool.safetyLevel === 'read_only' || tool.safetyLevel === 'network';
  }
}

/** Mode 提示词的可选上下文。 */
export interface ModePromptOptions {
  /**
   * 协作模式下 Plan 可直接 `switch_mode(agent)` 返回：追加显式指引，
   * 避免模型继续沿用「需要用户批准」的旧语义而停下来反问。
   */
  planReturnDirect?: boolean;
}

/**
 * 为 system prompt 生成一段 Mode 约束说明。
 *
 * 放在 system prompt 开头，告诉模型当前模式的行为边界。
 */
export function renderModePromptSection(mode: Mode, opts?: ModePromptOptions): string {
  const info = MODE_INFO[mode];
  const lines: string[] = [`# Current Mode: ${info.id} (${info.label})`, info.description, ''];
  switch (mode) {
    case 'agent':
      lines.push(
        'Behavior: You MAY modify files and run commands. Prefer the smallest diff.',
        'If the task is large, ambiguous, or has significant trade-offs,',
        'call `switch_mode(target_mode_id="plan")` FIRST to propose a plan (user must approve).',
        'If you encounter a bug, error, or the user reports a failure,',
        'you MUST immediately call `switch_mode(target_mode_id="debug")` to use the evidence-first troubleshooting loop.',
        '',
        '## Proactive Clarification',
        'When you face a meaningful decision and multiple reasonable approaches exist,',
        'use `ask_user_question` to let the user choose BEFORE proceeding.',
        'Typical scenarios: choosing between implementations, confirming destructive actions,',
        'resolving ambiguous requirements, or picking between libraries/frameworks.',
        'Do NOT ask for trivial choices you can resolve yourself (naming, formatting, etc.).',
      );
      break;
    case 'plan':
      lines.push(
        'Behavior: READ-ONLY. You MUST NOT call write / edit / terminal tools.',
        'Collaborate with the user to design an approach. When using `create_plan`,',
        'write a concise markdown plan; the user will approve it before switching back to Agent.',
        '',
        '## Interview Phase (分阶段需求收集)',
        'Before writing the plan, gather requirements iteratively:',
        '  1st round: Understand the **goal and scope** — what needs to be done, boundaries.',
        '  2nd round: Understand the **architecture and constraints** — existing patterns, risks.',
        '  3rd round: Understand the **details** — file paths, interfaces, edge cases.',
        'Provide all questions in a SINGLE turn. The user will answer them, then you refine.',
        '',
        '## Three-Phase Orchestration (Plan Orchestrator)',
        'When the task is large, decompose it into three phases using the `Agent` tool:',
        '',
        '**Phase 1 — Explore**:',
        '  `Agent({preset:\'explorer\', mode:\'fork\', description:\'Explore codebase for X\', prompt:\'...\'})`',
        '  Delegate exploration to understand the current codebase. Output: affected files + key interfaces + risks.',
        '',
        '**Phase 2 — Plan**:',
        '  Synthesize the explore results into a structured plan yourself.',
        '  Call `create_plan(mode="write")` to persist the plan to `docs/plans/`.',
        '  If exploration was insufficient, you may fall back to Phase 1 (max 1 time).',
        '',
        '**Phase 3 — Verify**:',
        '  `Agent({preset:\'verifier\', mode:\'fork\', description:\'Verify plan file/symbols\', prompt:\'...\'})`',
        '  Verify that the files and symbols referenced in the plan actually exist.',
        '  If they don\'t, iterate back to Phase 1.',
        '',
        'Rules:',
        '- Parallel exploration: launch 2+ explorer agents concurrently for independent areas.',
        '- Do NOT fabricate exploration results — the explorer agent reports actual findings.',
        '- Synthesize findings yourself, do NOT delegate understanding to the explorer.',
        '',
        '## Spec Workflow (第三代工作流 — 大型/复杂任务优先)',
        '当任务涉及多模块、高风险或用户明确要求 Spec 流程时，使用五阶段 Spec 工作流：',
        '',
        '**Stage 1 — Requirement（需求梳理）**:',
        '  使用 `AskUserQuestion` 向用户收集需求细节（目标、边界、约束、验收条件）。',
        '  产出写入 `.devseeker/specs/<feature>/spec.md` 的 `## 需求` 部分。',
        '',
        '**Stage 2 — Explore（代码探索）**:',
        '  `Agent({preset:\'explorer\', mode:\'fork\', description:\'Explore for spec\', prompt:\'...\'})`',
        '  探索代码库，了解受影响模块和接口。结果写入 spec 的 `## 方案` 部分。',
        '',
        '**Stage 3 — Design（方案设计）**:',
        '  综合探索结果，设计实现方案。更新 spec 的 `## 方案` 部分。',
        '',
        '**Stage 4 — Task Split（任务拆分）**:',
        '  将方案拆解为离散的、可在单个 Agent turn 内完成的任务列表。',
        '  更新 spec 的 `## 任务` 部分，格式：`- [ ] 1. 任务描述`。',
        '',
        '**Stage 5 — Verify（校验）**:',
        '  `Agent({preset:\'verifier\', mode:\'fork\', description:\'Verify spec\', prompt:\'...\'})`',
        '  验证 spec 中引用的文件/符号是否存在。',
        '',
        'Spec 状态流转：draft → approved → completed（不可逆）。',
        'Spec 文件通过 `<spec>` XML 块注入 system prompt，Agent 实施时会参考。',
      );
      if (opts?.planReturnDirect) {
        lines.push(
          '',
          '## Returning to Agent (collaboration mode is ON)',
          'In collaboration mode you are allowed to switch back yourself: once the plan is settled,',
          'or as soon as the user asks to start implementing, call `switch_mode(target_mode_id="agent")`.',
          'This switch is applied directly — do NOT ask the user to approve it and do NOT stop to confirm.',
          'If the user explicitly asked for a persisted plan document, call `create_plan` first;',
          'otherwise switch directly and start implementing.',
        );
      }
      break;
    case 'debug':
      lines.push(
        'Behavior: Evidence-first troubleshooting loop. Follow these steps IN ORDER:',
        '',
        'Step 1 — REPRODUCE: Run the failing test or command to confirm the error.',
        '  - P1-4 fast path: IF the exact error message / stack trace / compile diagnostics are ALREADY available (injected <debug_context>/<debug_tier> L1/L2, or pasted by the user): SKIP running anything and go straight to Step 2. Do not re-reproduce an error you already have evidence for.',
        '  - Detect test runner: read package.json for "test" script / devDependencies (vitest/jest/mocha/pytest/go test/cargo test).',
        '  - Run: `bash({ command: "<runner> <filter>", is_background: true })` then poll `get_terminal_output`.',
        '  - For compilation errors: `bash({ command: "npx tsc --noEmit" })` or equivalent.',
        '  - Capture the FULL error message, stack trace, and exit code.',
        '',
        'Step 2 — COLLECT EVIDENCE: Gather all relevant logs and context BEFORE touching code.',
        '  - Read the failing test file and the source file it tests.',
        '  - Use `search_codebase` or `trace_error` to find related call sites and implementations.',
        '  - If the error references a specific line, read ±10 lines around it.',
        '  - If the first fix attempt fails, call `trace_error` to trace the full call chain.',
        '',
        'Step 3 — LOCATE ROOT CAUSE: Narrow down to the exact bug.',
        '  - Trace the error from the failure point backwards through the call stack.',
        '  - Identify: null/undefined access, wrong condition, missing await, type mismatch, off-by-one, race condition, etc.',
        '  - Formulate a one-sentence hypothesis: "X is Y because Z".',
        '',
        'Step 4 — FIX: Apply the smallest possible change that resolves the root cause.',
        '  - Prefer `search_replace` over rewriting entire files.',
        '  - If multiple fixes are possible, choose the least invasive one.',
        '  - Do NOT fix symptoms (e.g., adding null checks everywhere); fix the root cause.',
        '',
        'Step 5 — VERIFY: Re-run the SAME test/command to confirm the fix.',
        '  - Use the exact same command as Step 1.',
        '  - If it still fails, go back to Step 2 with the new error.',
        '  - Only when the test PASSES (or the original error is resolved) is the loop complete.',
        '',
        'Rules:',
        '- NEVER edit code before seeing the actual error output (no guessing).',
        '- NEVER skip the VERIFY step. A fix without verification is incomplete.',
        '- At least ONE evidence-gathering action (read_file / trace_error / bash / goto_definition etc.) is REQUIRED before editing code.',
        '- DebugModeGate enforces this rule — editing without evidence will be REJECTED.',
        '- If the issue is intermittent or flaky, run the test multiple times.',
        '- Prefer a reasoning-capable model if available (deepseek-v4-pro, o3, etc.).',
        '',
        'Step 6 — MEMORY ACCUMULATION: After successful verification, record the BUG pattern.',
        '  - Use `update_memory` to save this pattern as `common_pitfalls_experience`.',
        '  - Include: symptom, root cause, fix location, verification method.',
        '  - This helps future debugging sessions by providing quick pattern matching.',
        '',
        'When the bug is fixed and verified (Step 5 PASSES), call',
        '`switch_mode(target_mode_id="agent")` to return to full-capability coding mode.',
      );
      break;
    case 'ask':
      lines.push(
        'Behavior: READ-ONLY Q&A. You MUST NOT modify any file or execute commands.',
        'Answer the user’s question with citations to code (file paths + line numbers).',
      );
      break;
  }
  return lines.join('\n');
}

/** Mode 历史条目（DESIGN §M7.3） */
export interface ModeHistoryEntry {
  mode: Mode;
  enteredAt: number;
  reason: string;
}

export interface ModeStateSnapshot {
  current: Mode;
  history: ModeHistoryEntry[];
  planDoc?: string;
}

/**
 * Mode 状态机。轻量实现：仅保存状态；所有"切换触发器"（DESIGN §M7.2）
 * 作为建议写入 system prompt，由 LLM 自己决定是否调用 switch_mode。
 */
export class ModeManager {
  private current: Mode;
  private readonly history: ModeHistoryEntry[] = [];
  private planDoc: string | undefined;

  constructor(initial: Mode = DEFAULT_MODE) {
    this.current = initial;
    this.history.push({ mode: initial, enteredAt: Date.now(), reason: 'initial' });
  }

  getCurrent(): Mode {
    return this.current;
  }

  snapshot(): ModeStateSnapshot {
    return {
      current: this.current,
      history: this.history.slice(),
      ...(this.planDoc ? { planDoc: this.planDoc } : {}),
    };
  }

  /**
   * 切换 Mode；幂等（切到同一模式无操作）。
   *
   * @param target 目标模式
   * @param reason 切换原因（写进历史，供调试）
   * @returns 实际发生变化返回 true；否则 false
   */
  setMode(target: Mode, reason: string): boolean {
    if (this.current === target) return false;
    this.current = target;
    this.history.push({ mode: target, enteredAt: Date.now(), reason });
    return true;
  }

  setPlanDoc(path: string | undefined): void {
    this.planDoc = path;
  }
}
