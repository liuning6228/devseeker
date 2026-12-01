/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * assign_task 工具（v2.8.5 · 团队常驻成员）
 *
 * 与 `Agent` 的区别：
 * - `Agent` = 起一个一次性子代理，阻塞到它结束并返回摘要；
 * - `assign_task` = 把任务投递到**常驻成员**的队列：默认立即返回，成员执行完成后
 *   主动把汇报写回 Leader 邮箱（Leader 在下一个轮边界消费）。
 *
 * 仅团队模式的 Leader 可用；成员拿不到（见 MEMBER_EXCLUSIVE_DENY）。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface AssignTaskArgs {
  /** 成员标识：成员名 / 角色 / member id / 物化 agent 名，任一可命中 */
  agent: string;
  /** 本轮任务（自带上下文；成员有跨任务记忆，但不要把关键上下文省略） */
  task: string;
  /** 可选补充上下文 */
  context?: string;
  /** 是否阻塞等待本次任务完成并直接返回摘要（默认 false：投递后立即返回） */
  wait?: boolean;
}

export interface AssignTaskOutcome {
  ok: boolean;
  message: string;
  /** wait=true 时的执行摘要 */
  summary?: string;
  errorCode?: string;
}

export interface AssignTaskDeps {
  assign(req: { agent: string; task: string; context?: string; wait: boolean }): Promise<AssignTaskOutcome>;
}

const parameters = {
  type: 'object',
  properties: {
    agent: {
      type: 'string',
      description: '目标成员：成员名、角色、member id 或物化 agent 名（如 team...-expert1）任一可命中。',
    },
    task: {
      type: 'string',
      description:
        '要成员完成的任务。成员有跨任务上下文，但仍应自带本轮必需信息（目标、验收标准、相关路径）。',
    },
    context: { type: 'string', description: '可选补充上下文（需求变更、已驳回的方案等）。' },
    wait: {
      type: 'boolean',
      description:
        '可选，默认 false：投递后立即返回，成员完成后把汇报写回你的邮箱；true 则阻塞到本次任务结束并返回摘要。',
    },
  },
  required: ['agent', 'task'],
  additionalProperties: false,
} as const;

export class AssignTaskTool implements ITool<AssignTaskArgs, ToolResult> {
  readonly name = 'assign_task';
  readonly description =
    'Assign a task to a persistent team member (non-blocking by default). '
    + 'Members keep their own context across tasks and report back to you via the collaboration mailbox. '
    + 'Use this instead of `Agent` for team members; use `Agent` only for one-off built-in subagents. '
    + 'If you need the result immediately (e.g., to unblock your next step), pass wait=true.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';

  constructor(private readonly deps: AssignTaskDeps) {}

  async execute(args: AssignTaskArgs, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return { ok: false, content: 'Error: 任务已取消', errorCode: ErrorCodes.TASK_LOOP_ABORTED };
    }
    const agent = typeof args?.agent === 'string' ? args.agent.trim() : '';
    const task = typeof args?.task === 'string' ? args.task.trim() : '';
    if (!agent) {
      return { ok: false, content: 'Error: agent 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (!task) {
      return { ok: false, content: 'Error: task 必须是非空字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (args.context !== undefined && typeof args.context !== 'string') {
      return { ok: false, content: 'Error: context 必须是字符串', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }

    const outcome = await this.deps.assign({
      agent,
      task,
      ...(args.context ? { context: args.context } : {}),
      wait: args.wait === true,
    });
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: outcome.errorCode ?? ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    const lines = [outcome.message];
    if (outcome.summary) {
      lines.push('', '<member_report>', outcome.summary, '</member_report>');
    }
    return { ok: true, content: lines.join('\n'), display: { agent, wait: args.wait === true } };
  }
}
