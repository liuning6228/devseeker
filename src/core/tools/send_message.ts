/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * SendMessageTool —— 子代理间通信工具（Phase 5 Phase D · 方案四 Step 2）
 *
 * 允许主 Agent（或 coordinator）在子代理完成后继续向其发送消息。
 * 子代理恢复执行时复用之前的消息历史。
 *
 * 与 Claude Code 的 SendMessageTool 等价：
 * - `to` 参数匹配子代理的 agentId
 * - 子代理恢复包含之前对话历史的上下文
 *
 * 限制：
 * - 只能向同一 session 内派生过的子代理发送消息
 * - 子代理必须在"完成"状态（尚未清理）或"运行中"状态
 * - 不能发送给已被销毁的子代理
 *
 * DESIGN-1.md §4.8 · ROADMAP.md 方案四 Step 2
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface SendMessageArgs {
  /** 目标子代理的 agentId */
  to: string;
  /** 要发送的消息内容 */
  message: string;
  /** 可选：5-10 字摘要，用于 UI 展示 */
  summary?: string;
}

export interface SendMessageDeps {
  /** 根据 agentId 查找活跃的子代理 runner，返回 resume 函数 */
  findRunningAgent: (agentId: string, fromAgentId?: string) => {
    /** 恢复执行：传入新消息，返回结果 summary */
    resume: (message: string) => Promise<{ summary: string; toolCalls: number }>;
    /** 子代理描述 */
    description: string;
    /** 实际 agentId（调用方用成员名寻址时用于线程归属） */
    agentId?: string;
  } | undefined;
  /** 注册一个"可被 SendMessage"的子代理 */
  /* v2.1.6 · 已移除 `registerContinuableAgent` / `unregisterContinuableAgent`：
     它们在全仓零调用点，真正注册入口是 `AgentTool` 的 `onSpawned` 回调。
     保留空字段会让人误以为还有第二条注册链路。 */
  /**
   * 消息落库回调（协作开启时由 panel 注入）。
   *
   * 为什么只在**成功**后调用：发送失败的消息不应出现在聊天记录里，
   * 否则用户会看到一条“发了但对方没收到”的幽灵消息。
   *
   * **已知限制**：`ToolContext` 不携带 `agentId`（它只有 workspaceRoot / signal /
   * taskId / toolCallId），因此本回调无法得知真实发送者。当前由注入方假定
   * 发送者为 Leader。子 agent → 子 agent 的对话在接线前不保证归属正确。
   */
  onMessageSent?: (input: {
    /** v2.1.3 · 真实发送者（来自 `ToolContext.agentId`，缺省为 `leader`） */
    readonly from: string;
    readonly to: string;
    readonly message: string;
    /**
     * v2.3.9 · 可选返回值：`false` = 目标不存在/已归档（目前群聊用）。
     * 返回 `void` 视为成功（非群目标的行为不变）。
     */
  }) => boolean | void;
  /**
   * 发送守卫（设计 §7.3）：频率 / 长度 / 作用域 / 子直连用户。
   *
   * 设计上这 6 条守卫由 `collab/send-guard.ts` 的 `guardSend()` 实现，
   * 但那边一直零调用 —— 守卫形同虚设。
   * 未提供回调时完全放行（关闭态零变化）。
   */
  guardSend?: (input: {
    readonly from: string;
    readonly to: string;
    readonly message: string;
  }) => {
    readonly allowed: boolean;
    readonly reason?: string;
  };
}

const parameters = {
  type: 'object',
  properties: {
    to: {
      type: 'string',
      description:
        '目标：子代理 agentId（来自 Agent 工具返回的 agentId）、`leader`（主智能体），'
        + '或 `group--<groupId>`（往自己所在的群聊发言；Leader 与群成员可用）。'
        + '当你卡住、需要裁决、或需要汇报进展时，发给 `leader`。'
        + '跨域接口问题优先发给你所在团队的对应 owner。',
    },
    message: {
      type: 'string',
      description: '要发送给子代理的继续指令（如 "继续调研，现在看具体实现"）',
    },
    summary: {
      type: 'string',
      description: '5-10 字摘要，UI 预览用',
    },
  },
  required: ['to', 'message'],
  additionalProperties: false,
} as const;

export class SendMessageTool implements ITool<SendMessageArgs, ToolResult> {
  readonly name = 'send_message';
  readonly description =
    'Send a message to another agent. Two directions are supported: '
    + '(a) to a subagent by its agentId — it resumes with its existing context; '
    + '(b) to `leader` (the main agent) — use this when you are blocked, need a '
    + 'decision, or want to report progress. Messages to `leader` are delivered at '
    + 'the next turn boundary and appear in the team chat window.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';
  /** v3.9.3 · 对子代理 resume 是同步等待整轮执行，默认 30s 会把正常成员任务误杀（与 assign_task 对齐） */
  readonly executionTimeoutMs = 620_000;

  constructor(private readonly deps: SendMessageDeps) {}

