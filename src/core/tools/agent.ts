/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Agent 工具 —— 派生子代理（DESIGN §M8.3 · Phase 5 Phase A Step 3 / Phase D-D1）
 *
 * 双路径兼容：
 * - 旧路径：subagent_type / description / prompt / timeout（行为不变）
 * - 新路径：toolsets / preset / mode / role / isolation / parallel / background / model
 *
 * 安全等级：network（子代理可能访问网络）
 * 反嵌套：子代理的工具白名单严格不包含 `Agent`本身 → 天然防止递归派生。
 */

import { randomUUID } from 'node:crypto';
import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';
import {
  runSubagent,
  type SubagentInvocation,
  type SubagentRegistry,
  type SubagentRunnerDeps,
  type RunSubagentOptions,
} from '../subagent/index.js';
import type { ToolsetName, PresetName } from '../subagent/types.js';
import { resolveToolsets, applyBlockedTools } from '../subagent/toolset-resolver.js';
import { getDefinitionForPreset } from '../subagent/definitions.js';
import { createBuiltinSubagentRegistry } from '../subagent/definitions.js';
import { createSubagentEventBridge } from '../subagent/event-bridge.js';
import { describeBrowserVerify } from '../browser/verify-parse.js';
import type { TaskEvent } from '../../shared/protocol.js';

export interface AgentToolArgs {
  subagent_type: string;
  description: string;
  prompt: string;
  timeout?: number;
  images?: string[];

  /**
   * 可选角色/组合字段（内部与兼容保留）。
   * 注：面向模型的 schema 不再暴露 isolation / parallel / role / provider / apiKey ——
   * 那些旋钮要么无可消费点、要么与“只读子代理”目标冲突（见死参数清理）。
   */
  toolsets?: ToolsetName[];
  preset?: PresetName;
  mode?: 'fork' | 'fresh';
  background?: boolean;
  model?: string;
}

export interface AgentToolDeps {
  getRunnerDeps: () => SubagentRunnerDeps;
  getRegistry?: () => Promise<SubagentRegistry | undefined> | SubagentRegistry | undefined;
  /**
   * 子代理即将开始执行时回调（携带稳定 agentId）。
   *
   * 协作模式下 panel 用它把团队成员的 `pending` 占位 id 回写成真实 agentId，
   * 否则组织架构树永远停在「计划中」、@ 提及也无从投递。
   *
   * 只在**非后台**路径触发：后台模式的 agentId 由 BackgroundAgent 自己生成
   * （`bg_*`），此刻拿不到。
   */
  onSpawned?: (info: {
    readonly agentId: string;
    readonly agentType: string;
    readonly description: string;
    /**
     * 「继续这个子代理」：用新指令重跑一轮。
     *
     * 不保留上轮上下文（子代理本来是一次性 fresh 上下文），
     * 但保留了它的人格设定与工具集，足以支撑 `send_message` 追问。
     */
    readonly resume: (message: string) => Promise<{ summary: string; toolCalls: number }>;
  }) => void;
  /**
   * 派发前的数量守卫（FR-12.2 / 设计 §7.5.3）。
   *
   * 协作模式下由 panel 提供：统计当前团队 worker 数与 `maxSubAgents`，
   * 超限则拒派并把理由回给模型。未提供或返回 allowed 时一律放行（关闭态零变化）。
   */
  /**
   * 派发前的数量/模式守卫（FR-12.2 / 设计 §7.5.3）
   *
   * v1.6 · 带上 `subagentType`：专家模式需要拒绝 `Implement`（可写类型），
   * 把“专家只派临时只读子代理”变成硬约束。
   */
  guardSpawn?: (info?: { readonly subagentType?: string }) => { allowed: boolean; reason?: string };
  /**
   * v1.6 · 解析本次子代理允许写入的作用域（成员受限写）。
   *
   * panel 根据 `description` 匹配团队成员并返回其 `scope`；
   * 未匹配 / 只读成员返回 `undefined`。缺省时行为与旧版一致（子代理只读）。
   */
  resolveWriteScope?: (info: {
    readonly subagentType: string;
    readonly description: string;
  }) => readonly string[] | undefined;
  /**
   * v2.6 · 本次子代理是否为团队成员。
   *
   * 与 `resolveWriteScope` 分开：只读成员（scope 为空）也要启用读面 deny-list
   * 与同文件写锁。未提供时一律按非成员处理（关闭态零变化）。
   */
  isTeamMember?: (info: {
    readonly subagentType: string;
    readonly description: string;
  }) => boolean;
}

