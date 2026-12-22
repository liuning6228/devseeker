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
import { ContextBudgeter, type ChatInjectionItem } from './context-budget.js';

/** 一条待注入的协作消息（已补齐正文） */
export interface SteeringItem {
  readonly entry: MailboxEntry;
  readonly message?: ChatMessage;
}

export interface SteeringBuildResult {
  /** 写入 `loop.steerUser()` / `history` 的文本（`<chat_injection>` XML） */
  readonly text: string;
  /** 本次消费的条目数（合并后） */
  readonly count: number;
  /** 展开的条目（供 UI/日志） */
  readonly items: readonly SteeringItem[];
  /** 被合并吸收的条数 */
  readonly coalesced: number;
  /** P3 闲聊被略过的条数（设计 §6.7 第 1 步） */
  readonly skippedChatter: number;
  /** 因预算被整条丢弃的条数 */
  readonly dropped: number;
  /** 本批是否含 P2（inform）—— 调用方据此扣防震荡配额 */
  readonly hasInform: boolean;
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
  /**
   * 上下文预算器（设计 §6.7）。
   *
   * 不传时用默认配置（work 0.7 / chat 0.3）。**这是协作消息进入上下文的
   * 唯一通道** —— panel 不再自己拼 XML（否则会出现两套渲染实现）。
   */
  readonly budgeter?: ContextBudgeter;
}

export class CollabBridge {
  constructor(private readonly deps: CollabBridgeDeps) {}

  /**
   * 构造本轮要注入的文本。
   *
   * @param opts 消费策略（优先级白名单 / 批次上限 / 合并窗口）
   * @returns `null` = 本轮无消息（调用方据此跳过注入，零开销）
   */
  buildSteering(
    agentId: string,
    turn: number,
    opts: {
      readonly allowPriorities?: readonly import('./types.js').DeliveryPriority[];
      readonly maxItems?: number;
      readonly coalesceWindowMs?: number;
    } = {},
  ): SteeringBuildResult | null {
    const drained: MailboxDrainResult = this.deps.mailbox.drainAtSafePoint(agentId, {
      point: 'turn-boundary',
      turn,
      // 默认轮边界只消费 P0/P1；由调用方（panel）根据配额扩到 P2
      allowPriorities: opts.allowPriorities ?? ['P0', 'P1'],
      maxItems: opts.maxItems ?? this.deps.maxItems ?? 3,
      coalesceWindowMs: opts.coalesceWindowMs ?? this.deps.coalesceWindowMs ?? 800,
    });

    if (drained.batch.length === 0) return null;

    const items: SteeringItem[] = drained.batch.map((entry) => {
      const message = this.deps.threadStore.getMessage(entry.threadKey, entry.messageId);
      return { entry, ...(message ? { message } : {}) };
    });

    const impact = pickStrongestImpact(items);
    const sticky = impact?.kind === 'replan' || impact?.kind === 'handoff';

    const toInjectionItem = ({ entry, message }: SteeringItem): ChatInjectionItem => ({
      messageId: entry.messageId,
      ts: entry.queuedAt,
      from: message?.sender.name ?? entry.agentId,
      text: message?.content.text ?? `(消息正文缺失：${entry.messageId})`,
      priority: entry.priority,
      ...(message?.content.mentions ? { mentions: message.content.mentions } : {}),
      // 设计 §6.7 第 4 步：产生过 replan/handoff 的消息永久保留全文
      ...(sticky ? { sticky: true } : {}),
    });

    const budgeter = this.deps.budgeter ?? new ContextBudgeter();
    const packed = budgeter.pack({
      work: [],
      chat: items.map(toInjectionItem),
      budget: 0,
      meta: {
        priority: 'P1',
        from: agentId,
        threadKey: items.length === 1 ? items[0]!.entry.threadKey : 'multiple',
        turn,
      },
    });

    return {
      // v2.1.3 · 尾部注入为设计 §6.7 的固定 XML：
      // ① 模型能识别边界；② 测试可断言；③ 不破 fork 子代理的 prompt cache 前缀。
      text: packed.injection ?? '',
      count: items.length,
      items,
      coalesced: drained.coalesced,
      skippedChatter: 0,
      dropped: packed.dropped,
      hasInform: drained.batch.some((e) => e.priority === 'P2'),
      ...(impact ? { impact } : {}),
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
 * v2.1.6 · 已删除 `rollbackDelivered`：它是个返回 0 的空实现，全仓零调用点。
 *
 * 为什么不再需要回滚：当前唯一消费路径是 `TaskLoop.onSafePoint` →
 * `panel.drainAgentMailbox` → `bridge.markConsumed`，随后立即 `history.addUser`。
 * 两步之间没有可失败的异步操作；若将来引入可失败步骤，应把“消费”改为
 * “先返回文本，注入成功后再 markConsumed”，而不是加一个空回滚。
 */
