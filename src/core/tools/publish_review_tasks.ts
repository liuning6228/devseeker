/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * publish_review_tasks（v3.5.0 · Leader 专用）
 *
 * 评审轮次收集完成后，Leader 用本工具一次性提交总结并发布任务。
 * 成员没有 assign_task 权限，因此任务发布只能由 Leader 完成。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface ReviewTaskDraft {
  agent: string;
  task: string;
  acceptance?: string[];
  relevantPaths?: string[];
  interfaces?: string[];
  testCommand?: string;
  dependsOn?: string[];
}

export interface PublishReviewTasksArgs {
  roundId: string;
  summary: string;
  tasks?: ReviewTaskDraft[];
}

export interface PublishReviewTasksOutcome {
  ok: boolean;
  message: string;
  taskIds?: string[];
}

export interface PublishReviewTasksDeps {
  publish(req: {
    callerAgentId?: string;
    roundId: string;
    summary: string;
    tasks?: ReviewTaskDraft[];
  }): Promise<PublishReviewTasksOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    roundId: { type: 'string', description: '评审轮次 id（[评审汇总请求] 中给出）。' },
    summary: { type: 'string', description: 'Leader 的评审结论：共识/分歧/风险/决策。' },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: '目标成员（成员名/角色/id）。' },
          task: { type: 'string', description: '任务描述。' },
          acceptance: { type: 'array', items: { type: 'string' } },
          relevantPaths: { type: 'array', items: { type: 'string' } },
          interfaces: { type: 'array', items: { type: 'string' } },
          testCommand: { type: 'string' },
          dependsOn: { type: 'array', items: { type: 'string' } },
        },
        required: ['agent', 'task'],
        additionalProperties: false,
      },
      description: '要发布的任务；expectedOutcome=summary 时可省略。',
    },
  },
  required: ['roundId', 'summary'],
  additionalProperties: false,
} as const;

export class PublishReviewTasksTool implements ITool<PublishReviewTasksArgs, ToolResult> {
  readonly name = 'publish_review_tasks';
  readonly description =
    'Leader-only: close a team review round with a summary and publish (assign) the resulting tasks. '
    + 'Call this after receiving [评审汇总请求]. For summary-only reviews tasks may be omitted. '
    + 'Members cannot use this tool.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';

  constructor(private readonly deps: PublishReviewTasksDeps) {}

  async execute(args: PublishReviewTasksArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const roundId = typeof args?.roundId === 'string' ? args.roundId.trim() : '';
    if (!roundId) {
      return { ok: false, content: 'Error: roundId 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!summary) {
      return { ok: false, content: 'Error: summary 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args.tasks !== undefined && !Array.isArray(args.tasks)) {
      return { ok: false, content: 'Error: tasks 必须是数组', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const outcome = await this.deps.publish({
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
      roundId,
      summary,
      ...(args.tasks && args.tasks.length > 0 ? { tasks: args.tasks } : {}),
    });
    return outcome.ok
      ? { ok: true, content: outcome.message, ...(outcome.taskIds ? { display: { roundId, taskIds: outcome.taskIds } } : {}) }
      : { ok: false, content: `Error: ${outcome.message}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
  }
}
