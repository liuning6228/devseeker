/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * start_group_review（v3.5.0 · Leader 与团队成员均可）
 *
 * 发起一次团队群聊评审轮次：只读收集成员意见，完成后由 Leader 汇总并发布任务。
 * 与普通 send_message 群任务不同，评审有轮次、屏障和结构化汇总。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface StartGroupReviewArgs {
  topic: string;
  /** 参与者：成员名/角色/id；缺省从 topic 的 @ 中解析 */
  participants?: string[];
  /** 发起人自己的意见（成员发起时避免给自己派发任务） */
  initiatorStatement?: string;
  /** 等待意见的毫秒数（默认 10 分钟，10s-30min） */
  deadlineMs?: number;
  /** tasks=总结后必须发布任务；summary=只总结 */
  expectedOutcome?: 'summary' | 'tasks';
  /** 是否并行派发评审任务（默认 true） */
  parallel?: boolean;
}

export interface StartGroupReviewOutcome {
  ok: boolean;
  roundId?: string;
  message: string;
}

export interface StartGroupReviewDeps {
  start(req: {
    callerAgentId?: string;
    topic: string;
    participants?: string[];
    initiatorStatement?: string;
    deadlineMs: number;
    expectedOutcome: 'summary' | 'tasks';
    parallel: boolean;
  }): Promise<StartGroupReviewOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    topic: {
      type: 'string',
      description: '评审主题/需要成员回答的问题。可用 @成员名 指定参与者。',
    },
    participants: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：参与者（成员名/角色/id）。缺省从 topic 的 @ 中解析。',
    },
    initiatorStatement: {
      type: 'string',
      description: '可选：发起人自己的意见；会作为第一条评审意见记录。',
    },
    deadlineMs: {
      type: 'number',
      description: '可选：等待意见的毫秒数（默认 600000，范围 10000-1800000）。',
    },
    expectedOutcome: {
      type: 'string',
      enum: ['summary', 'tasks'],
      description: 'tasks=总结后必须发布任务（默认）；summary=只总结。',
    },
    parallel: {
      type: 'boolean',
      description: '是否并行派发评审任务（默认 true）。',
    },
  },
  required: ['topic'],
  additionalProperties: false,
} as const;

const MIN_DEADLINE_MS = 10_000;
const MAX_DEADLINE_MS = 30 * 60_000;
const DEFAULT_DEADLINE_MS = 10 * 60_000;

export class StartGroupReviewTool implements ITool<StartGroupReviewArgs, ToolResult> {
  readonly name = 'start_group_review';
  readonly description =
    'Start a read-only team review round in the team group chat. Any team member may start it. '
    + 'Members give structured opinions; the host waits for all participants (or the deadline) and '
    + 'then sends ONE summary request to the Leader, who must summarize and publish tasks. '
    + 'Use this instead of a normal group message when you need a real review.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';

  constructor(private readonly deps: StartGroupReviewDeps) {}

  async execute(args: StartGroupReviewArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const topic = typeof args?.topic === 'string' ? args.topic.trim() : '';
    if (!topic) {
      return { ok: false, content: 'Error: topic 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args.participants !== undefined
      && (!Array.isArray(args.participants)
        || args.participants.some((p) => typeof p !== 'string' || !p.trim()))) {
      return {
        ok: false,
        content: 'Error: participants 必须是非空字符串数组',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.initiatorStatement !== undefined && typeof args.initiatorStatement !== 'string') {
      return {
        ok: false,
        content: 'Error: initiatorStatement 必须是字符串',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.expectedOutcome !== undefined
      && args.expectedOutcome !== 'summary'
      && args.expectedOutcome !== 'tasks') {
      return {
        ok: false,
        content: 'Error: expectedOutcome 必须是 summary 或 tasks',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.parallel !== undefined && typeof args.parallel !== 'boolean') {
      return { ok: false, content: 'Error: parallel 必须是布尔值', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const deadlineMs = args.deadlineMs === undefined
      ? DEFAULT_DEADLINE_MS
      : Math.min(MAX_DEADLINE_MS, Math.max(MIN_DEADLINE_MS, Math.floor(args.deadlineMs)));
    if (args.deadlineMs !== undefined && !Number.isFinite(args.deadlineMs)) {
      return { ok: false, content: 'Error: deadlineMs 必须是数字', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }

    const outcome = await this.deps.start({
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
      topic,
      ...(args.participants && args.participants.length > 0
        ? { participants: args.participants.map((p) => p.trim()) }
        : {}),
      ...(args.initiatorStatement?.trim()
        ? { initiatorStatement: args.initiatorStatement.trim() }
        : {}),
      deadlineMs,
      expectedOutcome: args.expectedOutcome ?? 'tasks',
      parallel: args.parallel !== false,
    });
    if (!outcome.ok) {
      return { ok: false, content: `Error: ${outcome.message}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
    }
    return {
      ok: true,
      content: outcome.message,
      ...(outcome.roundId ? { display: { roundId: outcome.roundId } } : {}),
    };
  }
}
