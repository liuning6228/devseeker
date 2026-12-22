/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * report_task_evidence 工具（v3.1.0 · 团队成员专用）
 *
 * 任务带 acceptance/testCommand 时，成员必须在结束前提交验收证据；
 * 运行时会把“缺少证据”视为任务失败，避免只用一句“完成”收口。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface ReportTaskEvidenceArgs {
  /** 逐条对应 acceptance 的结果 */
  acceptanceResults: string[];
  /** 可选：实际执行的验证命令 */
  testCommand?: string;
  /** 可选：验证输出/结果摘要 */
  testResult?: string;
  /** 可选：改动的文件/行号证据 */
  files?: string[];
}

export interface ReportTaskEvidenceOutcome {
  ok: boolean;
  message: string;
}

export interface ReportTaskEvidenceDeps {
  report(req: {
    agentId?: string;
    acceptanceResults: string[];
    testCommand?: string;
    testResult?: string;
    files?: string[];
  }): Promise<ReportTaskEvidenceOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    acceptanceResults: {
      type: 'array',
      items: { type: 'string' },
      description: '逐条对应任务 acceptance 的验证结果/证据（文件、行号、命令输出）。',
    },
    testCommand: {
      type: 'string',
      description: '可选：实际执行的测试/构建命令。',
    },
    testResult: {
      type: 'string',
      description: '可选：测试/构建结果摘要（通过/失败、关键输出）。',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：改动文件或关键证据文件。',
    },
  },
  required: ['acceptanceResults'],
  additionalProperties: false,
} as const;

export class ReportTaskEvidenceTool
  implements ITool<ReportTaskEvidenceArgs, ToolResult> {
  readonly name = 'report_task_evidence';
  readonly description =
    'Report acceptance evidence for your current task before finishing. Required when the task has '
    + 'acceptance criteria or a test command. Include results per acceptance item and the test command/output.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: ReportTaskEvidenceDeps) {}

  async execute(args: ReportTaskEvidenceArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    if (!Array.isArray(args?.acceptanceResults) || args.acceptanceResults.length === 0
      || args.acceptanceResults.some((x) => typeof x !== 'string' || !x.trim())) {
      return {
        ok: false,
        content: 'Error: acceptanceResults 必须是非空字符串数组',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.testCommand !== undefined && typeof args.testCommand !== 'string') {
      return {
        ok: false,
        content: 'Error: testCommand 必须是字符串',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.testResult !== undefined && typeof args.testResult !== 'string') {
      return {
        ok: false,
        content: 'Error: testResult 必须是字符串',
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
    const outcome = await this.deps.report({
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      acceptanceResults: args.acceptanceResults.map((x) => x.trim()).filter(Boolean),
      ...(args.testCommand?.trim() ? { testCommand: args.testCommand.trim() } : {}),
      ...(args.testResult?.trim() ? { testResult: args.testResult.trim() } : {}),
      ...(args.files && args.files.length > 0 ? { files: args.files.map((x) => x.trim()).filter(Boolean) } : {}),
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
