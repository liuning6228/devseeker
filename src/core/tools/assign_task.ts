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
  /**
   * 可选：依赖的成员任务 id（来自先前 assign_task 的返回）。
   * 依赖未完成时任务保持排队但不执行；全部完成后自动释放。
   */
  dependsOn?: string[];
  /** 工作流 id（对应组织方案 workstreams[].id） */
  workstreamId?: string;
  /** 可判断的验收标准 */
  acceptance?: string[];
  /** 该任务重点涉及的相对路径 */
  relevantPaths?: string[];
  /** 需要遵守/产出的接口或数据结构 */
  interfaces?: string[];
  /** 建议的验证命令 */
  testCommand?: string;
  /**
   * 可选：把本次任务创建为对某个已完成任务的评审任务。
   * 评审任务只读；成员必须用 submit_review 写回结论。
   */
  reviewOf?: string;
}

export interface AssignTaskOutcome {
  ok: boolean;
  message: string;
  /** 本次创建的任务 id（可用于后续 dependsOn） */
  taskId?: string;
  /** wait=true 时的执行摘要 */
  summary?: string;
  errorCode?: string;
}

export interface AssignTaskDeps {
  assign(req: {
    agent: string;
    task: string;
    context?: string;
    wait: boolean;
    dependsOn?: string[];
    workstreamId?: string;
    acceptance?: string[];
    relevantPaths?: string[];
    interfaces?: string[];
    testCommand?: string;
    reviewOf?: string;
  }): Promise<AssignTaskOutcome>;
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
    dependsOn: {
      type: 'array',
      items: { type: 'string' },
      description:
        '可选：依赖的成员任务 id（来自先前 assign_task 返回的 task_id）。依赖未完成时任务保持排队，'
        + '全部完成后自动释放执行。wait=true 与 dependsOn 不能同时使用。',
    },
    workstreamId: {
      type: 'string',
      description: '可选：对应组织方案中的 workstream id（如 ws-1），用于任务板归属与交接。',
    },
    acceptance: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：可判断的验收标准；成员必须在回报中给出对应证据。',
    },
    relevantPaths: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：本任务重点涉及的相对路径/模块，成员应先读这些位置再动手。',
    },
    interfaces: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：必须遵守或产出的接口/数据结构/调用约定。',
    },
    testCommand: {
      type: 'string',
      description: '可选：建议的验证命令（如 npm test -- tests/xxx.test.ts）。',
    },
    reviewOf: {
      type: 'string',
      description:
        '可选：把本次任务创建为评审任务，值为被评审任务的 task_id。'
        + '评审任务只读，成员必须用 submit_review 写回结论；被评审任务必须已完成。',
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
    + 'If you need the result immediately (e.g., to unblock your next step), pass wait=true. '
    + 'For ordered work, pass dependsOn=[task_id...]; blocked tasks stay queued and are released automatically.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'network';
  /** wait=true 会阻塞到成员任务结束，与 Agent 工具同量级给 10 分钟，避免默认 30s 误杀 */
  readonly executionTimeoutMs = 620_000;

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
    if (args.dependsOn !== undefined) {
      if (!Array.isArray(args.dependsOn) || args.dependsOn.some((x) => typeof x !== 'string' || !x.trim())) {
        return { ok: false, content: 'Error: dependsOn 必须是非空字符串数组', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
      }
      if (args.wait === true) {
        return {
          ok: false,
          content: 'Error: wait=true 与 dependsOn 不能同时使用（依赖任务完成后再单独等待）',
          errorCode: ErrorCodes.TOOL_ARGS_INVALID,
        };
      }
    }
    const dependsOn = args.dependsOn
      ? [...new Set(args.dependsOn.map((x) => x.trim()).filter(Boolean))]
      : undefined;
    const parseList = (raw: unknown): string[] | null => {
      if (raw === undefined) return [];
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string' || !x.trim())) {
        return null;
      }
      return [...new Set(raw.map((x) => x.trim()))];
    };
    const acceptance = parseList(args.acceptance);
    const relevantPaths = parseList(args.relevantPaths);
    const interfaces = parseList(args.interfaces);
    if (acceptance === null || relevantPaths === null || interfaces === null) {
      return {
        ok: false,
        content: 'Error: acceptance/relevantPaths/interfaces 必须是非空字符串数组',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }
    if (args.workstreamId !== undefined && (typeof args.workstreamId !== 'string' || !args.workstreamId.trim())) {
      return {
        ok: false,
        content: 'Error: workstreamId 必须是非空字符串',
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
    if (args.reviewOf !== undefined && (typeof args.reviewOf !== 'string' || !args.reviewOf.trim())) {
      return {
        ok: false,
        content: 'Error: reviewOf 必须是非空字符串',
        errorCode: ErrorCodes.TOOL_ARGS_INVALID,
      };
    }

    const outcome = await this.deps.assign({
      agent,
      task,
      ...(args.context ? { context: args.context } : {}),
      wait: args.wait === true,
      ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
      ...(args.workstreamId?.trim() ? { workstreamId: args.workstreamId.trim() } : {}),
      ...(acceptance.length > 0 ? { acceptance } : {}),
      ...(relevantPaths.length > 0 ? { relevantPaths } : {}),
      ...(interfaces.length > 0 ? { interfaces } : {}),
      ...(args.testCommand?.trim() ? { testCommand: args.testCommand.trim() } : {}),
      ...(args.reviewOf?.trim() ? { reviewOf: args.reviewOf.trim() } : {}),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        content: `Error: ${outcome.message}`,
        errorCode: outcome.errorCode ?? ErrorCodes.TOOL_EXEC_FAILED,
      };
    }
    const lines = [outcome.message];
    if (outcome.taskId) {
      lines.push('', `task_id: ${outcome.taskId}`);
    }
    if (outcome.summary) {
      lines.push('', '<member_report>', outcome.summary, '</member_report>');
    }
    return {
      ok: true,
      content: lines.join('\n'),
      display: { agent, wait: args.wait === true, ...(outcome.taskId ? { taskId: outcome.taskId } : {}) },
    };
  }
}
