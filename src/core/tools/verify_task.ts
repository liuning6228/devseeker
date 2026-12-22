/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * verify_task 工具（v3.3.0 · Leader 专用）
 *
 * 对成员交付做低成本、确定性的验证：
 * scope（是否越界）/ diff / 证据指纹 / 目标测试 / 独立评审结论。
 * 结果写入任务板，accept 必须基于该结果。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface VerifyTaskArgs {
  taskId: string;
  /** 是否重新运行 testCommand（默认 true；T0 可传 false 只做结构检查） */
  runTests?: boolean;
  /**
   * Leader 接管验收：用于被 Leader 中断（disposition=review）的任务。
   * 允许用本次 Leader 实测结果替代成员未提交的证据指纹，并记录 evidenceSource。
   */
  leaderTakeover?: boolean;
  /**
   * v3.9.3 · Leader 已明确认领/代改的越界文件（工作区相对路径）。
   * 这些文件不按成员写作用域越界处理，写入 check 供审计。
   */
  leaderOwnedPaths?: string[];
}

export interface VerifyTaskOutcome {
  ok: boolean;
  passed?: boolean;
  message: string;
}

export interface VerifyTaskDeps {
  verify(req: {
    callerAgentId?: string;
    taskId: string;
    runTests: boolean;
    leaderTakeover?: boolean;
    leaderOwnedPaths?: string[];
  }): Promise<VerifyTaskOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    taskId: { type: 'string', description: '要验证的任务 id。' },
    runTests: {
      type: 'boolean',
      description: '是否重新运行任务的 testCommand（默认 true；文档类任务可传 false）。',
    },
    leaderTakeover: {
      type: 'boolean',
      description:
        '可选：任务被 Leader 中断接管（in_review）时传 true，用本次实测结果替代成员未提交的证据指纹。',
    },
    leaderOwnedPaths: {
      type: 'array',
      items: { type: 'string' },
      description:
        '可选：Leader 自己代替成员落盘的越界文件（工作区相对路径，如 modules/x/package.json）。'
        + '传入后这些文件不再触发 scope=fail。',
    },
  },
  required: ['taskId'],
  additionalProperties: false,
} as const;

export class VerifyTaskTool implements ITool<VerifyTaskArgs, ToolResult> {
  readonly name = 'verify_task';
  readonly description =
    'Verify a completed member task with cheap deterministic checks: changed-file scope, git diff check/stat, '
    + 'evidence fingerprint freshness, target test command, and non-owner review verdict for high-risk tasks. '
    + 'For a task interrupted by the Leader (in_review), pass leaderTakeover=true to accept the current '
    + 'working tree/test result as evidence when the member could not submit report_task_evidence. '
    + 'Leader-only. Accept a task only after verify_task passes.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';
  /** 内部 runVerificationCommand 超时 180s；默认 30s 会把正常运行的目标测试提前杀掉 */
  readonly executionTimeoutMs = 200_000;

  constructor(private readonly deps: VerifyTaskDeps) {}

  async execute(args: VerifyTaskArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
    if (!taskId) {
      return { ok: false, content: 'Error: taskId 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args.runTests !== undefined && typeof args.runTests !== 'boolean') {
      return { ok: false, content: 'Error: runTests 必须是布尔值', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args.leaderTakeover !== undefined && typeof args.leaderTakeover !== 'boolean') {
      return { ok: false, content: 'Error: leaderTakeover 必须是布尔值', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    let leaderOwnedPaths: string[] | undefined;
    if (args.leaderOwnedPaths !== undefined) {
      if (!Array.isArray(args.leaderOwnedPaths)
        || args.leaderOwnedPaths.some((x) => typeof x !== 'string' || !x.trim())) {
        return {
          ok: false,
          content: 'Error: leaderOwnedPaths 必须是非空字符串数组',
          errorCode: ErrorCodes.TOOL_ARGS_INVALID,
        };
      }
      const cleaned = [...new Set(args.leaderOwnedPaths.map((x) => x.trim()).filter(Boolean))];
      if (cleaned.length > 0) leaderOwnedPaths = cleaned;
    }
    const outcome = await this.deps.verify({
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
      taskId,
      runTests: args.runTests !== false,
      ...(args.leaderTakeover === true ? { leaderTakeover: true } : {}),
      ...(leaderOwnedPaths ? { leaderOwnedPaths } : {}),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    if (outcome.passed === false) {
      return {
        ok: false,
        content: `验证未通过：\n${outcome.message}`,
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    return { ok: true, content: outcome.message, display: { taskId, passed: true } };
  }
}
