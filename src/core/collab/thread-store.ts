/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Thread 存储（设计方案 §5.3）—— 「窗口复用」的落库实现。
 *
 * 三条硬不变量：
 * 1. **append-only**：消息只 INSERT，不 UPDATE 正文；`PRIMARY KEY(thread_key, seq)` +
 *    `UNIQUE(thread_key, message_id)` 保证同一消息重复写入不产生第二行（I1）；
 * 2. **seq 严格递增**：取 seq 与写消息在同一事务内，并发写入不会交错（I2）；
 * 3. **写 1 投 N**：Thread 写一行，Mailbox 按收件人各投一行（I4）。
 *
 * 为什么不用 `db.transaction()`：`SqliteDatabaseLike` 未暴露该方法；
 * 用显式 `BEGIN IMMEDIATE / COMMIT / ROLLBACK` 与包装层能力一致。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type {
  AppendMessageInput,
  ChatMessage,
  Thread,
  ThreadParticipant,
} from './types.js';

interface ThreadRow {
  thread_key: string;
  session_id: string;
  kind: string;
  mode: string;
  participants: string;
  group_info: string | null;
  seq: number;
  created_at: number;
  updated_at: number;
  archived: number;
}

interface MessageRow {
  payload: string;
}

/** 创建线程的参数（已存在的同 key 线程会被复用，不覆盖） */
export interface EnsureThreadInput {
  readonly threadKey: string;
  readonly sessionId: string;
  readonly kind: Thread['kind'];
  readonly mode: Thread['mode'];
  readonly participants: readonly ThreadParticipant[];
  readonly group?: Thread['group'];
  readonly now: number;
}

function rowToThread(row: ThreadRow): Thread {
  return {
    threadKey: row.thread_key,
    sessionId: row.session_id,
    kind: row.kind as Thread['kind'],
    mode: row.mode as Thread['mode'],
    participants: JSON.parse(row.participants) as ThreadParticipant[],
    ...(row.group_info ? { group: JSON.parse(row.group_info) as NonNullable<Thread['group']> } : {}),
    seq: row.seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archived: row.archived === 1,
  };
}

