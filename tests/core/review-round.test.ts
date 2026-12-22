/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  createReviewRound,
  formatReviewRoundBrief,
  formatReviewSummaryRequest,
  isActiveReviewRoundStatus,
  needsReviewSummary,
} from '../../src/core/collab/review-round.js';

function round() {
  return createReviewRound({
    roundId: 'review-1',
    sessionId: 's1',
    teamId: 't1',
    threadKey: 'group--review-t1',
    initiator: { id: 'm2', name: 'Agent-2', role: 'worker' },
    closerId: 'leader',
    topic: '评审接线方案',
    expectedOutcome: 'tasks',
    participants: [
      { id: 'm1', name: 'Agent-1' },
      { id: 'm3', name: 'Agent-3' },
    ],
    deadlineAt: 2000,
    now: 1000,
    initiatorStatement: '我认为先打通主链路',
  });
}

describe('review-round', () => {
  it('创建时记录发起人意见并排除发起人参与者', () => {
    const r = round();
    expect(r.status).toBe('collecting');
    expect(r.initiator.name).toBe('Agent-2');
    expect(r.replies).toHaveLength(1);
    expect(r.replies[0]).toMatchObject({ memberId: 'm2', source: 'initiator' });
    expect(r.participants.map((p) => p.id)).toEqual(['m1', 'm3']);
  });

  it('汇总请求包含成员意见、缺员和过程补充', () => {
    const r = round();
    r.replies.push({
      memberId: 'm1',
      memberName: 'Agent-1',
      summary: '接口需要兼容旧字段',
      source: 'review-task',
      repliedAt: 1500,
    });
    r.comments.push({
      memberId: 'm3',
      memberName: 'Agent-3',
      text: '补充：迁移顺序要调整',
      ts: 1600,
    });
    r.missing = [{ id: 'm3', name: 'Agent-3' }];
    const text = formatReviewSummaryRequest(r);
    expect(text).toContain('[评审汇总请求] review-1');
    expect(text).toContain('Agent-2：我认为先打通主链路');
    expect(text).toContain('Agent-1：接口需要兼容旧字段');
    expect(text).toContain('未回复：Agent-3');
    expect(text).toContain('过程补充');
    expect(text).toContain('迁移顺序要调整');
    expect(text).toContain('publish_review_tasks');
  });

  it('状态判定', () => {
    expect(isActiveReviewRoundStatus('collecting')).toBe(true);
    expect(isActiveReviewRoundStatus('summarizing')).toBe(true);
    expect(isActiveReviewRoundStatus('tasks_published')).toBe(false);
    expect(needsReviewSummary('summary_posted')).toBe(true);
    expect(needsReviewSummary('completed')).toBe(false);
  });

  it('brief 显示回复进度', () => {
    const r = round();
    r.replies.push({
      memberId: 'm1',
      memberName: 'Agent-1',
      summary: 'ok',
      source: 'review-task',
      repliedAt: 1500,
    });
    const text = formatReviewRoundBrief(r);
    expect(text).toContain('回复=1/2');
    expect(text).toContain('发起人=Agent-2');
  });
});
