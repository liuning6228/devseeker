/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * interrupt_agent 工具（v2.10.0 · Leader 专属）
 *
 * 停止指定成员“当前正在执行的任务”，队列中的后续任务保留。
 * 与 wait_agent / list_agents 一起构成 Leader 的监督控制面。
 *
 * 仅团队模式的 Leader 可用；成员拿不到（见 MEMBER_EXCLUSIVE_DENY）。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface InterruptAgentArgs {
  /** 成员标识：成员名 / 角色 / member id / 物化 agent 名 */
  agent: string;
  /** 中断原因（只写入审计/汇报，不会传给成员） */
  reason?: string;
  /**
   * 中断后的处置：
   * - fail（默认）：当前任务以失败结算；
   * - review：工作已落地、Leader 接管验收，任务落 in_review 并保留改动。
   */
  disposition?: 'fail' | 'review';
}

export interface InterruptAgentOutcome {
  ok: boolean;
  message: string;
}

export interface InterruptAgentDeps {
  interrupt(req: {
    agent: string;
    reason?: string;
    disposition: 'fail' | 'review';
    callerAgentId?: string;
  }): Promise<InterruptAgentOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    agent: {
      type: 'string',
      description: '目标成员：成员名、角色、member id 或物化 agent 名（如 team...-expert1）任一可命中。',
    },
    reason: {
      type: 'string',
      description: '可选：为什么中断（只用于审计与失败汇报，不会发给成员）。',
    },
    disposition: {
      type: 'string',
      enum: ['fail', 'review'],
      description:
        '可选：fail=当前任务按失败结算（默认）；review=工作已落地、由 Leader 接管验收，任务进入 in_review。',
    },
  },
  required: ['agent'],
  additionalProperties: false,
} as const;

export class InterruptAgentTool implements ITool<InterruptAgentArgs, ToolResult> {
  readonly name = 'interrupt_agent';
  readonly description =
    'Interrupt the current running task of a team member. By default the task ends as failed; '
    + 'use disposition="review" when the work has landed and you will take over verification '
    + '(the task becomes in_review and keeps changes). Queued tasks are preserved. '
    + 'The reason is audit-only and is NOT delivered to the member — use send_message to steer. '
    + 'Only the team Leader can use it.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';

  constructor(private readonly deps: InterruptAgentDeps) {}

  async execute(args: InterruptAgentArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const agent = typeof args?.agent === 'string' ? args.agent.trim() : '';
    if (!agent) {
      return { ok: false, content: 'Error: agent 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args.reason !== undefined && typeof args.reason !== 'string') {
      return { ok: false, content: 'Error: reason 必须是字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args.disposition !== undefined && args.disposition !== 'fail' && args.disposition !== 'review') {
      return {
        ok: false,
        content: 'Error: disposition 必须是 "fail" 或 "review"',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    const outcome = await this.deps.interrupt({
      agent,
      ...(args.reason ? { reason: args.reason } : {}),
      disposition: args.disposition ?? 'fail',
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    return { ok: true, content: outcome.message, display: { agent } };
  }
}
