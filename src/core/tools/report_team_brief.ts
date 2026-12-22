/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * report_team_brief 工具（v3.2.0 · Leader 专用）
 *
 * 输出结构化团队工作简报：摘要、workstream 状态、文件、测试、风险和下一步。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface ReportTeamBriefArgs {
  summary: string;
  workstreams: string[];
  files?: string[];
  tests?: string[];
  risks?: string[];
  next?: string[];
}

export interface ReportTeamBriefOutcome {
  ok: boolean;
  message: string;
}

export interface ReportTeamBriefDeps {
  report(req: {
    callerAgentId?: string;
    summary: string;
    workstreams: string[];
    files?: string[];
    tests?: string[];
    risks?: string[];
    next?: string[];
  }): Promise<ReportTeamBriefOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '团队整体结论（2-4 句）。' },
    workstreams: {
      type: 'array',
      items: { type: 'string' },
      description: '每个工作流一行：id/owner/状态/评审结论/验收证据摘要。',
    },
    files: { type: 'array', items: { type: 'string' }, description: '关键改动文件。' },
    tests: { type: 'array', items: { type: 'string' }, description: '执行的测试/构建命令与结果。' },
    risks: { type: 'array', items: { type: 'string' }, description: '剩余风险或未决项。' },
    next: { type: 'array', items: { type: 'string' }, description: '建议的下一步。' },
  },
  required: ['summary', 'workstreams'],
  additionalProperties: false,
} as const;

export class ReportTeamBriefTool implements ITool<ReportTeamBriefArgs, ToolResult> {
  readonly name = 'report_team_brief';
  readonly description =
    'Produce the final structured team brief: summary, workstream status, files, tests, risks and next steps. '
    + 'Use after all team tasks are accepted and before the final answer. Leader-only.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: ReportTeamBriefDeps) {}

  async execute(args: ReportTeamBriefArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const summary = typeof args?.summary === 'string' ? args.summary.trim() : '';
    if (!summary) {
      return { ok: false, content: 'Error: summary 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (!Array.isArray(args.workstreams) || args.workstreams.length === 0
      || args.workstreams.some((x) => typeof x !== 'string' || !x.trim())) {
      return { ok: false, content: 'Error: workstreams 必须是非空字符串数组', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const parseList = (raw: unknown): string[] | null => {
      if (raw === undefined) return [];
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) return null;
      return raw.map((x) => x.trim()).filter(Boolean);
    };
    const files = parseList(args.files);
    const tests = parseList(args.tests);
    const risks = parseList(args.risks);
    const next = parseList(args.next);
    if (files === null || tests === null || risks === null || next === null) {
      return { ok: false, content: 'Error: files/tests/risks/next 必须是字符串数组', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const outcome = await this.deps.report({
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
      summary,
      workstreams: args.workstreams.map((x) => x.trim()),
      ...(files.length > 0 ? { files } : {}),
      ...(tests.length > 0 ? { tests } : {}),
      ...(risks.length > 0 ? { risks } : {}),
      ...(next.length > 0 ? { next } : {}),
    });
    return outcome.ok
      ? { ok: true, content: outcome.message }
      : { ok: false, content: `Error: ${outcome.message}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
  }
}
