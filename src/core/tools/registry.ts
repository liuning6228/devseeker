/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * ToolRegistry + ToolRunner
 *
 * 来源：DESIGN §M9.2
 *
 * 职责：
 * - 注册并查询工具
 * - 为 LLM 生成 tools schema（传给 Provider）
 * - 执行工具调用，处理：超时 / 取消 / 参数校验 / AgentError 归一化
 */

import type { ITool, ToolContext, ToolResult, DelegateCapabilityPolicy } from './types.js';
import { refreshFileStateCacheAfterWrite, type FileStateCache } from './file-state-cache.js';
import { acquirePathLock, resolveLockPath } from './path-lock.js';
import { EDIT_TOOL_NAMES, extractEditTargets } from './edit-tools.js';
import { toToolSchema } from './types.js';
import type { ToolSchema } from '../../providers/types.js';
import type { TaskEvent } from '../../shared/protocol.js';
import { AgentError, ErrorCodes, toAgentError } from '../errors/index.js';
import { getLogger } from '../../infra/logger.js';
import type { HookManager, PreToolCallPayload, PostToolCallPayload } from '../hooks/index.js';
import { decideApproval, type ApprovalResult } from './approval-policy.js';
import { effectiveSafetyLevel } from './safety-level.js';
import { classifyCommand } from './safety-classifier.js';
import type { ApprovalAuditSink, ApprovalAuditEntry } from './approval-audit.js';

const log = getLogger('tool.runner');

/** 单次工具执行超时 ms（可按工具覆盖） */
const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

/** M6-2 · D-07：工具超时后路径锁等待底层执行结束的最长时间 */
const LOCK_HOLD_AFTER_TIMEOUT_MS = 60_000;

/** 注册表内部存储：args 统一用 any 参数容纳具体 ITool<具体参数类型> */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTool = ITool<any, ToolResult>;

export class ToolRegistry {
  private readonly tools = new Map<string, AnyTool>();

  register(tool: AnyTool): void {
    if (this.tools.has(tool.name)) {
      log.warn({ name: tool.name }, 'Tool re-registered, overriding');
    }
    this.tools.set(tool.name, tool);
  }

  /** WP-11 · 注销工具（MCP 配置热重载 / 关闭时移除） */
  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): AnyTool | undefined {
    return this.tools.get(name);
  }

  list(): AnyTool[] {
    return Array.from(this.tools.values());
  }

  /** 输出给 Provider 的 tools 字段（可选过滤器，典型用于 Mode 白名单） */
  toToolSchemas(filter?: (tool: AnyTool) => boolean): ToolSchema[] {
    const list = filter ? this.list().filter(filter) : this.list();
    return list.map(toToolSchema);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  clear(): void {
    this.tools.clear();
  }
}
export interface RunToolOptions {
  /** 工具唯一标识符 */
  toolCallId: string;  /** 工具名称 */
  name: string;
  args: Record<string, unknown>;
  /** 来自 TaskLoop 的 workspaceRoot / signal / taskId */
  workspaceRoot: string | undefined;
  signal: AbortSignal;
  taskId: string;
  /** v3.1.1 · 调用方 agentId（主 loop=leader；成员/子代理=各自 id） */
  agentId?: string;
  /** 覆盖默认超时 */
  timeoutMs?: number;
  /** §8.11.2 · 文件变更冲突检测缓存 */
  fileStateCache?: FileStateCache;
  /**
   * 工具执行期间的实时输出回调。
   * 仅在支持流式输出的工具（如 bash）中触发，用于向 UI 推送中间输出。
   */
  onOutput?: (output: string) => void;
  /**
   * 嵌套子任务事件回调（如 Agent 工具转发子代理进度）。
   * 透传到 ToolContext.emitChildEvent，仅 UI 旁路，不进 history。
   */
  onChildEvent?: (ev: TaskEvent) => void;
  /**
   * 主 loop 的「下一轮上下文便签」注入回调（如后台子代理完成回报）。
   * 透传到 ToolContext.injectContext —— 这是进入 LLM 上下文的旁路。
   */
  onInjectContext?: (text: string) => void;
  /** 子代理能力策略（runner 注入到子代理 loop；主 loop 不设） */
  delegate?: DelegateCapabilityPolicy;
  /** 内部调用（自动 Review / 验证）：跳过 onSpawned 等外部登记 */
  internal?: boolean;
}