const parameters = {
  type: 'object',
  properties: {
    subagent_type: {
      type: 'string',
      minLength: 1,
      description:
        'Which subagent to spawn. Built-in (case-insensitive): Browser (pure web), Research (codebase + web), Guide (how to configure DevSeeker), Verify (run tests / type-check / build), Vision (image understanding), Debug (systematic bug diagnosis), Implement (WRITE-scoped executor that applies an edit plan you hand down). Also accepts any custom agent name defined under `.devseeker/agents/<name>/AGENT.md`. Except Implement, subagents are read-only investigators/verifiers — they never modify the workspace.',
    },
    description: {
      type: 'string',
      description:
        '3-5 word short description in the user preferred language. Shown in the UI status.',
      minLength: 1,
      maxLength: 64,
    },
    prompt: {
      type: 'string',
      description:
        'Detailed, SELF-CONTAINED task for the subagent. The subagent has a FRESH context and CANNOT see this conversation — do NOT write "investigate the error above"; instead paste every fact, path, and constraint it needs. State explicitly what final summary you expect back.',
      minLength: 1,
    },
    timeout: {
      type: 'number',
      description:
        'Timeout in ms (max 600000). Defaults to the role budget: Verify/Debug 300000, Research 180000, Browser 120000, Guide 90000, Vision 60000; fallback 120000.',
      minimum: 0,
      maximum: 600_000,
    },
    images: {
      type: 'array',
      description: 'Vision SubAgent only: image DataURL strings to be analyzed.',
      items: { type: 'string' },
    },
    // Phase 5 新路径
    mode: {
      type: 'string',
      enum: ['fork', 'fresh'],
      description: 'Context inheritance mode. Default: fresh (fully isolated context).',
    },
    background: {
      type: 'boolean',
      description: 'Run in background. Returns immediately with agent_id.',
    },
    model: {
      type: 'string',
      description: 'Override model name for this subagent.',
    },
  },
  required: ['subagent_type', 'description', 'prompt'],
} as const;

export class AgentTool implements ITool<AgentToolArgs, ToolResult> {
  readonly name = 'Agent';
  readonly description =
    'Spawn a specialized subagent to handle a focused sub-task autonomously. '
    + 'Built-in agents (case-insensitive): Browser (pure web) / Research (codebase + web) / Guide (how to configure DevSeeker) / Verify (run tests / build / type-check) / Vision (image understanding) / Debug (root-cause a bug) / Implement (WRITE-scoped executor). '
    + 'Custom agents live under `.devseeker/agents/<name>/AGENT.md`. '
    + 'RESULT CONTRACT: only the subagent\'s final summary returns to you — its internal steps are NOT part of this conversation, so relay the key findings to the user yourself. '
    + 'BUDGET: each subagent has a limited turn budget (Research 40 / Browser 15 / Debug 20 turns). For large investigations, split into 2-3 focused subagents (one subsystem each) instead of one broad task — over-budget subagents return partial results marked partial="true" (relay what they covered and dispatch follow-ups for the rest). '
    + 'DISPATCH POLICY: give each subagent a self-contained prompt; issue independent Agent calls in the SAME turn (they run in parallel) instead of sequentially; never re-do work you delegated. Dispatch Debug only when the user explicitly asks for debugging / root-cause analysis. '
    + 'Subagents are READ-ONLY investigators/verifiers and never modify the workspace — do NOT use for tasks that need direct code modification, EXCEPT `Implement`: it may edit files, and every one of its writes goes through the same approval gate + checkpoint session as you, so you own the final verification.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';
  readonly executionTimeoutMs = 600_000;

  constructor(private readonly deps: AgentToolDeps) {}

