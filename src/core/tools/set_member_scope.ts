/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * set_member_scope 工具（v2.8.8 · Leader 专属）
 *
 * 团队成员的写作用域由**主智能体**按分工设置/调整，而不是让用户手改配置：
 * - 方案里的 scope 可能缺失或需要随任务变化；
 * - 修改后必须由宿主落库、重建成员运行时，直接改 sqlite 会被内存快照覆盖。
 *
 * 仅团队模式的 Leader 可用；成员拿不到（见 MEMBER_EXCLUSIVE_DENY）。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface SetMemberScopeArgs {
  /** 成员标识：成员名 / 角色 / member id / 物化 agent 名，任一可命中 */
  member: string;
  /** 允许写入的相对路径或 glob；空数组 = 收回写权限（只读） */
  scope: string[];
  /** 调整原因（写入工作事件，便于审计） */
  reason?: string;
}

export interface SetMemberScopeOutcome {
  ok: boolean;
  message: string;
  /** 生效后的作用域（空数组 = 只读） */
  scope?: string[];
}

export interface SetMemberScopeDeps {
  setScope(req: {
    member: string;
    scope: string[];
    reason?: string;
    /** 调用方 agentId（宿主据此拒绝非 Leader 调用） */
    callerAgentId?: string;
  }): Promise<SetMemberScopeOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    member: {
      type: 'string',
      description: '目标成员：成员名、角色、member id 或物化 agent 名（如 team...-expert1）任一可命中。',
    },
    scope: {
      type: 'array',
      items: { type: 'string' },
      description:
        '允许写入的相对工作区路径或 glob（如 "src/core"、"src/**/*.ts"）。空数组 = 收回写权限（只读）。',
    },
    reason: {
      type: 'string',
      description: '可选：为什么调整该成员的写作用域（写入工作事件，便于审计）。',
    },
  },
  required: ['member', 'scope'],
  additionalProperties: false,
} as const;

export class SetMemberScopeTool implements ITool<SetMemberScopeArgs, ToolResult> {
  readonly name = 'set_member_scope';
  readonly description =
    'Set or revoke a team member\'s writable scope. Use this when a member needs to edit files '
    + '(the plan scope may be missing or outdated). Changes take effect immediately: the host '
    + 'persists the scope, regenerates the member definition and recreates its runtime. '
    + 'Only the team Leader can use this tool. Passing an empty scope makes the member read-only.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: SetMemberScopeDeps) {}

  async execute(args: SetMemberScopeArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const member = typeof args?.member === 'string' ? args.member.trim() : '';
    if (!member) {
      return { ok: false, content: 'Error: member 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (!Array.isArray(args?.scope) || args.scope.some((s) => typeof s !== 'string')) {
      return { ok: false, content: 'Error: scope 必须是字符串数组', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const scope = args.scope.map((s) => s.trim()).filter(Boolean);
    if (args.reason !== undefined && typeof args.reason !== 'string') {
      return { ok: false, content: 'Error: reason 必须是字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }

    const outcome = await this.deps.setScope({
      member,
      scope,
      ...(args.reason ? { reason: args.reason } : {}),
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    return {
      ok: true,
      content: outcome.message,
      display: { member, scope: outcome.scope ?? scope },
    };
  }
}