/**
 * v3.1.1 · 身份敏感工具：缺少 agentId 时必须至少留下诊断，
 * 否则会退化成 leader/匿名身份，出现“成员证据提交失败”这类静默错误。
 */
export const IDENTITY_REQUIRED_TOOLS: ReadonlySet<string> = new Set([
  'send_message',
  'request_clarification',
  'report_task_evidence',
  'submit_review',
  'assign_task',
  'set_member_scope',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'start_group_review',
  'publish_review_tasks',
  'agent',
  'create_agent',
  'group_create',
  'group_add_member',
  'group_rename',
]);

/**
 * 审批门回调。返回 true 继续执行；返回 false → ToolRunner 返回 TOOL_EXEC_UNSAFE_BLOCKED。
 * v1.8.0 扩展：不再仅限 external，所有 safetyLevel 都会走 decideApproval + 审批门。
 */
export type ToolApprovalGate = (req: {
  tool: ITool<unknown, ToolResult>;
  args: Record<string, unknown>;
  ctx: ToolContext;
  /** 决策原因（来自 decideApproval） */
  reason: string;
  /** 关联的 command（bash 工具特有） */
  command?: string;
  /** 命令风险级别（safe / risky / undefined），UI 据此决定默认按钮 */
  commandSafety?: import('./safety-classifier.js').CommandSafety;
  /** 是否允许"记住本次选择" */
  allowRemember?: boolean;
}) => Promise<{ approved: boolean; remember?: boolean; redirected?: boolean }>;

export interface ToolRunnerOptions {
  hookManager?: HookManager;
  /** 审批门（所有 safetyLevel 触发） */
  approvalGate?: ToolApprovalGate;
  /** 审计日志 sink（v1.8.0） */
  auditSink?: ApprovalAuditSink;
  /** 审批策略覆写（从 .devseeker/approval-policy.yaml 加载） */
  approvalOverrides?: import('./approval-policy-loader.js').ToolOverride[];
  /** 审批策略默认值覆写（从 .devseeker/approval-policy.yaml defaults 加载） */
  approvalPolicyTable?: Partial<import('./approval-policy.js').ApprovalPolicyTable>;
  /**
   * DebugModeGate：在 Debug 模式下拒绝无证修改。
   * 返回 'allow' 或 'block'（附带 blocking 消息）。
   */
  debugModeGate?: (toolName: string) => { verdict: 'allow' | 'block'; message?: string };
}

export class ToolRunner {
  private readonly hookManager?: HookManager;
  private readonly approvalGate?: ToolApprovalGate;
  private readonly auditSink?: ApprovalAuditSink;
  private readonly approvalOverrides?: import('./approval-policy-loader.js').ToolOverride[];
  private readonly approvalPolicyTable?: Partial<import('./approval-policy.js').ApprovalPolicyTable>;
  private readonly debugModeGate?: (toolName: string) => { verdict: 'allow' | 'block'; message?: string };

  constructor(
    private readonly registry: ToolRegistry,
    opts: ToolRunnerOptions = {},
  ) {
    this.hookManager = opts.hookManager;
    this.approvalGate = opts.approvalGate;
    this.auditSink = opts.auditSink;
    this.approvalOverrides = opts.approvalOverrides;
    this.approvalPolicyTable = opts.approvalPolicyTable;
    this.debugModeGate = opts.debugModeGate;
  }

