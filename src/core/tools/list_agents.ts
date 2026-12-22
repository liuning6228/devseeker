/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * list_agents 工具（v2.10.0 · Leader 专属）
 *
 * 让 Leader 在不激活任何成员的前提下查看团队成员状态：
 * 谁在跑、谁空闲、队列里有多少任务、任务板是否有阻塞。
 * 对齐 deepseek-harness 的 durable catalog / list_agents。
 *
 * 仅团队模式的 Leader 可用；成员拿不到（见 MEMBER_EXCLUSIVE_DENY）。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface ListAgentsArgs {
  /** 是否包含 paused/无运行时的成员（默认 true） */
  includeInactive?: boolean;
}

export interface ListAgentsOutcome {
  ok: boolean;
  message: string;
}

export interface ListAgentsDeps {
  list(req: { includeInactive: boolean; callerAgentId?: string }): Promise<ListAgentsOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    includeInactive: {
      type: 'boolean',
      description: '是否包含当前暂停/没有运行时的成员（默认 true）。',
    },
  },
  additionalProperties: false,
} as const;

export class ListAgentsTool implements ITool<ListAgentsArgs, ToolResult> {
  readonly name = 'list_agents';
  readonly description =
    'List your team roster and status. Leader sees live health/task-board details; '
    + 'a team member sees a scoped roster with each member\'s role, workstream and owned paths '
    + '(so it can ask the right owner). This never activates a member.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: ListAgentsDeps) {}

  async execute(args: ListAgentsArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    if (args?.includeInactive !== undefined && typeof args.includeInactive !== 'boolean') {
      return {
        ok: false,
        content: 'Error: includeInactive 必须是布尔值',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    const outcome = await this.deps.list({
      includeInactive: args?.includeInactive !== false,
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    return { ok: true, content: outcome.message };
  }
}