export class ThreadStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  /**
   * 创建或复用线程。
   *
   * 「复用」是 FR-3.2 的硬要求：同一组参与者永远只有一行。
   * 已存在时**不覆盖** kind/mode/participants（避免后写者改掉历史语义）。
   */
  ensureThread(input: EnsureThreadInput): Thread {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO threads
           (thread_key, session_id, kind, mode, participants, group_info, seq, created_at, updated_at, archived)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 0)`,
      )
      .run(
        input.threadKey,
        input.sessionId,
        input.kind,
        input.mode,
        JSON.stringify(input.participants),
        input.group ? JSON.stringify(input.group) : null,
        input.now,
        input.now,
      );
    const row = this.db
      .prepare(`SELECT * FROM threads WHERE thread_key = ?`)
      .get(input.threadKey) as ThreadRow | undefined;
    if (!row) throw new Error(`thread 创建失败：${input.threadKey}`);
    return rowToThread(row);
  }

  /** 读取线程；不存在返回 undefined */
  getThread(threadKey: string): Thread | undefined {
    const row = this.db
      .prepare(`SELECT * FROM threads WHERE thread_key = ?`)
      .get(threadKey) as ThreadRow | undefined;
    return row ? rowToThread(row) : undefined;
  }

  /** 列出某会话下的线程（组织架构视图用，按最近活动倒序） */
  listThreads(sessionId: string): Thread[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM threads
          WHERE session_id = ? AND archived = 0
          ORDER BY updated_at DESC`,
      )
      .all(sessionId) as ThreadRow[];
    return rows.map(rowToThread);
  }

  /**
   * 追加一条消息（原子）。
   *
   * 幂等：同一 `messageId` 重复调用只写一次，且 `seq` 不推进 —— 返回已存在的消息。
   * 返回落库后的完整 `ChatMessage`。
   */
  appendMessage(input: AppendMessageInput): ChatMessage {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // ① 幂等检查：同一线程同一 messageId 已存在则直接返回
      const existed = this.db
        .prepare(
          `SELECT payload FROM thread_messages WHERE thread_key = ? AND message_id = ?`,
        )
        .get(input.threadKey, input.messageId) as MessageRow | undefined;
      if (existed) {
        this.db.exec('COMMIT');
        return JSON.parse(existed.payload) as ChatMessage;
      }

      const threadRow = this.db
        .prepare(`SELECT seq FROM threads WHERE thread_key = ?`)
        .get(input.threadKey) as { seq: number } | undefined;
      if (!threadRow) throw new Error(`thread 不存在：${input.threadKey}`);
      const nextSeq = threadRow.seq + 1;

      const message: ChatMessage = {
        messageId: input.messageId,
        threadKey: input.threadKey,
        seq: nextSeq,
        ts: input.ts,
        sender: input.sender,
        recipientIds: input.recipientIds,
        kind: input.kind,
        content: input.content,
        delivery: input.delivery,
      };

      this.db
        .prepare(
          `INSERT INTO thread_messages (thread_key, seq, message_id, ts, sender_id, payload)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.threadKey,
          nextSeq,
          input.messageId,
          input.ts,
          input.sender.id,
          JSON.stringify(message),
        );

      this.db
        .prepare(`UPDATE threads SET seq = ?, updated_at = ? WHERE thread_key = ?`)
        .run(nextSeq, input.ts, input.threadKey);

      // ② 投 N 份（I4）：每个收件人一条独立生命周期
      for (const agentId of input.recipientIds) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO mailboxes
               (entry_id, agent_id, message_id, thread_key, priority, state, queued_at, coalesced)
             VALUES (?, ?, ?, ?, ?, 'queued', ?, 1)`,
          )
          .run(
            `${agentId}:${input.messageId}`,
            agentId,
            input.messageId,
            input.threadKey,
            input.delivery.priority,
            input.ts,
          );
      }

      this.db.exec('COMMIT');
      return message;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // rollback 失败不掩盖原始错误
      }
      throw e;
    }
  }

  /**
   * 更新参与者（群成员变更用）。
   *
   * **不改 `thread_key`**：群 key 由 `groupId` 派生，成员变了历史不断
   * （AC-3.4.2）。所以这里只改 `participants` 列。
   *
   * @returns 是否存在该线程
   */
  updateParticipants(
    threadKey: string,
    participants: readonly ThreadParticipant[],
    now: number,
  ): boolean {
    const row = this.db
      .prepare(`SELECT thread_key FROM threads WHERE thread_key = ?`)
      .get(threadKey) as { thread_key: string } | undefined;
    if (!row) return false;
    this.db
      .prepare(`UPDATE threads SET participants = ?, updated_at = ? WHERE thread_key = ?`)
      .run(JSON.stringify(participants), now, threadKey);
    return true;
  }

  /**
   * 群改名（AC-3.4.2 / AC-11.2.2）。
   *
   * 只更新 `group_info` 中的 `name`，不改 `thread_key`，历史消息完全不受影响。
   *
   * @returns 旧群名；不存在或非群线程返回 `null`
   */
  renameGroup(threadKey: string, newName: string, now: number): string | null {
    const row = this.db
      .prepare(`SELECT group_info FROM threads WHERE thread_key = ?`)
      .get(threadKey) as { group_info: string | null } | undefined;
    if (!row || !row.group_info) return null;
    const group = JSON.parse(row.group_info) as NonNullable<Thread['group']>;
    const oldName = group.name;
    const updated = { ...group, name: newName };
    this.db
      .prepare(`UPDATE threads SET group_info = ?, updated_at = ? WHERE thread_key = ?`)
      .run(JSON.stringify(updated), now, threadKey);
    return oldName;
  }

  /** 读取消息。
   *
   * @param afterSeq 只取 seq 大于它的（补洞 / 增量同步）
   * @param limit    最多返回多少条（默认不限）
   */
  getMessages(
    threadKey: string,
    opts: { afterSeq?: number; limit?: number } = {},
  ): ChatMessage[] {
    const after = opts.afterSeq ?? 0;
    const rows = this.db
      .prepare(
        `SELECT payload FROM thread_messages
          WHERE thread_key = ? AND seq > ?
          ORDER BY seq ASC
          ${opts.limit ? 'LIMIT ?' : ''}`,
      )
      .all(
        ...(opts.limit
          ? [threadKey, after, opts.limit]
          : [threadKey, after]),
      ) as MessageRow[];
    return rows.map((r) => JSON.parse(r.payload) as ChatMessage);
  }

  /**
   * v2.2.1 · 分页读取（FR-8.2）—— 支持「最新一页 / 更早一页 / 增量」。
   *
   * 与 `getMessages` 的区别：那个是 `seq > afterSeq` 升序取前 N 条（适合补洞），
   * 但首屏需要的是**最新**一页。旧实现用 `getMessages({limit:200})` 取首屏，
   * 长会话看到的反而是最老的 200 条——这是真实缺陷。
   *
   * @returns `hasMoreBefore`：更早的历史是否还有（UI 据此显示“按需加载”）
   */
  getPage(
    threadKey: string,
    opts: { afterSeq?: number; beforeSeq?: number; limit: number },
  ): { messages: ChatMessage[]; hasMoreBefore: boolean } {
    const after = opts.afterSeq ?? 0;
    const before = opts.beforeSeq ?? Number.MAX_SAFE_INTEGER;
    const limit = Math.max(1, Math.floor(opts.limit));

    // 方向决定排序：
    // - 只给 afterSeq（空洞补拉/增量）→ 升序取「接下来的 N 条」；
    // - 给 beforeSeq（首屏/更早一页）→ 降序取「最新的 N 条」再反转。
    // 两者都逆着取会拿到错的区间（曾把 11..13 取成 18..20）。
    const ascending = opts.afterSeq !== undefined && opts.beforeSeq === undefined;
    const rows = this.db
      .prepare(
        `SELECT payload FROM thread_messages
          WHERE thread_key = ? AND seq > ? AND seq < ?
          ORDER BY seq ${ascending ? 'ASC' : 'DESC'}
          LIMIT ?`,
      )
      .all(threadKey, after, before, limit) as MessageRow[];

    const parsed = rows.map((r) => JSON.parse(r.payload) as ChatMessage);
    const messages = ascending ? parsed : parsed.sort((a, b) => a.seq - b.seq);

    const firstSeq = messages[0]?.seq ?? 0;
    const hasMoreBefore = messages.length > 0 && firstSeq > 1;
    return { messages, hasMoreBefore };
  }

  /** 取单条消息（CollabBridge 拼接 steering 文本用） */
  getMessage(threadKey: string, messageId: string): ChatMessage | undefined {
    const row = this.db
      .prepare(
        `SELECT payload FROM thread_messages WHERE thread_key = ? AND message_id = ?`,
      )
      .get(threadKey, messageId) as MessageRow | undefined;
    return row ? (JSON.parse(row.payload) as ChatMessage) : undefined;
  }

  /** 某 agent 待处理消息数（未读/排队） */
  pendingCount(agentId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM mailboxes WHERE agent_id = ? AND state = 'queued'`)
      .get(agentId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** 线程消息总数（验收 V1/V2 用） */
  messageCount(threadKey: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM thread_messages WHERE thread_key = ?`)
      .get(threadKey) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * v2.1 · 删除某会话的全部协作数据。
   *
   * 背景：`sqlite-session-store.deleteSession()` 只删 `sessions` 表，
   * `threads / thread_messages / mailboxes / mention_obligations / work_events`
   * 会全部变成孤儿行；而 `mailboxes` 从来没有任何清理路径（全仓无
   * `DELETE FROM mailboxes`），只能无界增长。
   *
   * 删除顺序：先子表后父表，且在同一事务内完成 —— 任何一步失败都整体回滚，
   * 宁可留着数据，也不要留半套孤儿行。
   *
   * @returns 被删除的 thread 数（调用方据此记日志）
   */
  deleteSession(sessionId: string): number {
    const threads = this.db
      .prepare(`SELECT thread_key FROM threads WHERE session_id = ?`)
      .all(sessionId) as Array<{ thread_key: string }>;
    if (threads.length === 0) return 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delByThread = (sql: string) => {
        const stmt = this.db.prepare(sql);
        for (const t of threads) stmt.run(t.thread_key);
      };
      delByThread(`DELETE FROM mailboxes WHERE thread_key = ?`);
      delByThread(`DELETE FROM mention_obligations WHERE thread_key = ?`);
      delByThread(`DELETE FROM thread_messages WHERE thread_key = ?`);
      const delThreads = this.db.prepare(`DELETE FROM threads WHERE session_id = ?`);
      delThreads.run(sessionId);
      this.db.prepare(`DELETE FROM work_events WHERE session_id = ?`).run(sessionId);
      this.db.exec('COMMIT');
      return threads.length;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch { /* rollback best effort */ }
      throw e;
    }
  }

  /**
   * v2.2.0 · 删除单个线程（删团队时用）。
   *
   * 与 `deleteSession` 的区别：那个按会话批删；这个按 `threadKey` 精确删，
   * 用于「只删一个团队，不影响同会话的其它团队」。同一事务内先子表后主表。
   */
  deleteThread(threadKey: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`DELETE FROM mailboxes WHERE thread_key = ?`).run(threadKey);
      this.db.prepare(`DELETE FROM mention_obligations WHERE thread_key = ?`).run(threadKey);
      this.db.prepare(`DELETE FROM thread_messages WHERE thread_key = ?`).run(threadKey);
      this.db.prepare(`DELETE FROM threads WHERE thread_key = ?`).run(threadKey);
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch { /* rollback best effort */ }
      throw e;
    }
  }

  /** v2.1 · 清空全部协作数据（「清除所有会话历史」用） */
  deleteAll(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`DELETE FROM mailboxes`);
      this.db.exec(`DELETE FROM mention_obligations`);
      this.db.exec(`DELETE FROM thread_messages`);
      this.db.exec(`DELETE FROM threads`);
      this.db.exec(`DELETE FROM work_events`);
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch { /* rollback best effort */ }
      throw e;
    }
  }
}
