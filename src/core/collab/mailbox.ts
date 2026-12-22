/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Mailbox（设计方案 §6.2）—— 消息投递与安全点取批。
 *
 * 三条纪律：
 * 1. **入队不阻塞**：`enqueue` 只写 `mailboxes`，不碰工作循环；
 * 2. **只在安全点取批**：`drainAtSafePoint` 是唯一消费入口（§6.3）；
 * 3. **P0 永不截断**：即使 `maxItems` 很小，P0 也要全部取出（否则中断会丢）。
 *
 * 与 Thread 的关系：Thread 负责「说了什么」，Mailbox 负责「谁还没看到」。
 * 一条群聊消息在 Thread 写 1 行，在 Mailbox 投 N 行（I4）。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type {
  DeliveryPriority,
  MailboxEntry,
  MessageKind,
} from './types.js';

/** 安全点种类 */
export type SafePointKind = 'turn-boundary' | 'tool-boundary' | 'phase-boundary';

export interface MailboxDrainOptions {
  readonly point: SafePointKind;
  readonly turn: number;
  /** 允许本次消费的优先级 */
  readonly allowPriorities: readonly DeliveryPriority[];
  /** 批次上限（P0 不受此限） */
  readonly maxItems: number;
  /** 同线程合并窗口（ms）；缺省不合并 */
  readonly coalesceWindowMs?: number;
}

export interface MailboxDrainResult {
  /** 取出的条目（可能已合并：`coalescedCount > 1`） */
  readonly batch: readonly MailboxEntry[];
  /** 被并入其他条目的数量 */
  readonly coalesced: number;
}

interface EntryRow {
  entry_id: string;
  agent_id: string;
  message_id: string;
  thread_key: string;
  priority: string;
  state: string;
  queued_at: number;
  delivered_at: number | null;
  consumed_at: number | null;
  safe_point: string | null;
  coalesced: number | null;
}

function rowToEntry(r: EntryRow): MailboxEntry {
  return {
    entryId: r.entry_id,
    agentId: r.agent_id,
    messageId: r.message_id,
    threadKey: r.thread_key,
    priority: r.priority as DeliveryPriority,
    state: r.state as MailboxEntry['state'],
    queuedAt: r.queued_at,
    ...(r.delivered_at !== null ? { deliveredAt: r.delivered_at } : {}),
    ...(r.consumed_at !== null ? { consumedAt: r.consumed_at } : {}),
    ...(r.safe_point ? { safePoint: r.safe_point } : {}),
    ...(r.coalesced !== null ? { coalescedCount: r.coalesced } : {}),
  };
}

