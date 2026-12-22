/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { MEMBER_EXCLUSIVE_DENY } from '../../src/core/collab/member-agent.js';
import { buildGroupReviewPrompt } from '../../src/core/collab/prompts.js';
import { isDelegateBlockedFor } from '../../src/core/subagent/toolset-resolver.js';

describe('group review policy', () => {
  const ctx = { mode: 'team' as const, role: 'worker' as const, depth: 1, maxDepth: 3 };

  it('成员可以发起评审，但不能发布任务', () => {
    expect(isDelegateBlockedFor('teamx-expert1', 'start_group_review', ctx)).toBe(false);
    expect(MEMBER_EXCLUSIVE_DENY).not.toContain('start_group_review');
    expect(MEMBER_EXCLUSIVE_DENY).toContain('publish_review_tasks');
  });

  it('评审 prompt 明确只读与结构化输出', () => {
    const p = buildGroupReviewPrompt({
      roundId: 'review-1',
      topic: '评审接线方案',
      initiatorName: 'Agent-2',
      deadlineAt: Date.now() + 60_000,
    });
    expect(p).toContain('只读评审');
    expect(p).toContain('不要修改任何文件');
    expect(p).toContain('结论');
    expect(p).toContain('风险');
    expect(p).toContain('建议');
    expect(p).toContain('需裁决');
  });
});
