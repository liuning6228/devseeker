/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * submit_review 工具（v3.1.0 · 评审任务专用）
 *
 * 非 owner 成员完成评审任务后，把 verdict/findings 写回任务板；
 * 评审任务在缺少本工具结论时不能成功结束。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface SubmitReviewArgs {
  verdict: 'approved' | 'changes_requested';
  findings: string[];
  /** 可选：评审覆盖的文件 */
  files?: string[];
  /** 可选：验证命令/测试证据 */
  tests?: string[];
}

export interface SubmitReviewOutcome {
  ok: boolean;
  message: string;
}

export interface SubmitReviewDeps {
  submit(req: {
    agentId?: string;
    verdict: 'approved' | 'changes_requested';
    findings: string[];
    files?: string[];
    tests?: string[];
  }): Promise<SubmitReviewOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['approved', 'changes_requested'],
      description: '评审结论：approved = 可接受；changes_requested = 需要修改。',
    },
    findings: {
      type: 'array',
      items: { type: 'string' },
      description: '评审发现（指向文件/行号/接口/测试证据）；approved 也至少写一条核验结论。',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：本次评审覆盖的文件。',
    },
    tests: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：验证命令或测试证据。',
    },
  },
  required: ['verdict', 'findings'],
  additionalProperties: false,
} as const;

export class SubmitReviewTool implements ITool<SubmitReviewArgs, ToolResult> {
  readonly name = 'submit_review';
  readonly description =
    'Submit your review verdict for a review task. Write the verdict and findings back to the task board. '
    + 'This is required before a review task can finish; do not modify the owner\'s code.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: SubmitReviewDeps) {}

  async execute(args: SubmitReviewArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    if (args?.verdict !== 'approved' && args?.verdict !== 'changes_requested') {
      return {
        ok: false,
        content: 'Error: verdict 必须是 approved 或 changes_requested',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (!Array.isArray(args.findings) || args.findings.length === 0
      || args.findings.some((x) => typeof x !== 'string' || !x.trim())) {
      return {
        ok: false,
        content: 'Error: findings 必须是非空字符串数组',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.files !== undefined
      && (!Array.isArray(args.files) || args.files.some((x) => typeof x !== 'string'))) {
      return {
        ok: false,
        content: 'Error: files 必须是字符串数组',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.tests !== undefined
      && (!Array.isArray(args.tests) || args.tests.some((x) => typeof x !== 'string'))) {
      return {
        ok: false,
        content: 'Error: tests 必须是字符串数组',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    const outcome = await this.deps.submit({
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      verdict: args.verdict,
      findings: args.findings.map((x) => x.trim()).filter(Boolean),
      ...(args.files && args.files.length > 0 ? { files: args.files.map((x) => x.trim()).filter(Boolean) } : {}),
      ...(args.tests && args.tests.length > 0 ? { tests: args.tests.map((x) => x.trim()).filter(Boolean) } : {}),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    return { ok: true, content: outcome.message, display: { verdict: args.verdict } };
  }
}