/** 优先级权重：数字越小越优先（P0 最优先） */
const PRIORITY_RANK: Readonly<Record<DeliveryPriority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export class Mailbox {
  constructor(
    private readonly db: SqliteDatabaseLike,
    /** 总开关；false 时 `drainAtSafePoint` 首行返回空（契约 C1） */
    private readonly enabled: boolean,
  ) {}

  /**
   * 入队（由 ThreadStore.appendMessage 内部完成投递，此处提供单条补充入口）。
   *
   * 幂等：同一 `(agentId, messageId)` 重复调用不产生第二条。
   */
  enqueue(input: {
    readonly agentId: string;
    readonly messageId: string;
    readonly threadKey: string;
    readonly priority: DeliveryPriority;
    readonly queuedAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO mailboxes
           (entry_id, agent_id, message_id, thread_key, priority, state, queued_at, coalesced)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, 1)`,
      )
      .run(
        `${input.agentId}:${input.messageId}`,
        input.agentId,
        input.messageId,
        input.threadKey,
        input.priority,
        input.queuedAt,
      );
  }

  /**
   * 安全点取批（**唯一消费入口**）。
   *
   * 算法：
   * 1. 开关关闭 → 返回空（零开销）；
   * 2. 取 `state='queued'` 按优先级 + 入队时间排序；
   * 3. 过滤出 `allowPriorities` 允许的优先级；
   * 4. 若给了 `coalesceWindowMs`：同 `threadKey` 且在窗口内的条目合并为一条
   *    （代表条目 `coalescedCount = 组内条数`，其余标记 `digested`）；
   * 5. 截断到 `maxItems`，但 **P0 永不截断**；
   * 6. 标记 `delivered`（写入 `safe_point`）。
   */
  drainAtSafePoint(agentId: string, opts: MailboxDrainOptions): MailboxDrainResult {
    if (!this.enabled) return { batch: [], coalesced: 0 };

    const rows = this.db
      .prepare(
        `SELECT * FROM mailboxes
          WHERE agent_id = ? AND state = 'queued'
          ORDER BY priority ASC, queued_at ASC`,
      )
      .all(agentId) as EntryRow[];

    const allowed = new Set(opts.allowPriorities);
    const candidates = rows.filter((r) => allowed.has(r.priority as DeliveryPriority));
    if (candidates.length === 0) return { batch: [], coalesced: 0 };

    // ④ 合并
    const merged: EntryRow[] = [];
    const absorbed: string[] = [];
    let coalesced = 0;
    if (opts.coalesceWindowMs && opts.coalesceWindowMs > 0) {
      for (const row of candidates) {
        const anchor = merged.find(
          (m) =>
            m.thread_key === row.thread_key
            && Math.abs(row.queued_at - m.queued_at) <= opts.coalesceWindowMs!,
        );
        if (anchor && row.priority !== 'P0' && anchor.priority !== 'P0') {
          anchor.coalesced = (anchor.coalesced ?? 1) + (row.coalesced ?? 1);
          absorbed.push(row.entry_id);
          coalesced += 1;
        } else {
          merged.push({ ...row });
        }
      }
    } else {
      merged.push(...candidates.map((r) => ({ ...r })));
    }

    // ⑤ 截断（P0 不截）
    const p0 = merged.filter((m) => m.priority === 'P0');
    const rest = merged
      .filter((m) => m.priority !== 'P0')
      .sort((a, b) => PRIORITY_RANK[a.priority as DeliveryPriority] - PRIORITY_RANK[b.priority as DeliveryPriority]);
    const room = Math.max(0, opts.maxItems - p0.length);
    const picked = [...p0, ...rest.slice(0, room)];

    // ⑥ 标记 delivered
    const safePoint = `${opts.point}@turn=${opts.turn}`;
    const now = Date.now();
    const markDelivered = this.db.prepare(
      `UPDATE mailboxes SET state = 'delivered', delivered_at = ?, safe_point = ?, coalesced = ?
        WHERE entry_id = ?`,
    );
    for (const row of picked) {
      markDelivered.run(now, safePoint, row.coalesced ?? 1, row.entry_id);
    }
    // 被吸收的条目：标 digested（已并入代表条目，不再单独消费）
    const markDigested = this.db.prepare(
      `UPDATE mailboxes SET state = 'digested', delivered_at = ?, safe_point = ? WHERE entry_id = ?`,
    );
    for (const id of absorbed) {
      markDigested.run(now, safePoint, id);
    }

    return {
      batch: picked.map((r) => ({ ...rowToEntry(r), deliveredAt: now, safePoint })),
      coalesced,
    };
  }

  /** 待处理（queued）条目数 */
  pendingCount(agentId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM mailboxes WHERE agent_id = ? AND state = 'queued'`)
      .get(agentId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * v1.6 · 按优先级统计 queued 条目。
   *
   * 收尾兜底续跑只看“必须立即处理”的 P0/P1：如果只剩 P2/P3 闲聊，
   * 为它单开一轮完整任务不值当（P2/P3 本来就会延迟到下个窗口）。
   */
  pendingCountByPriority(agentId: string, priorities: readonly DeliveryPriority[]): number {
    if (priorities.length === 0) return 0;
    const placeholders = priorities.map(() => '?').join(',');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM mailboxes
          WHERE agent_id = ? AND state = 'queued' AND priority IN (${placeholders})`,
      )
      .get(agentId, ...priorities) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * v2.1.9 · 按线程统计待处理条目（UI 徽标用）。
   *
   * 只数 `queued`：`delivered` 已经在安全点被取走（正待注入上下文），
   * 再算进去会让徽标“消不掉”。
   */
  pendingByThread(agentId: string): {
    total: number;
    byThread: Array<{ threadKey: string; count: number }>;
  } {
    const rows = this.db
      .prepare(
        `SELECT thread_key AS threadKey, COUNT(*) AS n FROM mailboxes
          WHERE agent_id = ? AND state = 'queued'
          GROUP BY thread_key
          ORDER BY n DESC`,
      )
      .all(agentId) as Array<{ threadKey: string; n: number }>;
    const byThread = rows.map((r) => ({ threadKey: r.threadKey, count: r.n }));
    return { total: byThread.reduce((s, r) => s + r.count, 0), byThread };
  }

  /** 读取条目当前状态（测试 / UI 用） */
  getEntry(agentId: string, messageId: string): MailboxEntry | undefined {
    const row = this.db
      .prepare(`SELECT * FROM mailboxes WHERE agent_id = ? AND message_id = ?`)
      .get(agentId, messageId) as EntryRow | undefined;
    return row ? rowToEntry(row) : undefined;
  }

  /**
   * 降级为摘要（P2/P3 超时未被消费时调用）。
   *
   * 只改状态，不删除 —— 记录必须可追溯（§8.10）。
   */
  digest(agentId: string, priorities: readonly DeliveryPriority[] = ['P2', 'P3']): number {
    const rows = this.db
      .prepare(
        `SELECT entry_id, priority FROM mailboxes WHERE agent_id = ? AND state = 'queued'`,
      )
      .all(agentId) as Array<{ entry_id: string; priority: string }>;
    const target = rows.filter((r) => priorities.includes(r.priority as DeliveryPriority));
    const stmt = this.db.prepare(`UPDATE mailboxes SET state = 'digested' WHERE entry_id = ?`);
    for (const r of target) stmt.run(r.entry_id);
    return target.length;
  }

  /** 标记某条已消费（ChatImpact 判定后调用） */
  markConsumed(agentId: string, messageId: string, impactJson?: string): void {
    this.db
      .prepare(
        `UPDATE mailboxes SET state = 'consumed', consumed_at = ?, impact = ?
          WHERE agent_id = ? AND message_id = ?`,
      )
      .run(Date.now(), impactJson ?? null, agentId, messageId);
  }

  /**
   * v2.1.4 · 事件驱动清理（设计 §6.9 的“无定时器”折中）。
   *
   * 三类行需要清：
   * 1. 已结算（`consumed` / `digested`）且超过保留期（默认 7 天）；
   * 2. 长期未被消费的 **P3** 闲聊（默认 24h）；
   * 3. 每 agent 已结算行超上限（默认 500）时删最旧的。
   *
   * **不动 `queued` 的 P0/P1/P2** —— 那是“还没被模型看到”的消息，
   * 清了等于静默丢消息。
   *
   * 调用方：面板在 `ready`（启动）与任务收尾时各调一次（不加定时器，契约 C6）。
   */
  gc(opts: {
    readonly now: number;
    readonly settledTtlMs?: number;
    readonly staleQueuedTtlMs?: number;
    readonly maxSettledPerAgent?: number;
  }): { deletedSettled: number; deletedStaleP3: number; deletedOverCap: number } {
    const settledTtl = opts.settledTtlMs ?? 7 * 24 * 60 * 60 * 1000;
    const staleTtl = opts.staleQueuedTtlMs ?? 24 * 60 * 60 * 1000;
    const maxSettled = Math.max(1, opts.maxSettledPerAgent ?? 500);

    const settled = this.db
      .prepare(
        `DELETE FROM mailboxes
          WHERE state IN ('consumed','digested')
            AND COALESCE(delivered_at, queued_at) < ?`,
      )
      .run(opts.now - settledTtl) as { changes?: number };

    const stale = this.db
      .prepare(
        `DELETE FROM mailboxes
          WHERE state = 'queued' AND priority = 'P3' AND queued_at < ?`,
      )
      .run(opts.now - staleTtl) as { changes?: number };

    let overCap = 0;
    const agents = this.db
      .prepare(`SELECT DISTINCT agent_id FROM mailboxes WHERE state IN ('consumed','digested')`)
      .all() as Array<{ agent_id: string }>;
    for (const { agent_id } of agents) {
      const res = this.db
        .prepare(
          `DELETE FROM mailboxes WHERE entry_id IN (
             SELECT entry_id FROM mailboxes
              WHERE agent_id = ? AND state IN ('consumed','digested')
              ORDER BY COALESCE(delivered_at, queued_at) DESC, entry_id DESC
              LIMIT -1 OFFSET ?
           )`,
        )
        .run(agent_id, maxSettled) as { changes?: number };
      overCap += res.changes ?? 0;
    }

    return {
      deletedSettled: settled.changes ?? 0,
      deletedStaleP3: stale.changes ?? 0,
      deletedOverCap: overCap,
    };
  }
}

/** 供上层判断「是否值得唤醒模型」：无 queued 就不必进 Conversation Loop */
export function isEmptyDrain(result: MailboxDrainResult): boolean {
  return result.batch.length === 0;
}

/** 消息种类到默认优先级的映射（发送入口可用） */
export function defaultPriorityFor(kind: MessageKind): DeliveryPriority {
  switch (kind) {
    case 'system':
      return 'P1';
    case 'task_assign':
      return 'P1';
    case 'org_plan':
      return 'P1';
    case 'progress':
      return 'P3';
    case 'code_change':
      return 'P2';
    case 'text':
    default:
      return 'P2';
  }
}