  async execute(args: AgentToolArgs, ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args !== 'object') {
      return { ok: false, content: 'Error: Agent 参数必须为对象', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (typeof args.subagent_type !== 'string' || args.subagent_type.trim().length === 0) {
      return { ok: false, content: 'Error: subagent_type 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (typeof args.description !== 'string' || args.description.trim().length === 0) {
      return { ok: false, content: 'Error: description 不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
      return { ok: false, content: 'Error: prompt 不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }

    // v2.1.2 · 数量守卫（FR-12.2 / 设计 §7.5.3）：超上限直接拒派，不进两条执行路径。
    // 之前 `guardCreateSubAgent` 全仓零调用，maxSubAgents 配置完全不生效。
    const spawnGuard = this.deps.guardSpawn?.({ subagentType: args.subagent_type.trim() });
    if (spawnGuard && !spawnGuard.allowed) {
      return {
        ok: false,
        content: `Error: ${spawnGuard.reason ?? '已达子智能体上限，拒绝派发'}`,
        errorCode: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      };
    }

    // ── 双路径判断 ──
    // 新路径承载 background / mode / model 等执行控制字段（schema 已不再暴露 toolsets/preset，
    // 但内部/旧调用仍可传）。仅凭 toolsets/preset 判定会让 background 等字段永久不可达。
    const isNewPath = Array.isArray(args.toolsets)
      || typeof args.preset === 'string'
      || args.background === true
      || typeof args.mode === 'string'
      || typeof args.model === 'string';

    let registry: SubagentRegistry | undefined;
    try {
      registry = await Promise.resolve(this.deps.getRegistry?.());
    } catch {
      registry = undefined;
    }

    // v2.3.9 · 归一化后再解析/透传：自定义 agent 是 Map 精确匹配，
    // 模型输出多一个空格或大小写漂移就会整轮派发失败（原来固定 Research 不会遭遇）。
    const requestedType = args.subagent_type.trim();
    if (!isNewPath && registry && !registry.resolve(requestedType)) {
      const avail = registry.list().map((d) => d.type).join(' / ');
      return {
        ok: false,
        content: `Error: subagent_type "${args.subagent_type}" 未注册，可用：${avail}`,
        errorCode: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      };
    }
    args = { ...args, subagent_type: requestedType };

    // ── 新路径：完整实现 ──
    if (isNewPath) {
      return this.executeNewPath(args, ctx, registry);
    }

    // ── 旧路径：保持不变 ──
    let registryForRunner: SubagentRegistry | undefined;
    try {
      registryForRunner = await Promise.resolve(this.deps.getRegistry?.());
    } catch {
      registryForRunner = undefined;
    }

    const invocation: SubagentInvocation = {
      subagent_type: args.subagent_type.trim(),
      description: args.description.trim(),
      prompt: args.prompt,
      ...(typeof args.timeout === 'number' ? { timeout: args.timeout } : {}),
      ...(Array.isArray(args.images) && args.images.length > 0 ? { images: args.images } : {}),
    };

    let runnerDeps: SubagentRunnerDeps;
    try {
      runnerDeps = this.deps.getRunnerDeps();
      if (registryForRunner) {
        runnerDeps = { ...runnerDeps, registry: registryForRunner };
      }
    } catch (e) {
      return { ok: false, content: `Error: 无法初始化子代理依赖 - ${String(e)}`, errorCode: ErrorCodes.SUBAGENT_FAILED };
    }

    // v1.6 · 成员受限写：按 description 反查该成员的作用域（未匹配/只读 → undefined）
    let writeScope: readonly string[] | undefined;
    try {
      writeScope = this.deps.resolveWriteScope?.({
        subagentType: invocation.subagent_type,
        description: invocation.description,
      });
    } catch {
      writeScope = undefined;
    }
    const scopeOpt = writeScope && writeScope.length > 0 ? { writeScope } : {};
    // v2.6 · 团队成员标记（读面 deny-list + 同文件写锁由 runner 负责）
    let teamMember = false;
    try {
      teamMember = this.deps.isTeamMember?.({
        subagentType: invocation.subagent_type,
        description: invocation.description,
      }) === true;
    } catch {
      teamMember = false;
    }
    const memberOpt = teamMember ? { teamMember: true } : {};

    // UI 事件桥：子代理过程 → 卡片（ctx.emitChildEvent 缺省时整体 no-op）
    // def.maxTurns 作为卡片进度/ETA 的步数预算（registry 缺省时不展示）
    const defBudget = registryForRunner?.resolve(invocation.subagent_type);
    const bridge = createSubagentEventBridge({
      taskId: ctx.taskId,
      parentToolCallId: ctx.toolCallId,
      agentType: invocation.subagent_type,
      description: invocation.description,
      ...(defBudget?.maxTurns ? { maxTurns: defBudget.maxTurns } : {}),
      ...(ctx.emitChildEvent ? { emit: ctx.emitChildEvent } : {}),
    });

    // v2.1 · 与 executeNewPath 一致：派发前分配 agentId 并通知上层
    const legacyAgentId = `agent-${randomUUID().slice(0, 8)}`;
    // v2.7.4 · 让后续 subagent_event 带上运行实例 id（成员详情页按它归档执行过程）
    bridge.setAgentId(legacyAgentId);
    try {
      if (!ctx.internal) this.deps.onSpawned?.({
        agentId: legacyAgentId,
        agentType: invocation.subagent_type,
        description: invocation.description,
        resume: async (message: string) => {
          const again = await runSubagent(runnerDeps, {
            invocation: { ...invocation, prompt: message },
            // v2.6 · 父任务的 signal 可能早已 abort（上一轮结束/用户停止），
            // 直接沿用会让「过一会儿再给成员发消息」的第一件事就是被中止。
            ...(ctx.signal && !ctx.signal.aborted ? { signal: ctx.signal } : {}),
            onEvent: bridge.onEvent,
            agentId: legacyAgentId,
            // v1.6 · 追问也要保留写作用域，否则第二轮静默变只读
            ...scopeOpt,
            ...memberOpt,
          });
          return { summary: again.summary, toolCalls: again.stats?.toolCalls ?? 0 };
        },
      });
    } catch {
      // 回调失败不得阻断派发
    }

    try {
      const result = await runSubagent(runnerDeps, {
        invocation,
        signal: ctx.signal,
        onEvent: bridge.onEvent,
        agentId: legacyAgentId,
        ...scopeOpt,
        ...memberOpt,
      });
      bridge.end(true, result.summary, result.stats?.toolCalls ?? 0, result.partial);
      return formatSubagentResult(
        invocation.subagent_type,
        invocation.description,
        result,
        legacyAgentId,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      bridge.end(false, msg, 0);
      const code = e instanceof Error && 'code' in e && typeof (e as { code?: unknown }).code === 'string'
        ? (e as { code: string }).code
        : ErrorCodes.SUBAGENT_FAILED;
      return { ok: false, content: `Error: 子代理 ${invocation.subagent_type} 执行失败 - ${msg}`, errorCode: code };
    }
  }

  /**
   * 新路径执行：支持 toolsets/preset/mode/isolation/parallel/background/role。
   * 不再返回占位符，真正调用 runSubagent()。
   */
  private async executeNewPath(
    args: AgentToolArgs,
    ctx: ToolContext,
    registry?: SubagentRegistry,
  ): Promise<ToolResult> {
    // 1. 确定工具白名单 + 可选的 preset 角色 prompt/maxTurns
    let allowedTools: Set<string>;
    let presetSystemPrompt = '';
    let presetMaxTurns = 25;
    if (Array.isArray(args.toolsets) && args.toolsets.length > 0) {
      allowedTools = resolveToolsets(args.toolsets);
    } else if (args.preset) {
      const def = getDefinitionForPreset(args.preset);
      if (def) {
        allowedTools = new Set(def.allowedTools);
        // 保留 preset 自带的角色 prompt 与 maxTurns（旧 BUG：只取 allowedTools，prompt 被丢）
        presetSystemPrompt = def.systemPrompt;
        presetMaxTurns = def.maxTurns;
      } else {
        // general / verifier：getDefinitionForPreset 返回 undefined，用全量通配（除 blocked 外），
        // systemPrompt 由 runner 回退到 buildAgentPrompt。
        allowedTools = new Set<string>(['*']);
      }
    } else {
      // 无组合参数（由 background/mode/model 触发的新路径）→ 按 subagent_type 解析内置/自定义 def，
      // 否则会静默退化成 search 工具集（旧行为会把 Browser 变成检索代理）。
      // 未注入 registry 时回退到内置 registry（与旧路径 runner 的行为一致）。
      const def = (registry ?? createBuiltinSubagentRegistry()).resolve(args.subagent_type);
      if (def) {
        allowedTools = new Set(def.allowedTools);
        presetSystemPrompt = def.systemPrompt;
        presetMaxTurns = def.maxTurns;
      } else {
        // 默认：只读搜索
        allowedTools = resolveToolsets(['search']);
      }
    }

    // v1.6 · 先解析成员写作用域：它同时决定“白名单是否保留编辑类”与子代理工具守卫。
    let newWriteScope: readonly string[] | undefined;
    try {
      newWriteScope = this.deps.resolveWriteScope?.({
        subagentType: args.subagent_type,
        description: args.description,
      });
    } catch {
      newWriteScope = undefined;
    }
    const scopeWrite = (newWriteScope?.length ?? 0) > 0;
    // v2.6 · 团队成员：读面 deny-list + 同文件写锁（runner 侧装配）
    let isMember = false;
    try {
      isMember = this.deps.isTeamMember?.({
        subagentType: args.subagent_type,
        description: args.description,
      }) === true;
    } catch {
      isMember = false;
    }

    // 应用 DELEGATE_BLOCKED_TOOLS（通配符展开 + blocked 过滤由 runner.ts 的 toolFilter 统一处理）
    // v1.6 · 带写作用域的成员保留编辑类，具体路径由 TaskLoop.toolGuard 校验
    const effectiveTools = allowedTools.has('*')
      ? allowedTools
      : applyBlockedTools(allowedTools, { allowEdit: scopeWrite });

    // 2. 构建子代理定义（动态，基于 toolsets/preset）
    const agentType = args.preset ?? args.subagent_type;
    const dynamicDef = {
      type: agentType,
      allowedTools: effectiveTools,
      systemPrompt: presetSystemPrompt,
      maxTurns: presetMaxTurns,
      description: args.description,
      isBuiltin: true,
    };

    // 3. 构建 SubagentRunnerDeps（隔离/深度策略由 runner 侧默认值统一承担，
    //    不再从模型参数注入——旧 isolation 旋钮三个字段全是死配置）
    let baseDeps: SubagentRunnerDeps;
    try {
      baseDeps = this.deps.getRunnerDeps();
      if (registry) {
        baseDeps = { ...baseDeps, registry };
      }
      if (args.model) {
        baseDeps = { ...baseDeps, modelOverride: args.model };
      }
    } catch (e) {
      return { ok: false, content: `Error: 无法初始化子代理依赖 - ${String(e)}`, errorCode: ErrorCodes.SUBAGENT_FAILED };
    }

    // 构造 registry 使 runner.ts 能找到动态 def
    const dynamicRegistry: SubagentRegistry = {
      resolve(type: string) {
        if (type === agentType) return dynamicDef;
        return registry?.resolve(type);
      },
      list() {
        return registry?.list() ?? [];
      },
    };

    const invocation: SubagentInvocation = {
      subagent_type: agentType,
      description: args.description,
      prompt: args.prompt,
      ...(typeof args.timeout === 'number' ? { timeout: args.timeout } : {}),
    };

    // context 模式：fork 继承父消息前缀；其余一律 fresh（'inherit' 已移除，避免静默降级）
    const mode: 'fork' | 'fresh' | undefined =
      args.mode === 'fork' ? 'fork' : undefined;
    const isBackground = args.background === true;
    // 并行扇出：由主 loop 在同一轮并行执行多个 Agent 调用实现（Qoder 同型，不设 parallel 旋钮）

    // 6. 构建 RunSubagentOptions（挂上 UI 事件桥：子代理过程 → 卡片）
    const bridge = createSubagentEventBridge({
      taskId: ctx.taskId,
      parentToolCallId: ctx.toolCallId,
      agentType,
      description: args.description,
      maxTurns: presetMaxTurns,
      ...(ctx.emitChildEvent ? { emit: ctx.emitChildEvent } : {}),
    });
    // 事件回调：桥接 UI 卡片；后台子代理完成时把摘要注入主 loop 上下文（结果契约闭环）
    const onEvent = (ev: TaskEvent): void => {
      bridge.onEvent(ev);
      if (isBackground && ev.type === 'subagent_completed') {
        ctx.injectContext?.(formatBackgroundResultNote(ev));
      }
    };
    // v2.1 · 派发前先分配稳定 agentId，并通知上层（团队模式用于回写成员）
    const agentId = `agent-${randomUUID().slice(0, 8)}`;
    // v2.7.4 · 同上：事件桥补运行实例 id
    bridge.setAgentId(agentId);
    const runOpts: RunSubagentOptions = {
      invocation,
      signal: ctx.signal,
      mode,
      background: isBackground,
      onEvent,
      // v2.1.3 · 非后台路径带上稳定 agentId（ToolContext / 邮箱消费都用它）
      ...(isBackground ? {} : { agentId }),
      ...(newWriteScope && newWriteScope.length > 0 ? { writeScope: newWriteScope } : {}),
      ...(isMember ? { teamMember: true } : {}),
    };

    const runnerDeps: SubagentRunnerDeps = { ...baseDeps, registry: dynamicRegistry };

    if (!isBackground) {
      try {
        if (!ctx.internal) this.deps.onSpawned?.({
          agentId,
          agentType,
          description: args.description,
          resume: async (message: string) => {
            const again = await runSubagent(runnerDeps, {
              ...runOpts,
              // v2.6 · 同旧路径：父任务结束后 signal 已 abort，追问必须用「当前仍存活」的信号
              signal: ctx.signal && !ctx.signal.aborted ? ctx.signal : undefined,
              invocation: { ...invocation, prompt: message },
            });
            return { summary: again.summary, toolCalls: again.stats?.toolCalls ?? 0 };
          },
        });
      } catch {
        // 回调失败不得阻断派发
      }
    }

    try {
      const result = await runSubagent(runnerDeps, runOpts);
      // 后台模式：卡片终态由 subagent_completed 异步触发（bridge 内部处理），此处不重复上报
      if (!isBackground) {
        bridge.end(true, result.summary, result.stats?.toolCalls ?? 0, result.partial);
      }
      return formatSubagentResult(agentType, args.description, result, isBackground ? undefined : agentId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      bridge.end(false, msg, 0);
      const code = e instanceof Error && 'code' in e && typeof (e as { code?: unknown }).code === 'string'
        ? (e as { code: string }).code
        : ErrorCodes.SUBAGENT_FAILED;
      // M5-B2 · 失败也带上“已经落盘的改动 + 跑过的命令”（由 runner 挂到 error 上传回来）
      const salvage = (e as { editedFiles?: readonly string[] }).editedFiles;
      const cmds = (e as { commandsRun?: readonly string[] }).commandsRun;
      return buildSubagentFailureResult(agentType, msg, code, salvage, cmds);
    }
  }
}

/**
 * 后台子代理完成回报 → 注入主 loop 下一轮的上下文便签。
 * 这是「结果契约」的闭环：后台结果不能只进 UI 卡片，必须回到主 Agent 上下文。
 */
function formatBackgroundResultNote(ev: Extract<TaskEvent, { type: 'subagent_completed' }>): string {
  const MAX = 4000;
  const summary = ev.summary.length > MAX ? `${ev.summary.slice(0, MAX)}\n...[已截断]` : ev.summary;
  return [
    `<background_subagent_result agent_id="${escapeAttr(ev.agentId)}" type="${escapeAttr(ev.agentType ?? 'unknown')}" failed="${ev.failed === true}" tool_calls="${ev.toolCalls}"${ev.partial ? ' partial="true"' : ''}>`,
    summary,
    '</background_subagent_result>',
    '（这是你先前派发的后台子代理完成后的回报，不是用户的新指令。',
    ev.partial
      ? '注意 partial="true"：子代理达到轮次上限，仅返回部分成果——如需剩余部分请拆分后重新派发。）'
      : '请把它当作背景信息继续当前任务，不要重复派发同一调研。）',
  ].join('\n');
}

function formatSubagentResult(
  agentType: string,
  description: string,
  result: import('../subagent/types.js').SubagentResult,
  /** v2.1 · 稳定 agentId（后台路径不传，由 BackgroundAgent 自己那套 `bg_*` 负责） */
  agentId?: string,
): ToolResult {
  const edited = result.editedFiles ?? [];
  const commands = result.commandsRun ?? [];
  // MM-6 · Browser 子代理的结构化证据：既写进 content（模型可见，能据此自查），
  // 也写进 display（主 loop 消费置位 browser-verify 证据）。
  // 注意 display 只放摘要字段：整块 JSON/断言明细不进事件载荷，前端用不上，还会胀大 IPC。
  const bv = result.browserVerify;
  const content = [
    `<subagent_result type="${escapeAttr(agentType)}" description="${escapeAttr(description)}"${agentId ? ` agent_id="${escapeAttr(agentId)}"` : ''}${result.partial ? ' partial="true"' : ''}>`,
    result.summary,
    result.stats ? `\n[stats: ${result.stats.toolCalls} tool calls]` : '',
    // M3-H · 可写子代理（Implement）的改动清单：主 Agent 需要据此复核与收尾验证
    edited.length > 0 ? `\n[edited files: ${edited.join(', ')}]` : '',
    // M5-U6 · 命令清单：已跑过的验证/构建不必重跑
    commands.length > 0 ? `\n[commands: ${commands.join(' | ')}]` : '',
    // MM-6 · 让模型看到“证据被判成什么”，避免它按自己的宣言继续（矛盾已被降级）
    bv ? `\n[browser_verify: ${describeBrowserVerify(bv)}]` : '',
    `</subagent_result>`,
    '',
    edited.length > 0
      ? '（该子代理已修改上述文件，每个写入都经过你的审批门与同一 checkpoint 会话。请复核改动并自行完成收尾验证。）'
      : '',
    bv && bv.verdict !== 'pass'
      ? `（⚠️ 浏览器证据未通过（verdict=${bv.verdict}）：不要以“页面看起来正常”收尾。请按上面的断言/console 错误逐条修复后重新验证。）`
      : '',
    result.partial
      ? '（以上是子代理达到轮次上限后回报的**部分成果**（partial="true"）——任务未全部完成。你可以直接利用已有部分，或把剩余工作拆分为更小的子任务后重新派发。）'
      : '（以上是子代理回报的最终摘要，请基于此继续主任务。）',
  ].filter((s) => s !== '').join('\n');
  return {
    ok: true,
    content,
    display: {
      subagentType: agentType,
      description,
      summaryPreview: result.summary.slice(0, 200),
      ...(result.partial ? { partial: true } : {}),
      // CVW · 子代理编辑清单：由主 loop 的验证门并入 editedFiles（§4.3 C.5）
      ...(result.editedFiles && result.editedFiles.length > 0
        ? { editedFiles: [...result.editedFiles] }
        : {}),
      // MM-6 · 主 loop 据此置位 browser-verify 证据（只传摘要，不传明细）
      ...(bv
        ? {
            browserVerify: {
              verdict: bv.verdict,
              assertionCount: bv.assertions.length,
              failedAssertions: bv.assertions.filter((a) => !a.pass).map((a) => a.name).slice(0, 5),
              consoleErrorCount: bv.consoleErrors.length,
              screenshot: bv.screenshot,
              ...(bv.downgraded ? { downgraded: bv.downgraded } : {}),
              ...(bv.malformed ? { malformed: true } : {}),
            },
          }
        : {}),
    },
  };
}

/**
 * M5-B2 · 子代理失败的统一结果。
 *
 * 关键：把“它已经落了盘的文件”一并交回主 Agent。旧实现只回一句“执行失败”，
 * 主 loop 既不知道文件已改（验证门盲区），也不知道子代理停在哪一步。
 */
export function buildSubagentFailureResult(
  agentType: string,
  message: string,
  errorCode: string,
  editedFiles?: readonly string[],
  commandsRun?: readonly string[],
): ToolResult {
  const edited = [...(editedFiles ?? [])];
  const commands = [...(commandsRun ?? [])];
  const content = [
    `<subagent_result type="${escapeAttr(agentType)}" failed="true"${edited.length > 0 ? ' has_edits="true"' : ''}>`,
    `Error: 子代理 ${agentType} 执行失败 - ${message}`,
    edited.length > 0 ? `\n[edited files: ${edited.join(', ')}]` : '',
    commands.length > 0 ? `\n[commands: ${commands.join(' | ')}]` : '',
    `</subagent_result>`,
    '',
    edited.length > 0
      ? '（⚠️ 该子代理已修改上述文件后才失败/中断——这些改动已经落盘，你必须复核并完成收尾验证，不要当作“什么都没发生”。）'
      : '',
    '（子代理未完成。可直接接手剩余工作，或拆分成更小的子任务后重派。）',
  ].filter((s) => s !== '').join('\n');
  return {
    ok: false,
    content,
    errorCode,
    display: {
      subagentType: agentType,
      failed: true,
      ...(edited.length > 0 ? { editedFiles: edited } : {}),
      ...(commands.length > 0 ? { commandsRun: commands } : {}),
    },
  };
}

function escapeAttr(s: string): string {
  return s.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
