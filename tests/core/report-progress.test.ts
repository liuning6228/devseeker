/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * report_progress 工具测试（设计 §6.11 / FR-7）
 *
 * 只测工具层契约：参数校验、回调的 ok/false/抛错三条路径、成功返回。
 * 节流与截断逻辑在 `progress.ts`，由 `progress.test.ts` 覆盖。
 */

import { describe, expect, it } from 'vitest';
import { ReportProgressTool } from '../../src/core/tools/report_progress.js';
import type { ToolContext } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

const ctx: ToolContext = {
  workspaceRoot: undefined,
  signal: new AbortController().signal,
  taskId: 't',
  toolCallId: 'c',
};

describe('ReportProgressTool', () => {
  it('name / safetyLevel / schema 必需字段', () => {
    const tool = new ReportProgressTool({ onReport: () => ({ ok: true }) });
    expect(tool.name).toBe('report_progress');
    expect(tool.safetyLevel).toBe('read_only');
    const schema = tool.parameters as { required?: string[] };
    expect(schema.required).toEqual(expect.arrayContaining(['percent', 'summary']));
  });

  it('正常上报 → 回调收到原值，返回 <progress_reported/>', async () => {
    const got: Array<{ percent: number; summary: string }> = [];
    const tool = new ReportProgressTool({
      onReport: (input) => { got.push(input); return { ok: true }; },
    });
    const res = await tool.execute({ percent: 40, summary: '支付通道已完成' }, ctx);
    expect(res.ok).toBe(true);
    expect(res.content).toContain('progress_reported');
    expect(got).toEqual([{ percent: 40, summary: '支付通道已完成' }]);
  });

  it('summary 首尾空白被裁掉', async () => {
    const got: Array<{ percent: number; summary: string }> = [];
    const tool = new ReportProgressTool({
      onReport: (input) => { got.push(input); return { ok: true }; },
    });
    await tool.execute({ percent: 10, summary: '  在做  ' }, ctx);
    expect(got[0]!.summary).toBe('在做');
  });

  it('数字字符串也能接受（模型偶尔给字符串）', async () => {
    const got: number[] = [];
    const tool = new ReportProgressTool({
      onReport: ({ percent }) => { got.push(percent); return { ok: true }; },
    });
    // @ts-expect-error 故意传字符串
    await tool.execute({ percent: '55', summary: 'x' }, ctx);
    expect(got).toEqual([55]);
  });

  it('percent 非数字 → TOOL_ARGS_INVALID，不回调', async () => {
    let called = 0;
    const tool = new ReportProgressTool({
      onReport: () => { called += 1; return { ok: true }; },
    });
    const res = await tool.execute(
      // @ts-expect-error 故意传非法值
      { percent: 'abc', summary: 'x' },
      ctx,
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect(called).toBe(0);
  });

  it('summary 空 → TOOL_ARGS_INVALID', async () => {
    const tool = new ReportProgressTool({ onReport: () => ({ ok: true }) });
    const res = await tool.execute({ percent: 10, summary: '   ' }, ctx);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });

  it('回调返回 ok:false → 把原因回给模型（不静默丢弃）', async () => {
    const tool = new ReportProgressTool({
      onReport: () => ({ ok: false, reason: '当前没有执行中的团队' }),
    });
    const res = await tool.execute({ percent: 10, summary: 'x' }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('没有执行中的团队');
  });

  it('回调抛错 → ok:false 且不冒泡', async () => {
    const tool = new ReportProgressTool({
      onReport: () => { throw new Error('boom'); },
    });
    const res = await tool.execute({ percent: 10, summary: 'x' }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('boom');
  });
});
