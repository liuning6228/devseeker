/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * confirm_task 工具（v3.2.0 · 团队成员专用）
 *
 * 成员开工前把「任务理解 / 计划 / 风险」确认给 Leader，形成可追踪的
 * task meta 与主↔成员聊天记录；有疑问时引导走 request_clarification。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface ConfirmTaskArgs {
  /** 对任务目标与边界的理解 */
  understanding: string;
  /** 计划步骤/改动点 */
  plan: string[];
  /** 预计涉及的文件/模块 */
  files?: string[];
  /** 风险或假设 */
  risks?: string[];
  /** 仍有疑问的点；非空时应改用 request_clarification */
  questions?: string[];
}

export interface ConfirmTaskOutcome {
  ok: boolean;
  message: string;
}

export interface ConfirmTaskDeps {
  confirm(req: {
    agentId?: string;
    understanding: string;
    plan: string[];
    files?: string[];
    risks?: string[];
    questions?: string[];
  }): Promise<ConfirmTaskOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    understanding: {
      type: 'string',
      description: '用一两句话说明你对任务目标、边界和验收标准的理解。',
    },
    plan: {
      type: 'array',
      items: { type: 'string' },
      description: '计划步骤或改动点（按顺序）。',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：预计涉及的文件/模块。',
    },
    risks: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：风险、假设或兼容性注意事项。',
    },
    questions: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：仍有疑问的点。非空时请改用 request_clarification 等待答复。',
    },
  },
  required: ['understanding', 'plan'],
  additionalProperties: false,
} as const;

export class ConfirmTaskTool implements ITool<ConfirmTaskArgs, ToolResult> {
  readonly name = 'confirm_task';
  readonly description =
    'Confirm your understanding and plan for the current task before writing code. '
    + 'This records the confirmation on the task board and posts it to the Leader conversation. '
    + 'If you still have questions, use request_clarification instead of guessing.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: ConfirmTaskDeps) {}

  async execute(args: ConfirmTaskArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const understanding = typeof args?.understanding === 'string' ? args.understanding.trim() : '';
    if (!understanding) {
      return {
        ok: false,
        content: 'Error: understanding 必须是非空字符串',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (!Array.isArray(args.plan) || args.plan.length === 0
      || args.plan.some((x) => typeof x !== 'string' || !x.trim())) {
      return {
        ok: false,
        content: 'Error: plan 必须是非空字符串数组',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    const parseList = (raw: unknown): string[] | null => {
      if (raw === undefined) return [];
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string' || !x.trim())) {
        return null;
      }
      return [...new Set(raw.map((x) => x.trim()))];
    };
    const files = parseList(args.files);
    const risks = parseList(args.risks);
    const questions = parseList(args.questions);
    if (files === null || risks === null || questions === null) {
      return {
        ok: false,
        content: 'Error: files/risks/questions 必须是非空字符串数组',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    const outcome = await this.deps.confirm({
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      understanding,
      plan: args.plan.map((x) => x.trim()),
      ...(files.length > 0 ? { files } : {}),
      ...(risks.length > 0 ? { risks } : {}),
      ...(questions.length > 0 ? { questions } : {}),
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
