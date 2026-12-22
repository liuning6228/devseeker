/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * @ 回复义务（FR-4.2）—— 被 @ 的人必须回应，否则超时上报。
 *
 * ## 生命周期
 *
 * ```
 * pending ──被 @ 者回复──▶ answered
 *    │
 *    └──60s 未回──▶ escalated（上报给主智能体/人）
 *
 * pending ──被 @ 者已不在团队──▶ waived（免除）
 * ```
 *
 * ## 为什么要单独一张表
 *
 * 「消息」和「谁欠一条回复」是两件事：
 * - 一条群聊消息 @ 了 3 个人 → 3 条义务，各自独立超时
 * - 消息本身只存一次
 *
 * 这也是 `mailboxes` 不能替代它的原因：mailbox 管的是「投递」，
 * obligation 管的是「回应的契约」。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type { MentionObligation, ObligationState } from './types.js';

/** 默认超时（毫秒）——60 秒（AC-4.2.2） */
export const MENTION_TIMEOUT_MS = 60_000;

interface ObligationRow {
  obligation_id: string;
  thread_key: string;
  message_id: string;
  mentioned_agent_id: string;
  issuer_id: string;
  created_at: number;
  deadline_at: number;
  state: string;
  answer_message_id: string | null;
  escalated_at: number | null;
}

function rowToObligation(r: ObligationRow): MentionObligation {
  return {
    obligationId: r.obligation_id,
    threadKey: r.thread_key,
    messageId: r.message_id,
    mentionedAgentId: r.mentioned_agent_id,
    issuerId: r.issuer_id,
    createdAt: r.created_at,
    deadlineAt: r.deadline_at,
    state: r.state as ObligationState,
    ...(r.answer_message_id ? { answerMessageId: r.answer_message_id } : {}),
    ...(r.escalated_at !== null ? { escalatedAt: r.escalated_at } : {}),
  };
}

export class MentionObligationStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  /**
   * 创建一条义务。
   *
   * 幂等：同一 `(messageId, mentionedAgentId)` 重复创建不产生第二条。
   */
  create(input: {
    readonly obligationId: string;
    readonly threadKey: string;
    readonly messageId: string;
    readonly mentionedAgentId: string;
    readonly issuerId: string;
    readonly createdAt: number;
    readonly timeoutMs?: number;
  }): void {
    const deadline = input.createdAt + (input.timeoutMs ?? MENTION_TIMEOUT_MS);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO mention_obligations
           (obligation_id, thread_key, message_id, mentioned_agent_id, issuer_id,
            created_at, deadline_at, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(
        input.obligationId,
        input.threadKey,
        input.messageId,
        input.mentionedAgentId,
        input.issuerId,
        input.createdAt,
        deadline,
      );
  }

  /** 列出某 agent 的待回应义务（按截止时间升序） */
  listPending(agentId: string): MentionObligation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mention_obligations
          WHERE mentioned_agent_id = ? AND state = 'pending'
          ORDER BY deadline_at ASC`,
      )
      .all(agentId) as ObligationRow[];
    return rows.map(rowToObligation);
  }

  /** 某 agent 待回应数量（角标用） */
  pendingCount(agentId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM mention_obligations
          WHERE mentioned_agent_id = ? AND state = 'pending'`,
      )
      .get(agentId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * 标记已回应。
   *
   * 回应判定：被 @ 的 agent 在该线程发出任意一条非 no-op 消息。
   *
   * @returns 实际标记的条数（0 = 没有待回应义务）
   */
  markAnswered(agentId: string, threadKey: string, answerMessageId: string): number {
    const pending = this.db
      .prepare(
        `SELECT obligation_id FROM mention_obligations
          WHERE mentioned_agent_id = ? AND thread_key = ? AND state = 'pending'`,
      )
      .all(agentId, threadKey) as Array<{ obligation_id: string }>;
    const stmt = this.db.prepare(
      `UPDATE mention_obligations
          SET state = 'answered', answer_message_id = ?
        WHERE obligation_id = ?`,
    );
    for (const p of pending) stmt.run(answerMessageId, p.obligation_id);
    return pending.length;
  }

  /** 免除（被 @ 者已不在团队等） */
  waive(obligationId: string): void {
    this.db
      .prepare(`UPDATE mention_obligations SET state = 'waived' WHERE obligation_id = ?`)
      .run(obligationId);
  }

  /**
   * 扫描超时义务并标记为 escalated。
   *
   * @returns 本次新上升的条目（调用方据此推提示/写事件）
   *
   * **为什么不用定时器**：由调用方（panel）在合适的时机调用
   * （如每轮任务结束、每次 `get_teams` 请求时），避免常驻 interval
   * 违反契约 C6「不注册新定时器」。
   */
  escalateExpired(now: number): MentionObligation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mention_obligations
          WHERE state = 'pending' AND deadline_at <= ?
          ORDER BY deadline_at ASC`,
      )
      .all(now) as ObligationRow[];

    if (rows.length === 0) return [];
    const stmt = this.db.prepare(
      `UPDATE mention_obligations SET state = 'escalated', escalated_at = ?
        WHERE obligation_id = ?`,
    );
    for (const r of rows) stmt.run(now, r.obligation_id);
    return rows.map((r) => ({ ...rowToObligation(r), state: 'escalated' as const, escalatedAt: now }));
  }

  /** 某条消息上的全部义务（UI 渲染角标用） */
  listByMessage(messageId: string): MentionObligation[] {
    const rows = this.db
      .prepare(`SELECT * FROM mention_obligations WHERE message_id = ?`)
      .all(messageId) as ObligationRow[];
    return rows.map(rowToObligation);
  }

  /**
   * 某线程内所有 pending 义务（AC-4.2.3 no-op 兜底检查用）。
   *
   * 可排除特定 agent（通常排除 sender 自身，因为 sender 发消息
   * 不算回应别人的 @）。
   */
  pendingInThread(threadKey: string, excludeAgentId?: string): MentionObligation[] {
    const rows = excludeAgentId
      ? this.db
          .prepare(
            `SELECT * FROM mention_obligations
              WHERE thread_key = ? AND state = 'pending' AND mentioned_agent_id != ?
              ORDER BY deadline_at ASC`,
          )
          .all(threadKey, excludeAgentId) as ObligationRow[]
      : this.db
          .prepare(
            `SELECT * FROM mention_obligations
              WHERE thread_key = ? AND state = 'pending'
              ORDER BY deadline_at ASC`,
          )
          .all(threadKey) as ObligationRow[];
    return rows.map(rowToObligation);
  }
}

/**
 * 角标文案（AC-4.2.4）。
 *
 * 为什么不是「正在输入」：agent 不是在打字，它的回复要等到下一个轮次边界。
 * 说「正在输入」会让用户以为几秒后就有结果，然后一直等。
 */
export function describeObligation(o: MentionObligation): string {
  switch (o.state) {
    case 'pending':
      return '将在下一轮回应';
    case 'answered':
      return '已回应';
    case 'escalated':
      return '已超时未回应';
    case 'waived':
      return '已免除';
  }
}

/** 生成义务 id */
export function makeObligationId(messageId: string, agentId: string): string {
  return `ob-${messageId}-${agentId}`;
}
