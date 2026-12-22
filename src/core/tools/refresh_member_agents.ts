/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * refresh_member_agents 工具（v3.4.0 · Leader 专用）
 *
 * 按当前方案重新物化团队成员的 AGENT.md，但不重建团队、不清空任务板/历史。
 * 默认只刷新“未手改”的旧模板；手改过的定义需要 overwriteModified=true 才覆盖。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface RefreshMemberAgentsArgs {
  /** 可选：只刷新指定成员（成员名/角色/id/物化 agent 名）；缺省刷新全队 */
  agent?: string;
  /** 覆盖被用户手改/无法识别的 AGENT.md（默认 false，只返回阻塞列表） */
  overwriteModified?: boolean;
}

export interface RefreshMemberAgentsOutcome {
  ok: boolean;
  message: string;
}

export interface RefreshMemberAgentsDeps {
  refresh(req: {
    callerAgentId?: string;
    agent?: string;
    overwriteModified: boolean;
  }): Promise<RefreshMemberAgentsOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    agent: {
      type: 'string',
      description: '可选：只刷新该成员（成员名/角色/member id/物化 agent 名）。缺省刷新全队。',
    },
    overwriteModified: {
      type: 'boolean',
      description: '是否覆盖被用户手改/无法识别的 AGENT.md（默认 false，只报告不覆盖）。',
    },
  },
  additionalProperties: false,
} as const;

export class RefreshMemberAgentsTool implements ITool<RefreshMemberAgentsArgs, ToolResult> {
  readonly name = 'refresh_member_agents';
  readonly description =
    'Refresh team members\' AGENT.md from the approved org plan without rebuilding the team. '
    + 'Keeps the task board and conversation history. By default only safely-upgradable generated '
    + 'definitions are rewritten; user-modified definitions are reported unless overwriteModified=true. '
    + 'Leader-only.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'workspace_write';

  constructor(private readonly deps: RefreshMemberAgentsDeps) {}

  async execute(args: RefreshMemberAgentsArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    if (args?.agent !== undefined && typeof args.agent !== 'string') {
      return { ok: false, content: 'Error: agent 必须是字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args?.overwriteModified !== undefined && typeof args.overwriteModified !== 'boolean') {
      return { ok: false, content: 'Error: overwriteModified 必须是布尔值', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const outcome = await this.deps.refresh({
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
      ...(args?.agent?.trim() ? { agent: args.agent.trim() } : {}),
      overwriteModified: args?.overwriteModified === true,
    });
    return outcome.ok
      ? { ok: true, content: outcome.message }
      : { ok: false, content: `Error: ${outcome.message}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
  }
}
