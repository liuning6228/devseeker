/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * report_task_evidence / submit_review 工具单测（v3.1.0）。
 */

import { describe, expect, it, vi } from 'vitest';
import { ReportTaskEvidenceTool } from '../../src/core/tools/report_task_evidence.js';
import { SubmitReviewTool } from '../../src/core/tools/submit_review.js';
import type { ToolContext } from '../../src/core/tools/types.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

function ctx(): ToolContext {
  return {
    workspaceRoot: undefined,
    signal: new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
    agentId: 'member-1',
  } as ToolContext;
}

describe('ReportTaskEvidenceTool', () => {
  it('forwards acceptance evidence', async () => {
    const report = vi.fn().mockResolvedValue({ ok: true, message: 'recorded' });
    const tool = new ReportTaskEvidenceTool({ report });
    const r = await tool.execute(
      {
        acceptanceResults: ['单测通过'],
        testCommand: 'npm test -- a',
        testResult: '1 passed',
        files: ['src/a.ts'],
      },
      ctx(),
    );
    expect(r.ok).toBe(true);
    expect(report).toHaveBeenCalledWith({
      agentId: 'member-1',
      acceptanceResults: ['单测通过'],
      testCommand: 'npm test -- a',
      testResult: '1 passed',
      files: ['src/a.ts'],
    });
  });

  it('rejects empty findings', async () => {
    const tool = new ReportTaskEvidenceTool({ report: vi.fn() });
    const r = await tool.execute({ acceptanceResults: [] }, ctx());
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });
});

describe('SubmitReviewTool', () => {
  it('forwards verdict/findings', async () => {
    const submit = vi.fn().mockResolvedValue({ ok: true, message: 'saved' });
    const tool = new SubmitReviewTool({ submit });
    const r = await tool.execute(
      {
        verdict: 'approved',
        findings: ['已核对接口兼容'],
        files: ['src/a.ts'],
        tests: ['npm test -- a'],
      },
      ctx(),
    );
    expect(r.ok).toBe(true);
    expect(submit).toHaveBeenCalledWith({
      agentId: 'member-1',
      verdict: 'approved',
      findings: ['已核对接口兼容'],
      files: ['src/a.ts'],
      tests: ['npm test -- a'],
    });
  });

  it('rejects invalid verdict and empty findings', async () => {
    const tool = new SubmitReviewTool({ submit: vi.fn() });
    expect(
      (await tool.execute({ verdict: 'ok' as unknown as 'approved', findings: ['x'] }, ctx())).errorCode,
    ).toBe(ErrorCodes.TOOL_ARGS_INVALID);
    expect(
      (await tool.execute({ verdict: 'approved', findings: [] }, ctx())).errorCode,
    ).toBe(ErrorCodes.TOOL_ARGS_INVALID);
  });
});
