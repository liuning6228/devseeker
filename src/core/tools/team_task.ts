/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队任务板工具（v3.2.0）
 *
 * Leader: 列出/查看/验收/驳回任务；成员: 只读查看自己的任务。
 * 对应 deepseek-harness 的 team_task_list/get/update 协议。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface TeamTaskListArgs {
  status?: string;
  agent?: string;
  limit?: number;
}

export interface TeamTaskListOutcome {
  ok: boolean;
  message: string;
}

export interface TeamTaskListDeps {
  list(req: {
    callerAgentId?: string;
    status?: string;
    agent?: string;
    limit: number;
  }): Promise<TeamTaskListOutcome>;
}

const listParameters = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      description:
        '可选：过滤状态 queued/running/waiting_clarification/done/in_review/accepted/changes_requested/failed/cancelled。',
    },
    agent: { type: 'string', description: '可选：按成员名/角色/id 过滤（成员只能看自己）。' },
    limit: { type: 'number', description: '可选：最多返回条数（默认 50，最大 200）。' },
  },
  additionalProperties: false,
} as const;

export class TeamTaskListTool implements ITool<TeamTaskListArgs, ToolResult> {
  readonly name = 'team_task_list';
  readonly description =
    'List team tasks with status, owner, review and evidence summary. '
    + 'Leader sees all tasks; a member sees only its own tasks. Read-only.';
  readonly parameters = listParameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: TeamTaskListDeps) {}

  async execute(args: TeamTaskListArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    if (args?.status !== undefined && typeof args.status !== 'string') {
      return { ok: false, content: 'Error: status 必须是字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args?.agent !== undefined && typeof args.agent !== 'string') {
      return { ok: false, content: 'Error: agent 必须是字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const limit = args?.limit === undefined
      ? 50
      : Math.min(200, Math.max(1, Math.floor(args.limit)));
    if (args?.limit !== undefined && !Number.isFinite(args.limit)) {
      return { ok: false, content: 'Error: limit 必须是数字', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const outcome = await this.deps.list({
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
      ...(args?.status ? { status: args.status.trim() } : {}),
      ...(args?.agent ? { agent: args.agent.trim() } : {}),
      limit,
    });
    return outcome.ok
      ? { ok: true, content: outcome.message }
      : { ok: false, content: `Error: ${outcome.message}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
  }
}

export interface TeamTaskGetArgs {
  taskId: string;
}

export interface TeamTaskGetOutcome {
  ok: boolean;
  message: string;
}

export interface TeamTaskGetDeps {
  get(req: { callerAgentId?: string; taskId: string }): Promise<TeamTaskGetOutcome>;
}

export class TeamTaskGetTool implements ITool<TeamTaskGetArgs, ToolResult> {
  readonly name = 'team_task_get';
  readonly description =
    'Get one team task with contract, acceptance evidence, confirmation, clarification and review verdict. '
    + 'Leader sees any task in the team; a member sees only its own.';
  readonly parameters = {
    type: 'object',
    properties: { taskId: { type: 'string', description: '任务 id（team_task_list 返回）。' } },
    required: ['taskId'],
    additionalProperties: false,
  } as const;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: TeamTaskGetDeps) {}

  async execute(args: TeamTaskGetArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
    if (!taskId) {
      return { ok: false, content: 'Error: taskId 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const outcome = await this.deps.get({
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
      taskId,
    });
    return outcome.ok
      ? { ok: true, content: outcome.message }
      : { ok: false, content: `Error: ${outcome.message}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
  }
}

export type TeamTaskAction = 'accept' | 'reject' | 'reopen' | 'cancel';

export interface TeamTaskUpdateArgs {
  taskId: string;
  action: TeamTaskAction;
  reason?: string;
  expectedRevision?: number;
}

export interface TeamTaskUpdateOutcome {
  ok: boolean;
  message: string;
}

export interface TeamTaskUpdateDeps {
  update(req: {
    callerAgentId?: string;
    taskId: string;
    action: TeamTaskAction;
    reason?: string;
    expectedRevision?: number;
  }): Promise<TeamTaskUpdateOutcome>;
}

const updateParameters = {
  type: 'object',
  properties: {
    taskId: { type: 'string', description: '任务 id。' },
    action: {
      type: 'string',
      enum: ['accept', 'reject', 'reopen', 'cancel'],
      description:
        'accept=验收通过；reject=要求修改；reopen=重新排队；cancel=终止失败/废弃任务（不再阻塞收口）。仅 Leader 可用。',
    },
    reason: { type: 'string', description: 'reject/reopen 时必填的原因；cancel 可选。' },
    expectedRevision: { type: 'number', description: '可选：乐观并发版本号（team_task_get 返回）。' },
  },
  required: ['taskId', 'action'],
  additionalProperties: false,
} as const;

export class TeamTaskUpdateTool implements ITool<TeamTaskUpdateArgs, ToolResult> {
  readonly name = 'team_task_update';
  readonly description =
    'Leader-only task board approval: accept, reject (changes_requested), reopen, or cancel a task. '
    + 'Cancel is for abandoned/failed tasks so they no longer block team close-out. '
    + 'Use expectedRevision from team_task_get to avoid overwriting newer work.';
  readonly parameters = updateParameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';

  constructor(private readonly deps: TeamTaskUpdateDeps) {}

  async execute(args: TeamTaskUpdateArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
    if (!taskId) {
      return { ok: false, content: 'Error: taskId 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (!['accept', 'reject', 'reopen', 'cancel'].includes(args.action)) {
      return {
        ok: false,
        content: 'Error: action 必须是 accept/reject/reopen/cancel',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.reason !== undefined && typeof args.reason !== 'string') {
      return { ok: false, content: 'Error: reason 必须是字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args.expectedRevision !== undefined
      && (!Number.isFinite(args.expectedRevision) || args.expectedRevision < 0)) {
      return { ok: false, content: 'Error: expectedRevision 必须是非负数字', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const outcome = await this.deps.update({
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
      taskId,
      action: args.action,
      ...(args.reason ? { reason: args.reason } : {}),
      ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
    });
    return outcome.ok
      ? { ok: true, content: outcome.message }
      : { ok: false, content: `Error: ${outcome.message}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
  }
}
