/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * wait_agent 工具（v2.10.0 · Leader 专属）
 *
 * 两种模式：
 * - 默认：等待下一条来自成员的消息/汇报进入 Leader 邮箱（不消费、不启动成员）；
 * - drainAll=true：等到团队成员全部空闲且任务板没有未完成任务，再返回。
 *
 * 对齐 deepseek-harness 的 wait_agent：等待本身不结束其他 Agent 的工作，
 * 也不会因为任务板变化而提前返回。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface WaitAgentArgs {
  /** 只等待指定成员的消息（成员名/角色/id/物化 agent 名）；缺省 = 任意成员 */
  agent?: string;
  /** 最长等待毫秒数（默认 30000，范围 500-120000） */
  timeoutMs?: number;
  /** 等到团队 drain（成员全部空闲 + 任务板无 pending）而不是等下一条消息 */
  drainAll?: boolean;
}

export interface WaitAgentOutcome {
  ok: boolean;
  message: string;
  /** 是否因超时返回 */
  timedOut?: boolean;
}

export interface WaitAgentDeps {
  wait(req: {
    agent?: string;
    timeoutMs: number;
    drainAll: boolean;
    signal: AbortSignal;
    callerAgentId?: string;
  }): Promise<WaitAgentOutcome>;
}

const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_TIMEOUT_MS = 30_000;

const parameters = {
  type: 'object',
  properties: {
    agent: {
      type: 'string',
      description: '可选：只等待该成员（成员名/角色/id/物化 agent 名）。缺省等待任意成员的汇报/消息。',
    },
    timeoutMs: {
      type: 'number',
      description: `可选：最长等待毫秒数（默认 ${DEFAULT_TIMEOUT_MS}，范围 ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}）。`,
    },
    drainAll: {
      type: 'boolean',
      description:
        '可选：true = 等到团队成员全部空闲且任务板没有未完成任务（用于最终收口）；'
        + 'false/缺省 = 只等下一条成员消息。',
    },
  },
  additionalProperties: false,
} as const;

export class WaitAgentTool implements ITool<WaitAgentArgs, ToolResult> {
  readonly name = 'wait_agent';
  readonly description =
    'Wait for team progress. By default waits for the next member message/report in your inbox '
    + '(without consuming it or starting anyone). With drainAll=true it waits until all members '
    + 'are idle and the task board has no pending tasks — use it before declaring the team done. '
    + 'Only the team Leader can use it.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';
  /**
   * 内部 wait 最长 MAX_TIMEOUT_MS（120s）；ToolRunner 默认 30s 会把显式 timeoutMs 的等待提前杀掉，
   * 造成 Leader 反复重试与 30s 空转。留 5s 余量覆盖参数解析/收尾。
   */
  readonly executionTimeoutMs = MAX_TIMEOUT_MS + 5_000;

  constructor(private readonly deps: WaitAgentDeps) {}

  async execute(args: WaitAgentArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    if (args?.agent !== undefined && typeof args.agent !== 'string') {
      return { ok: false, content: 'Error: agent 必须是字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args?.drainAll !== undefined && typeof args.drainAll !== 'boolean') {
      return { ok: false, content: 'Error: drainAll 必须是布尔值', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const timeoutMs =
      args?.timeoutMs === undefined
        ? DEFAULT_TIMEOUT_MS
        : Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(args.timeoutMs)));
    if (args?.timeoutMs !== undefined && !Number.isFinite(args.timeoutMs)) {
      return { ok: false, content: 'Error: timeoutMs 必须是数字', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const agent = typeof args?.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined;
    const outcome = await this.deps.wait({
      ...(agent ? { agent } : {}),
      timeoutMs,
      drainAll: args?.drainAll === true,
      signal: ctx.signal,
      ...(ctx.agentId ? { callerAgentId: ctx.agentId } : {}),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: ctx.signal.aborted ? ErrorCodes.TASK_LOOP_ABORTED : ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    return {
      ok: true,
      content: outcome.message,
      display: { drainAll: args?.drainAll === true, timedOut: outcome.timedOut === true },
    };
  }
}