  async execute(args: SendMessageArgs, ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args !== 'object') {
      return { ok: false, content: 'Error: 参数必须为对象', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (typeof args.to !== 'string' || !args.to.trim()) {
      return { ok: false, content: 'Error: to 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (typeof args.message !== 'string' || !args.message.trim()) {
      return { ok: false, content: 'Error: message 不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }

    // v2.1.3 · 真实发送者：主 loop = leader，子代理 = agent-<hex>
    const from = ctx.agentId ?? 'leader';

    // v2.1.2 · 发送守卫（设计 §7.3）。先守后发：被拦的消息不投递、不落库。
    const guard = this.deps.guardSend?.({ from, to: args.to.trim(), message: args.message });
    if (guard && !guard.allowed) {
      return {
        ok: false,
        content: `Error: 发送被拒绝 —— ${guard.reason ?? '未通过发送守卫'}`,
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }

    // v1.6 · 不允许发给自己（后台子代理曾因 agentId 缺失退化成 leader→leader 自聊）
    if (from === args.to.trim()) {
      return {
        ok: false,
        content: 'Error: 不能给自己发消息（from 与 to 相同）',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }

    // 群聊：`to` 可以是 `group--<groupId>`。
    //
    // 群不是一个可 resume 的 agent，所以不走 findRunningAgent；消息写入群线程后，
    // 宿主（panel）会：
    //   - Leader 发的消息 → 串行派发给群内每个成员（v2.7.3 群聊派发），
    //   - 成员发的消息 → 只通知 Leader（不扇出给其他成员，避免群内互刷）。
    const target = args.to.trim();
    if (target.startsWith('group--')) {
      let delivered = true;
      try {
        const r = this.deps.onMessageSent?.({ from, to: target, message: args.message });
        // v2.3.9 · 群不存在/已归档时不能谎报成功（宿主返回 false）
        if (r === false) delivered = false;
      } catch {
        delivered = false;
      }
      if (!delivered) {
        return {
          ok: false,
          content: `Error: 群聊 ${target} 不存在或已归档，消息未发送`,
          errorCode: ErrorCodes.TOOL_EXEC_FAILED,
        };
      }
      return {
        ok: true,
        content: [
          `<group_message_sent to="${escapeAttr(target)}"/>`,
          '（消息已写入群聊，并已派发给群内成员（串行执行）；成员的回报会出现在群窗口。需要单独追问时再用 send_message 指定 agentId。）',
        ].join('\n'),
      };
    }

    // v1.6 · 发给主智能体：Leader 没有可 resume 的 runner，不能走 findRunningAgent。
    // 消息交给 `onMessageSent` 写进线程 + Leader 邮箱（唯一消费点是 SP-1 轮边界），
    // 宿主在 Leader 空闲时会唤醒一轮（FR-2.4 R3/R5）。
    const LEADER_TARGETS = new Set(['leader', 'main', '主智能体']);
    if (LEADER_TARGETS.has(target)) {
      // v1.6 · 别名归一后再判自聊：`to='main'` 且 `from='leader'` 时 
      // 上面的字面量比较会放过，归一后会变成 leader → leader 的幽灵消息。
      if (LEADER_TARGETS.has(from)) {
        return {
          ok: false,
          content: 'Error: 主智能体不需要给自己发消息（from 与 to 指向同一个 Leader）',
          errorCode: ErrorCodes.TOOL_ARGS_INVALID,
        };
      }
      let delivered = true;
      try {
        const r = this.deps.onMessageSent?.({ from, to: 'leader', message: args.message });
        if (r === false) delivered = false;
      } catch {
        delivered = false;
      }
      if (!delivered) {
        return {
          ok: false,
          content: 'Error: 消息未能投递给主智能体（线程写入失败）',
          errorCode: ErrorCodes.TOOL_EXEC_FAILED,
        };
      }
      return {
        ok: true,
        content: [
          '<leader_message_sent/>',
          '（消息已投递给主智能体，它会在下一个轮边界处理。）',
        ].join('\n'),
      };
    }

    const agent = this.deps.findRunningAgent(args.to.trim(), from);
    if (!agent) {
      return {
        ok: false,
        content: `Error: 未找到 agentId="${args.to}" 的可继续子代理。可能已超出生命期或被销毁。请检查 agentId 是否正确。`,
        errorCode: ErrorCodes.SUBAGENT_INVOCATION_INVALID,
      };
    }

    try {
      const result = await agent.resume(args.message);
      // 成功后再落库（ThreadStore）：失败不写，避免幽灵消息。
      // 用实际 agentId 落库：Leader 可能用成员名寻址，必须归到同一 DM 线程。
      try {
        this.deps.onMessageSent?.({
          from,
          to: agent.agentId ?? args.to.trim(),
          message: args.message,
        });
      } catch {
        // 落库失败不能影响工具结果：聊天记录是旁路，不是主链路
      }
      const content = [
        `<send_message to="${escapeAttr(args.to)}">`,
        result.summary,
        result.toolCalls > 0 ? `\n[tool calls: ${result.toolCalls}]` : '',
        `</send_message>`,
        '',
        '（以上是子代理继续执行后的回报摘要。）',
      ].join('\n');
      return { ok: true, content };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, content: `Error: 继续子代理 ${args.to} 失败 - ${msg}`, errorCode: ErrorCodes.SUBAGENT_FAILED };
    }
  }
}

function escapeAttr(s: string): string {
  return s.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
