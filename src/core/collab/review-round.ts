/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队群聊评审轮次（v3.5.0）
 *
 * 评审不是普通群任务：需要记录发起人、参与者、成员意见、截止时间与收口状态。
 * Leader 和普通成员都可以发起；Leader 始终是 closer（成员不能 assign_task）。
 */

export type ReviewRoundStatus =
  | 'collecting'
  | 'summarizing'
  | 'summary_posted'
  | 'tasks_published'
  | 'completed'
  | 'timed_out'
  | 'aborted';

export type ReviewRoundOutcome = 'summary' | 'tasks';

export interface ReviewRoundInitiator {
  readonly id: string;
  readonly name: string;
  readonly role: 'main' | 'worker';
}

export interface ReviewRoundParticipant {
  readonly id: string;
  readonly name: string;
}

export interface ReviewRoundReply {
  readonly memberId: string;
  readonly memberName: string;
  readonly summary: string;
  readonly verdict?: 'approve' | 'changes' | 'abstain';
  readonly risks?: readonly string[];
  readonly suggestions?: readonly string[];
  readonly source: 'initiator' | 'review-task' | 'group-message';
  readonly repliedAt: number;
}

export interface ReviewRoundComment {
  readonly memberId: string;
  readonly memberName: string;
  readonly text: string;
  readonly ts: number;
}

export interface ReviewRound {
  readonly roundId: string;
  readonly sessionId: string;
  readonly teamId: string;
  readonly threadKey: string;
  readonly initiator: ReviewRoundInitiator;
  /** 固定为 Leader；成员不能发布任务 */
  readonly closerId: string;
  readonly topic: string;
  readonly expectedOutcome: ReviewRoundOutcome;
  status: ReviewRoundStatus;
  readonly participants: readonly ReviewRoundParticipant[];
  readonly replies: ReviewRoundReply[];
  readonly comments: ReviewRoundComment[];
  readonly deadlineAt: number;
  readonly createdAt: number;
  updatedAt: number;
  summary?: string;
  taskIds?: string[];
  missing?: ReviewRoundParticipant[];
  /** 首次向 Leader 发出汇总请求的时间，避免重载后重复唤醒 */
  summaryRequestedAt?: number;
  lastError?: string;
}

export function isActiveReviewRoundStatus(status: ReviewRoundStatus): boolean {
  return status === 'collecting' || status === 'summarizing' || status === 'summary_posted';
}

export function needsReviewSummary(status: ReviewRoundStatus): boolean {
  return status === 'summarizing' || status === 'summary_posted';
}

export function createReviewRound(input: {
  roundId: string;
  sessionId: string;
  teamId: string;
  threadKey: string;
  initiator: ReviewRoundInitiator;
  closerId: string;
  topic: string;
  expectedOutcome: ReviewRoundOutcome;
  participants: readonly ReviewRoundParticipant[];
  deadlineAt: number;
  now: number;
  initiatorStatement?: string;
}): ReviewRound {
  const statement = input.initiatorStatement?.trim();
  return {
    roundId: input.roundId,
    sessionId: input.sessionId,
    teamId: input.teamId,
    threadKey: input.threadKey,
    initiator: input.initiator,
    closerId: input.closerId,
    topic: input.topic.trim(),
    expectedOutcome: input.expectedOutcome,
    status: 'collecting',
    participants: [...input.participants],
    replies: statement
      ? [{
          memberId: input.initiator.id,
          memberName: input.initiator.name,
          summary: statement,
          source: 'initiator',
          repliedAt: input.now,
        }]
      : [],
    comments: [],
    deadlineAt: input.deadlineAt,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function clip(text: string, max: number): string {
  const s = String(text ?? '').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 生成给 Leader 的结构化汇总请求文本。 */
export function formatReviewSummaryRequest(round: ReviewRound): string {
  const lines = [
    `[评审汇总请求] ${round.roundId}（发起人：${round.initiator.name}，目标：${round.expectedOutcome === 'tasks' ? '总结并发布任务' : '总结'}）`,
    `主题：${round.topic}`,
    '',
    '成员意见：',
  ];
  if (round.replies.length === 0) {
    lines.push('- （暂无有效意见）');
  } else {
    for (const r of round.replies) {
      lines.push(`- ${r.memberName}：${clip(r.summary, 1200)}`);
    }
  }
  if (round.missing && round.missing.length > 0) {
    lines.push('', `未回复：${round.missing.map((m) => m.name).join('、')}`);
  }
  if (round.comments.length > 0) {
    lines.push('', '过程补充：');
    for (const c of round.comments.slice(-20)) {
      lines.push(`- ${c.memberName}：${clip(c.text, 600)}`);
    }
  }
  lines.push(
    '',
    round.expectedOutcome === 'tasks'
      ? '请先输出评审结论，再调用 publish_review_tasks（带 roundId 和 tasks）发布任务；只有任务 accepted 才算收口。'
      : '请输出评审结论并调用 publish_review_tasks（带 roundId 和 summary，可不带 tasks）收口。',
  );
  return lines.join('\n');
}

/** 群窗口里的简要状态行（系统消息）。 */
export function formatReviewRoundBrief(round: ReviewRound): string {
  const replied = new Set(round.replies.map((r) => r.memberId));
  const total = round.participants.length;
  const done = round.participants.filter((p) => replied.has(p.id)).length;
  return `[评审轮次 ${round.roundId}] 发起人=${round.initiator.name} 状态=${round.status} 回复=${done}/${total}`
    + `${round.deadlineAt > 0 ? ` 截止=${new Date(round.deadlineAt).toISOString()}` : ''}`;
}
