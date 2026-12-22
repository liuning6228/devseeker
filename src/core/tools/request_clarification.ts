/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * request_clarification 工具（v3.1.0 · 团队成员专用）
 *
 * 成员在任务理解/接口/验收存在歧义时，先向 Leader 提问并**暂停等待答复**，
 * 收到答复后再继续；超时则要求成员停止，不得猜测执行。
 *
 * 与 send_message 的区别：send_message 是异步投递；本工具会把成员任务
 * 暂停在澄清点，避免“问完继续猜着改”。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface RequestClarificationArgs {
  /** 需要 Leader 明确的问题 */
  question: string;
  /** 可选：已确认的事实/你的理解，帮助 Leader 快速回答 */
  context?: string;
  /** 等待答复的毫秒数（默认 300000，范围 10000-600000） */
  timeoutMs?: number;
}

export interface RequestClarificationOutcome {
  ok: boolean;
  message: string;
  answer?: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export interface RequestClarificationDeps {
  request(req: {
    agentId?: string;
    question: string;
    context?: string;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<RequestClarificationOutcome>;
}

const MIN_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 300_000;

const parameters = {
  type: 'object',
  properties: {
    question: {
      type: 'string',
      description: '需要 Leader 明确回答的问题（尽量具体到接口/字段/验收标准）。',
    },
    context: {
      type: 'string',
      description: '可选：你已经确认的事实、当前理解或候选方案，便于 Leader 快速裁决。',
    },
    timeoutMs: {
      type: 'number',
      description: `可选：等待答复的毫秒数（默认 ${DEFAULT_TIMEOUT_MS}，范围 ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}）。`,
    },
  },
  required: ['question'],
  additionalProperties: false,
} as const;

export class RequestClarificationTool
  implements ITool<RequestClarificationArgs, ToolResult> {
  readonly name = 'request_clarification';
  readonly description =
    'Ask the Leader a question and pause until it answers. Use this when the task, interface, '
    + 'acceptance, or domain context is ambiguous. Do NOT write files while waiting; if it times out, '
    + 'stop and report the open question instead of guessing. Only team members use this tool.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';
  /** 内部等待 Leader 答复最长 MAX_TIMEOUT_MS（600s）；默认 30s 会把澄清等待提前杀掉 */
  readonly executionTimeoutMs = MAX_TIMEOUT_MS + 5_000;

  constructor(private readonly deps: RequestClarificationDeps) {}

  async execute(args: RequestClarificationArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const question = typeof args?.question === 'string' ? args.question.trim() : '';
    if (!question) {
      return {
        ok: false,
        content: 'Error: question 必须是非空字符串',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.context !== undefined && typeof args.context !== 'string') {
      return {
        ok: false,
        content: 'Error: context 必须是字符串',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    const timeoutMs =
      args.timeoutMs === undefined
        ? DEFAULT_TIMEOUT_MS
        : Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(args.timeoutMs)));
    if (args.timeoutMs !== undefined && !Number.isFinite(args.timeoutMs)) {
      return {
        ok: false,
        content: 'Error: timeoutMs 必须是数字',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }

    const outcome = await this.deps.request({
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      question,
      ...(args.context ? { context: args.context } : {}),
      timeoutMs,
      signal: ctx.signal,
    });
    if (outcome.aborted) {
      return {
        ok: false,
        content: 'Error: 澄清等待已取消',
        errorCode: ErrorCodes.TASK_LOOP_ABORTED,
      };
    }
    if (outcome.timedOut) {
      return {
        ok: false,
        content:
          'Error: 等待 Leader 答复超时。请立即停止当前任务，不要猜测执行；'
          + '把未决问题整理成简短汇报，等 Leader 答复后再继续。',
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    return {
      ok: true,
      content: [
        '<clarification_answered>',
        outcome.answer ?? outcome.message,
        '</clarification_answered>',
        '（已收到 Leader 明确答复，可以按答复继续执行。）',
      ].join('\n'),
      display: { answer: outcome.answer ?? '' },
    };
  }
}
