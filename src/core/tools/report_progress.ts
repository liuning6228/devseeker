/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * report_progress —— 主智能体向用户汇报团队进度（设计 §6.11 / FR-7）
 *
 * ## 为什么需要这个工具
 *
 * 设计明确写着：**「进度是主智能体的总结，不是系统对子智能体结果的聚合」**。
 * 宿主拿不到对话语义，无法自己估算百分比；只有 Leader 知道「到哪了」。
 *
 * 在此之前的实现里，进度只有方案批准时推的一次硬编码 0%，之后永远不动；
 * `progress.ts` 的 `shouldPublish()` / `trimSummary()` 也从未被调用。
 *
 * ## 估算规则（设计 §6.11，已内联到工具描述里让模型看到）
 *
 * 1. 按子任务**权重**估算，不按数量平均；
 * 2. 发现返工时**允许下调**，不必只增不减；
 * 3. 不频繁微调（±2% 抖动没意义，除非跨过 5% 关口）；
 * 4. 无进展时**保持原值**，不要为「看起来在动」而虚涨。
 *
 * ## 只在关键节点调用
 *
 * 子任务完成 / 阶段切换 / 阻塞已裁决 / 任务开始或结束。
 * **不要**在每次工具调用或每轮流式输出时调用（设计明确排除）。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';

export interface ReportProgressArgs {
  /** 0–100，允许回退 */
  percent: number;
  /** 一句话当前状态，≤60 字 */
  summary: string;
}

export interface ReportProgressDeps {
  /**
   * 上报回调。返回 `{ ok:false, reason }` 表示当前不接受上报
   * （例如没有执行中的团队），工具据此把原因回给模型。
   */
  onReport: (input: { percent: number; summary: string }) =>
    | { ok: true }
    | { ok: false; reason: string };
}

const parameters = {
  type: 'object',
  properties: {
    percent: {
      type: 'number',
      minimum: 0,
      maximum: 100,
      description: '整体进度百分比（0–100 整数）。发现返工时可下调，不必只增不减。',
    },
    summary: {
      type: 'string',
      minLength: 1,
      maxLength: 120,
      description: '一句话当前状态（会被截到 60 字），例如「支付通道已完成，正在联调」。',
    },
  },
  required: ['percent', 'summary'],
  additionalProperties: false,
} as const;

export class ReportProgressTool implements ITool<ReportProgressArgs, ToolResult> {
  readonly name = 'report_progress';
  readonly description =
    'Report overall team progress to the user (Leader only). Update ONLY at key nodes: '
    + 'subtask finished, phase changed, blocker resolved, task start/end. '
    + 'Do NOT call on every tool call or every turn. '
    + 'Rules: (1) weight subtasks by difficulty, not by count; '
    + '(2) lowering percent on rework is allowed and expected; '
    + '(3) avoid ±2% jitter — only when crossing a 5% boundary; '
    + '(4) if nothing progressed, keep the previous value instead of inflating it. '
    + 'The summary is one short sentence (<=60 chars) shown next to the progress bar.';
  readonly parameters = parameters as unknown as Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'read_only';

  constructor(private readonly deps: ReportProgressDeps) {}

  async execute(args: ReportProgressArgs, _ctx: ToolContext): Promise<ToolResult> {
    if (!args || typeof args !== 'object') {
      return { ok: false, content: 'Error: 参数必须为对象', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    const percent = typeof args.percent === 'number' ? args.percent : Number(args.percent);
    if (!Number.isFinite(percent)) {
      return { ok: false, content: 'Error: percent 必须是数字', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }
    if (typeof args.summary !== 'string' || args.summary.trim().length === 0) {
      return { ok: false, content: 'Error: summary 不能为空', errorCode: ErrorCodes.TOOL_ARGS_INVALID };
    }

    let verdict: { ok: true } | { ok: false; reason: string };
    try {
      verdict = this.deps.onReport({ percent, summary: args.summary.trim() });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, content: `Error: 进度上报失败 - ${msg}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
    }

    if (!verdict.ok) {
      return { ok: false, content: `Error: ${verdict.reason}`, errorCode: ErrorCodes.TOOL_EXEC_FAILED };
    }
    return { ok: true, content: '<progress_reported/>' };
  }
}
