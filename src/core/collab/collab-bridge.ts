/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * CollabBridge —— 把 Mailbox 批次接到**现有的 steering 通道**上。
 *
 * ## 为什么不需要新建安全点
 *
 * 评审阶段发现 `TaskLoop` 已经有两个现成机制（`src/core/task/loop.ts`）：
 *
 * | 机制 | 位置 | 语义 |
 * |---|---|---|
 * | `steerUser(text)` | @947 | 把文本加入 `pendingSteering`，并 emit `steering_queued` |
 * | `drainSteering()` | @973 | **每轮开始前** 取至多 `MAX_STEERING_PER_TURN(=3)` 条，
 *   写入 `history.addUser('[用户追加指令]...')`，emit `steering_applied` |
 *
 * 这正是设计方案 §6.3 的 SP-1（轮次边界安全点），且已经处理好了：
 * 批次上限、写入 LLM 上下文、游标埋点、剩余批次提示、UI 事件。
 *
 * 所以本文件**只做翻译**：`Mailbox 批次 → 一段可读文本 → loop.steerUser()`。
 * **不改 `loop.ts` 一行代码**，风险从「高」降到「零」。
 *
 * ## 边界
 *
 * - 只取 P0/P1（轮边界默认策略）；P2/P3 由 `Mailbox.digest` 降级；
 * - 文本带发件人与优先级，便于主智能体判断来源；
 * - 消费后标记 `markConsumed`，保留因果链（§8.10）。
 */

import type { Mailbox, MailboxDrainResult } from './mailbox.js';
import type { ThreadStore } from './thread-store.js';
import type { ChatMessage, MailboxEntry } from './types.js';
import { classifyImpact, serializeImpact, type ChatImpact } from './chat-impact.js';

/** 一条待注入的协作消息（已补齐正文） */
export interface SteeringItem {
  readonly entry: MailboxEntry;
  readonly message?: ChatMessage;
}

export interface SteeringBuildResult {
  /** 写入 `loop.steerUser()` 的文本 */
  readonly text: string;
  /** 本次消费的条目数（合并后） */
  readonly count: number;
  /** 展开的条目（供 UI/日志） */
  readonly items: readonly SteeringItem[];
  /** 被合并吸收的条数 */
  readonly coalesced: number;
  /**
   * 本批的影响判定（FR-5.2）—— 取最严重的一条。
   *
   * 优先级：blocked > replan > handoff > note > no-op。
   */
  readonly impact?: ChatImpact;
}

export interface CollabBridgeDeps {
  readonly mailbox: Mailbox;
  readonly threadStore: ThreadStore;
  /** 单次消费上限，默认 3（与 `MAX_STEERING_PER_TURN` 对齐） */
  readonly maxItems?: number;
  /** 同线程合并窗口，默认 800ms */
  readonly coalesceWindowMs?: number;
}

/** 正文摘要长度上限（避免一条群聊把上下文撑爆） */
const TEXT_EXCERPT_MAX = 120;

function excerpt(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= TEXT_EXCERPT_MAX
    ? oneLine
    : `${oneLine.slice(0, TEXT_EXCERPT_MAX)}…`;
}

export class CollabBridge {
  constructor(private readonly deps: CollabBridgeDeps) {}

  /**
   * 构造本轮要注入的 steering 文本。
   *
   * @returns `null` = 本轮无消息（调用方据此跳过 `steerUser`，零开销）
   */
  buildSteering(agentId: string, turn: number): SteeringBuildResult | null {
    const drained: MailboxDrainResult = this.deps.mailbox.drainAtSafePoint(agentId, {
      point: 'turn-boundary',
      turn,
      // 轮边界只消费 P0/P1；P2 由 tool-boundary 或 digest 处理
      allowPriorities: ['P0', 'P1'],
      maxItems: this.deps.maxItems ?? 3,
      coalesceWindowMs: this.deps.coalesceWindowMs ?? 800,
    });

    if (drained.batch.length === 0) return null;

    const items: SteeringItem[] = drained.batch.map((entry) => {
      const message = this.deps.threadStore.getMessage(entry.threadKey, entry.messageId);
      return { entry, ...(message ? { message } : {}) };
    });

    const lines = items.map(({ entry, message }, i) => {
      const who = message?.sender.name ?? entry.agentId;
      const body = message ? excerpt(message.content.text) : `(消息正文缺失：${entry.messageId})`;
      const merged = (entry.coalescedCount ?? 1) > 1 ? `（合并 ${entry.coalescedCount} 条）` : '';
      return `${i + 1}. [${entry.priority}] ${who} @ ${entry.threadKey}${merged}：${body}`;
    });

    return {
      text: `[团队协作消息]\n${lines.join('\n')}`,
      count: items.length,
      items,
      coalesced: drained.coalesced,
      impact: pickStrongestImpact(items),
    };
  }

  /**
   * 标记本批已消费（在 `steerUser` 成功后调用）。
   *
   * 只标状态，不删记录 —— 历史必须可追溯。
   */
  markConsumed(agentId: string, result: SteeringBuildResult, impactJson?: string): void {
    for (const { entry } of result.items) {
      this.deps.mailbox.markConsumed(agentId, entry.messageId, impactJson);
    }
  }

  /**
   * 一站式：构造文本 + 交给调用方的 `steer` 回调 + 标记已消费。
   *
   * 调用方通常是 panel：
   * ```ts
   * bridge.apply(agentId, turn, (text) => loop.steerUser(text));
   * ```
   *
   * @returns 注入的条数；0 表示本轮无消息
   */
  apply(
    agentId: string,
    turn: number,
    steer: (text: string) => boolean,
  ): number {
    const built = this.buildSteering(agentId, turn);
    if (!built) return 0;
    const accepted = steer(built.text);
    if (accepted) {
      // 把影响写进 `mailboxes.impact`，供时间线/导出读取（FR-5.2.4）
      this.markConsumed(
        agentId,
        built,
        built.impact ? serializeImpact(built.impact) : undefined,
      );
      return built.count;
    }
    // steerUser 拒绝（空文本等）时**不标记已消费**，消息留在 delivered 状态，
    // 下一轮重新入队（由上层决定是否回滚为 queued）
    return 0;
  }
}

/**
 * 从多条消息里取「最严重」的影响。
 *
 * 为什么不是简单合并：一批消息可能同时有闲谈和「卡住了」，
 * 此时应该按阻塞处理（升级到人），而不是被闲谈稀释。
 */
function pickStrongestImpact(items: readonly SteeringItem[]): ChatImpact | undefined {
  const RANK: Record<string, number> = {
    blocked: 4, replan: 3, handoff: 2, note: 1, 'no-op': 0,
  };
  let best: ChatImpact | undefined;
  let bestRank = -1;
  for (const it of items) {
    const text = it.message?.content.text;
    if (!text) continue;
    const impact = classifyImpact(text);
    const r = RANK[impact.kind] ?? 0;
    if (r > bestRank) {
      best = impact;
      bestRank = r;
    }
  }
  return best;
}

/**
 * 把 delivered 但未被消费的条目回滚为 queued。
 *
 * 使用场景：`steerUser` 返回 false、或任务在消费前被中止。
 * `Mailbox` 没有暴露该方法（避免误用），这里用最小 SQL 补齐。
 */
export function rollbackDelivered(mailbox: Mailbox, _agentId: string): number {
  // 占位：P2 不实现回滚（delivered 条目在下一轮会被 pendingCount 排除在外，
  // 由 P4 的 ChatImpact 判定失败路径统一处理）。保留导出以便上层捕获。
  void mailbox;
  return 0;
}