  async run(opts: RunToolOptions): Promise<ToolResult> {
    const tool = this.registry.get(opts.name);
    if (!tool) {
      return {
        ok: false,
        content: `Error: 未知工具 "${opts.name}"`,
        errorCode: ErrorCodes.TOOL_NOT_FOUND,
      };
    }
    if (!opts.agentId && IDENTITY_REQUIRED_TOOLS.has(tool.name.toLowerCase())) {
      log.warn(
        { tool: tool.name, taskId: opts.taskId },
        'ToolRunner: agentId missing for identity-sensitive tool; caller identity will be anonymous',
      );
    }

    // 交互类工具不设执行超时：它的耗时全部是「用户在读题、思考、打字」，
    // 用挂钟给人类思考计时是错的。默认 30s 远不够读完 2-4 个问题再输入自定义方案，
    // 而 withTimeout 只是 race —— 超时后底层 Promise 仍在跑、弹窗仍在 UI 上，
    // 用户随后提交的答案会 resolve 一个已被丢弃的 Promise，答案静默丢失
    // （LLM 已经收到「执行超时」并继续往下走了）。
    // 这与 approvalGate 的设计一致：审批门同样不设超时，只与 ctx.signal 竞速。
    // 中止路径由 signal 覆盖（Stop / 新会话 / dispose → cancelAllPendingAsk）。
    // opts.timeoutMs 显式传入时仍然尊重（调用方明确要求）。
    const timeoutMs =
      opts.timeoutMs ??
      (tool.interactive ? undefined : tool.executionTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS);
    const ctx: ToolContext = {
      workspaceRoot: opts.workspaceRoot,
      signal: opts.signal,
      taskId: opts.taskId,
      toolCallId: opts.toolCallId,
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
      fileStateCache: opts.fileStateCache,
      emitOutput: opts.onOutput,
      emitChildEvent: opts.onChildEvent,
      ...(opts.onInjectContext ? { injectContext: opts.onInjectContext } : {}),
      ...(opts.delegate ? { delegate: opts.delegate } : {}),
      ...(opts.internal ? { internal: true } : {}),
    };

    // 「终端运行」标记：审批 redirect 时设置，在 tool.execute() 前注入 terminalMode='user_visible'
    let redirectToUserTerminal = false;

    // ─── 审批决策（v1.8.0：所有工具统一走 decideApproval）───
    // 提取 command（仅 bash/终端类工具）
    const command: string | undefined =
      tool.name === 'bash' || tool.name === 'run_in_terminal'
        ? String((opts.args as Record<string, unknown>)?.command ?? '')
        : undefined;
    const approvalResult: ApprovalResult = decideApproval({
      // MM-3 · 聚合工具按 args 求安全级（如 browser{operation:'snapshot'} 只读、
      // {operation:'evaluate'} 外部）；单用途工具此处等价于 tool.safetyLevel。
      level: effectiveSafetyLevel(tool, opts.args),
      // dangerous 是工具级标记（"该工具可执行危险操作"），不应作为 hasRisk 输入。
      // hasRisk 由模型在 tool_call 中显式声明（has_risk=true）或特定工具逻辑决定。
      // v3.2.1 修复：移除 tool.dangerous → hasRisk 的自动映射，
      // 所有 bash 命令走 safety-classifier 分类（safe=auto, risky=confirm, blacklisted=deny）。
      // hasRisk: tool.dangerous ? true : undefined,
      command,
      toolName: tool.name,
      overrides: this.approvalOverrides,
      policy: this.approvalPolicyTable,
    });

    // deny → 硬拒绝（不弹窗）
    if (approvalResult.decision === 'deny') {
      return {
        ok: false,
        content: `Error: 工具 "${tool.name}" 被安全策略拒绝：${approvalResult.reason}`,
        errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
      };
    }

    // v3.2.1: bash 工具即使 safe 命令也走审批门，让用户选择"终端运行"或"沙箱运行"。
    // safe 命令的审批面板默认主按钮为「终端运行」，risky 命令默认主按钮为「沙箱运行」。
    // 例外：设置页「Bash 只读命令自动执行」已开（command_safety=safe + command_policy=auto → decision=auto）
    // 时不再强制弹门——用户已显式授权 safe 命令自动执行，直接走默认沙箱；否则弹门选择运行方式并可选记住。
    const commandSafety = command ? classifyCommand(command) : undefined;
    const isBashTool = tool.name === 'bash' || tool.name === 'run_in_terminal';
    const bashForceApproval =
      isBashTool &&
      commandSafety === 'safe' &&
      approvalResult.decision !== 'auto' &&
      this.approvalGate !== undefined;

    // confirm 或 dangerous 或 bash safe 强制审批 → 走审批门
    // 交互类工具（tool.interactive）除外：它们的执行本身就是向用户弹窗征询，
    // 再套一层审批会产生双重弹窗，且用户误拒后真正的交互卡片永远不会出现。
    // 注意这里只豁免 confirm —— deny 已在上方硬拒绝，不受影响。
    const needsApproval =
      !tool.interactive && (approvalResult.decision === 'confirm' || bashForceApproval);
    if (needsApproval && this.approvalGate) {
      const allowRemember = approvalResult.reason.startsWith('按 ToolSafetyLevel.');
      let approvedResult: { approved: boolean; remember?: boolean; redirected?: boolean };
      // 审批门必须与 ctx.signal 竞速：否则用户在审批卡片挂起期间点 Stop，
      // 这个 await 会永远挂着，TaskLoop 既不推进也不结束（UI 卡在"运行中"）。
      let onAbort: (() => void) | undefined;
      try {
        const gate = this.approvalGate({
          tool,
          args: opts.args,
          ctx,
          reason: approvalResult.reason,
          command,
          commandSafety,
          allowRemember,
        });
        approvedResult = ctx.signal
          ? await Promise.race([
              gate,
              new Promise<{ approved: boolean }>((resolve) => {
                if (ctx.signal.aborted) {
                  resolve({ approved: false });
                  return;
                }
                onAbort = () => resolve({ approved: false });
                ctx.signal.addEventListener('abort', onAbort, { once: true });
              }),
            ])
          : await gate;
      } catch (e) {
        log.warn({ tool: tool.name, err: String(e) }, 'approval gate threw; denying');
        return {
          ok: false,
          content: `Error: 审批门异常 - ${String(e)}`,
          errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
        };
      } finally {
        if (onAbort) {
          try {
            ctx.signal.removeEventListener('abort', onAbort);
          } catch {
            /* ignore */
          }
        }
      }
      if (ctx.signal?.aborted) {
        return {
          ok: false,
          content: `Error: 工具 "${tool.name}" 审批期间任务被用户中止`,
          errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
        };
      }
      if (!approvedResult.approved) {
        return {
          ok: false,
          content: `Error: 工具 "${tool.name}" 被用户拒绝执行（${approvalResult.reason}）`,
          errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
        };
      }
      // 用户选择"终端运行"（redirected=true）→ 在用户可见终端中执行命令。
      // 不再绕过 BashTool.execute()，而是注入 terminalMode='user_visible' 后
      // 通过 BashTool 正常执行（走 VscodeTerminalManager.runCommandOnUserTerminal）。
      if (approvedResult.approved && approvedResult.redirected) {
        log.info({ tool: tool.name }, 'tool redirected to user-terminal by user');
        // 退出审批流程，跳转到 tool.execute() —— 但传给 args 的 terminalMode='user_visible'
        // 设标记后继续执行到 tool.execute() 分支。
        redirectToUserTerminal = true;
      }
    }

    // DebugModeGate：debug 模式下编辑前必须已取证
    if (this.debugModeGate) {
      const gateResult = this.debugModeGate(tool.name);
      if (gateResult.verdict === 'block') {
        return {
          ok: false,
          content: `Error: ${gateResult.message}`,
          errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
        };
      }
    }

    // Hook: pre_tool_call
    if (this.hookManager) {
      const prePayload: PreToolCallPayload = {
        event: 'pre_tool_call',
        taskId: opts.taskId,
        timestamp: Date.now(),
        toolName: tool.name,
        safetyLevel: effectiveSafetyLevel(tool, opts.args),
        toolCallId: opts.toolCallId,
        argsJson: safeStringify(opts.args),
      };
      const outcome = await this.hookManager.emit(prePayload, opts.signal);
      if (outcome.denied) {
        const denier = outcome.denier;
        return {
          ok: false,
          content: `Error: 工具 "${tool.name}" 被 hook ${denier?.spec.name ?? ''} 拦截（exit ${denier?.exitCode ?? '-'}）`,
          errorCode: ErrorCodes.HOOK_DENIED,
        };
      }
    }

    // ─── DebugModeGate：Debug 模式下拒绝无证修改 ───
    if (this.debugModeGate) {
      const gateResult = this.debugModeGate(tool.name);
      if (gateResult.verdict === 'block') {
        return {
          ok: false,
          content: `Error: ${gateResult.message ?? 'Debug 模式要求先取证 (Step 2)'}`,
          errorCode: ErrorCodes.TOOL_EXEC_UNSAFE_BLOCKED,
        };
      }
    }

    const startedAt = Date.now();
    let result: ToolResult;
    // M5-B3 / WP-06 · 编辑类工具按目标路径串行：多文件 apply_patch 按排序后的
    // 路径依次加锁（全局固定顺序避免死锁），同路径写入永不交错。
    // M6-2 · D-07：锁 key 先按 workspaceRoot 解析并 realpath 归一，相对/绝对/软链写法命中同一把锁。
    const rawTargets = EDIT_TOOL_NAMES.has(tool.name)
      ? extractEditTargets(tool.name, opts.args as Record<string, unknown> | undefined)
      : [];
    const resolvedTargets = await Promise.all(
      rawTargets.map((t) => resolveLockPath(t, opts.workspaceRoot).catch(() => undefined)),
    );
    const lockTargets = Array.from(new Set(resolvedTargets.filter((x): x is string => Boolean(x)))).sort();
    const releasePathLocks: Array<() => void> = [];
    const releaseAllLocks = (): void => {
      for (const release of releasePathLocks.splice(0).reverse()) {
        try { release(); } catch { /* ignore */ }
      }
    };
    try {
      for (const target of lockTargets) {
        releasePathLocks.push(await acquirePathLock(target));
      }
    } catch (e) {
      releaseAllLocks();
      return {
        ok: false,
        content: `Error: 获取写锁失败：${String(e)}`,
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    // M6-2 · D-07：withTimeout 只竞速不取消，超时后底层写入可能仍在进行；
    // 此时锁必须等底层 Promise settle 后再释放，否则同路径下一个写入会与之交错。
    let pendingExec: Promise<unknown> | undefined;
    // terminalMode 只允许由用户审批决策（「终端运行」）注入，绝不允许来自模型参数：
    // 模型自带 terminalMode='user_visible' 会绕过 OS 沙箱，属于权限提升。
    let sanitizedArgs = opts.args;
    if (tool.name === 'bash' && opts.args && typeof opts.args === 'object') {
      const rest = { ...(opts.args as Record<string, unknown>) };
      delete rest.terminalMode;
      sanitizedArgs = rest;
    }
    const execArgs = redirectToUserTerminal && tool.name === 'bash'
      ? { ...(sanitizedArgs as Record<string, unknown>), terminalMode: 'user_visible' }
      : sanitizedArgs;
    try {
      const execPromise = tool.execute(execArgs, ctx);
      pendingExec = execPromise;
      result =
        timeoutMs === undefined
          ? await execPromise
          : await withTimeout(
              execPromise,
              timeoutMs,
              `工具 "${tool.name}" 执行超时（${timeoutMs}ms）`,
            );
      pendingExec = undefined;
      log.debug(
        {
          tool: tool.name,
          ok: result.ok,
          durationMs: Date.now() - startedAt,
        },
        'tool executed',
      );
    } catch (e) {
      const err = toAgentError(e, ErrorCodes.TOOL_EXEC_FAILED);
      // 假阴性消除：withTimeout 只竞速、不取消底层 Promise，本地 fs 写入可能在超时判定后才落盘。
      // 给声明了 verifyTimeoutSuccess 的工具一次回查机会——确认已生效则改判成功，
      // 避免把「其实写成了」误报为超时（如 write_file 假超时）。
      let verdict: ToolResult | null = null;
      if (err.code === ErrorCodes.TOOL_EXEC_TIMEOUT && tool.verifyTimeoutSuccess) {
        try {
          verdict = await tool.verifyTimeoutSuccess(execArgs as never, ctx, startedAt);
        } catch (ve) {
          log.warn({ tool: tool.name, err: String(ve) }, 'verifyTimeoutSuccess threw');
        }
      }
      if (verdict) {
        result = verdict;
        log.info(
          { tool: tool.name, durationMs: Date.now() - startedAt },
          'tool timed out but verified actually applied; reclassified as success',
        );
      } else {
        log.warn(
          {
            tool: tool.name,
            code: err.code,
            durationMs: Date.now() - startedAt,
            err: truncate(err.message ?? String(err), 240),
          },
          'tool execution failed',
        );
        result = {
          ok: false,
          content: `Error: ${err.message}`,
          errorCode: err.code,
        };
      }
    }

    if (!result.ok) {
      // 业务性失败（ok:false 结果，不抛异常）：如 write_file 覆盖保护/路径校验、
      // search_replace 未匹配、bash 非 0 退出。此前只进 LLM 上下文与 UI 卡片，
      // 运行时日志完全静默 → “看得到失败、日志查不到”的可观测性缺口。
      log.warn(
        {
          tool: tool.name,
          code: result.errorCode,
          durationMs: Date.now() - startedAt,
          argsPreview: truncate(safeStringify(opts.args), 200),
          resultPreview: truncate(result.content ?? '', 240),
        },
        'tool execution failed (result)',
      );
    }

    // Hook: post_tool_call（不阻断，异常仅记日志）
    if (this.hookManager) {
      const postPayload: PostToolCallPayload = {
        event: 'post_tool_call',
        taskId: opts.taskId,
        timestamp: Date.now(),
        toolName: tool.name,
        safetyLevel: effectiveSafetyLevel(tool, opts.args),
        toolCallId: opts.toolCallId,
        ok: result.ok,
        resultPreview: truncate(result.content ?? '', 2000),
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        durationMs: Date.now() - startedAt,
      };
      try {
        await this.hookManager.emit(postPayload, opts.signal);
      } catch (e) {
        log.warn({ tool: tool.name, err: String(e) }, 'post_tool_call hook failed');
      }
    }

    // 审计日志（v1.8.0）
    if (this.auditSink) {
      const auditEntry: ApprovalAuditEntry = {
        timestamp: new Date().toISOString(),
        toolName: tool.name,
        safetyLevel: effectiveSafetyLevel(tool, opts.args),
        // 交互类工具虽然策略表算出 'confirm'，但它没走审批门（执行本身即征询），
        // 记成 'confirm' 会让审计日志读起来像「用户确认过」。记 'auto' 才是事实。
        decision: needsApproval
          ? 'confirm'
          : tool.interactive
            ? 'auto'
            : (approvalResult.decision as 'deny' | 'auto'),
        approved: result.ok,
        reason: approvalResult.reason,
        argsPreview: truncate(safeStringify(opts.args), 200),
        durationMs: Date.now() - startedAt,
        // 失败原因可回溯（如 bash 非 0 退出 = TOOL.EXEC.FAILED；用户拒绝审批另见 decision）
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      };
      try {
        await this.auditSink.append(auditEntry);
      } catch (e) {
        log.warn({ tool: tool.name, err: String(e) }, 'audit append failed');
      }
    }

    // §8.11.2 补全 · 写类工具成功后刷新 FileStateCache（详见 refreshFileStateCacheAfterWrite 注释）：
    // 此前写路径从不更新缓存 → read_file 后同文件连续编辑的第二次必误报 PATCH.CONFLICT（自写当外写）。
    // 必须 await：串行执行的下一个写工具要在冲突检查前看到刷新后的 mtime。
    try {
      if (result.ok && opts.fileStateCache && EDIT_TOOL_NAMES.has(tool.name)) {
        const rawArgs = opts.args as Record<string, unknown> | undefined;
        const targets = extractEditTargets(tool.name, rawArgs);
        const removedRaw = result.display?.['removedFiles'];
        const removedSet = new Set(
          Array.isArray(removedRaw)
            ? removedRaw.filter((x): x is string => typeof x === 'string')
            : [],
        );
        for (const fp of targets) {
          await refreshFileStateCacheAfterWrite(opts.fileStateCache, fp, {
            ...(opts.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {}),
            ...(tool.name === 'delete_file' || removedSet.has(fp) ? { removed: true } : {}),
            // M5-B3 · 记下“谁写的”：其他 owner（并行子代理）的陈旧写入必须能被判为冲突
            owner: opts.taskId,
          });
        }
      }

      return result;
    } finally {
      if (pendingExec) {
        // 超时/异常路径：等底层执行真正结束再放锁（execute 抛错同样视为结束）。
        // 兜底：底层永不 settle（挂死）时最多再持有 LOCK_HOLD_AFTER_TIMEOUT_MS，避免该路径永久排队。
        const guard = setTimeout(releaseAllLocks, LOCK_HOLD_AFTER_TIMEOUT_MS);
        guard.unref?.();
        void pendingExec.then(releaseAllLocks, releaseAllLocks).finally(() => clearTimeout(guard));
      } else {
        releaseAllLocks();
      }
    }
  }
}

// ─────────── helpers ───────────

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new AgentError({ code: ErrorCodes.TOOL_EXEC_TIMEOUT, message }));
    }, ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function safeStringify(v: unknown): string {
  try {
    return truncate(JSON.stringify(v) ?? '', 4000);
  } catch {
    return '';
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `… (truncated, total ${s.length} chars)`;
}

// ApprovalAuditEntry/ApprovalAuditSink 已移至独立的 approval-audit.ts
