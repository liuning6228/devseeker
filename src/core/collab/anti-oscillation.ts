/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 防震荡（设计 §6.6）
 *
 * 多智能体最容易失控的形态不是「不干活」，而是**互相对聊停不下来**：
 * A 问 B，B 回 A，A 再问……每轮都烧 token，用户还看不出进展。
 *
 * 本模块提供 6 项机制（与设计 §6.6 一一对应）：
 *
 * | # | 机制 | 作用点 |
 * |---|---|---|
 * | 1 | 合并窗口 | 同 thread 消息合并（由 `Mailbox` 的 `coalesceWindowMs` 承担，本类只提供默认值） |
 * | 2 | 同源去重 | 同发送者 + 同收件人 + 同正文在 5 分钟内只发一次 |
 * | 3 | 消费频率限制 | 每 N 轮最多消费 M 次 P2 批次（`informConsumeTurns/Limit`） |
 * | 4 | replan 配额 | 10 分钟内最多 3 次「改计划」 |
 * | 5 | 对聊刹车 | 同一对 agent 连续往返 4 次 → 挂起并上报 Leader |
 * | 6 | 义务上限 | 单 agent 未完成 @ 义务超过 5 条 → 拒绝再发新消息 |
 *
 * ## 三条纪律
 *
 * - **不注册定时器**：所有时间判断都靠调用时传入 `now`（契约 C6）；
 * - **纯内存**：状态不落库，重启即清空 —— 与「重启后不应延续旧刹车」一致；
 * - **不猜**：`isAck=true` 的回执不计数（设计明确），其余一律计数。
 */

/** 防震荡配置（默认值取自设计 §6.6） */
export interface AntiOscillationConfig {
  /** 合并窗口：同 thread 消息合并（ms） */
  readonly coalesceWindowMs: number;
  /** 同源去重窗口（ms） */
  readonly dedupeWindowMs: number;
  /** 每 N 轮最多消费 M 次 P2 批次 */
  readonly informConsumeTurns: number;
  readonly informConsumeLimit: number;
  /** replan 配额窗口与上限 */
  readonly replanQuotaWindowMs: number;
  readonly replanQuota: number;
  /** 对聊刹车：同一对 agent 连续往返上限 */
  readonly pingPongLimit: number;
  /** 单 agent 未完成 @ 义务上限 */
  readonly maxPendingObligations: number;
}

export const DEFAULT_ANTI_OSCILLATION: AntiOscillationConfig = {
  coalesceWindowMs: 800,
  dedupeWindowMs: 5 * 60_000,
  informConsumeTurns: 10,
  informConsumeLimit: 3,
  replanQuotaWindowMs: 10 * 60_000,
  replanQuota: 3,
  pingPongLimit: 4,
  maxPendingObligations: 5,
};

/** 对聊刹车的判定结果 */
export interface PingPongVerdict {
  /** 本对 agent 的连续往返次数（含本次） */
  readonly count: number;
  /** 是否已达上限（调用方应挂起双方并上报） */
  readonly exceeded: boolean;
}

/**
 * 防震荡状态机。
 *
 * 所有方法都要求调用方传 `now`，自身不读时钟 —— 便于单测，也避免隐式定时器。
 */
export class AntiOscillation {
  private readonly cfg: AntiOscillationConfig;

  /** 去重键 → 最近一次发送时间 */
  private readonly seen = new Map<string, number>();

  /** 对聊计数键（无序对）→ { count, updatedAt } */
  private readonly pairs = new Map<string, { count: number; updatedAt: number }>();

  /** 每个 agent 最近与谁对聊（用于「与第三方交互即清零」） */
  private readonly lastPartner = new Map<string, string>();

  /** 对聊暂停截止时间（键同 `pairs`），用于真正阻断刷屏 */
  private readonly pausedUntil = new Map<string, number>();

  /** P2 批量消费记账：agentId → { winStart, used } */
  private readonly informBudget = new Map<string, { winStart: number; used: number }>();

  /** replan 配额：agentId → 时间戳列表 */
  private readonly replans = new Map<string, number[]>();

  constructor(cfg: Partial<AntiOscillationConfig> = {}) {
    this.cfg = { ...DEFAULT_ANTI_OSCILLATION, ...cfg };
  }

  /** 供 `Mailbox` 合并窗口复用，保证全系统只有一个合并阈值 */
  get coalesceWindowMs(): number {
    return this.cfg.coalesceWindowMs;
  }

  /**
   * 机制②：同源去重。
   *
   * 同 `(sender, recipient, text)` 在窗口内重复 → 判为重复。
   * 命中时不刷新时间戳（否则刷屏会永久屏蔽同一句话）。
   */
  isDuplicate(input: {
    readonly senderId: string;
    readonly recipientId: string;
    readonly text: string;
    readonly now: number;
  }): boolean {
    const key = `${input.senderId}\u0000${input.recipientId}\u0000${input.text}`;
    const prev = this.seen.get(key);
    if (prev !== undefined && input.now - prev < this.cfg.dedupeWindowMs) return true;
    this.seen.set(key, input.now);
    // 顺手清理过期键，避免长会话内存膨胀
    if (this.seen.size > 500) {
      for (const [k, t] of this.seen) {
        if (input.now - t >= this.cfg.dedupeWindowMs) this.seen.delete(k);
      }
    }
    return false;
  }

  /**
   * 机制③的**只读**版本：不扣配额，只问「本轮还能不能消费 P2」。
   *
   * 为什么需要：安全点每轮都会被调用（哪怕邮箱是空的）。
   * 如果直接用 `canConsumeInform()`，空批次也会把配额吃掉，
   * 结果第 4 轮就把真实的 P2 消息降级丢掉了。
   *
   * 窗口按 `floor((turn-1)/n)` 切，`turn` 从 1 开始 → 第 1 轮就落在 window 0。
   */
  peekInformQuota(agentId: string, turn: number): boolean {
    const winSize = Math.max(1, this.cfg.informConsumeTurns);
    const winStart = Math.floor((Math.max(1, turn) - 1) / winSize);
    const rec = this.informBudget.get(agentId);
    if (!rec || rec.winStart !== winStart) return true;
    return rec.used < this.cfg.informConsumeLimit;
  }

  /** 机制③的记账版本：**只在真的消费了 P2 之后**调用 */
  recordInformConsume(agentId: string, turn: number): void {
    const winSize = Math.max(1, this.cfg.informConsumeTurns);
    const winStart = Math.floor((Math.max(1, turn) - 1) / winSize);
    const rec = this.informBudget.get(agentId);
    if (!rec || rec.winStart !== winStart) {
      this.informBudget.set(agentId, { winStart, used: 1 });
      return;
    }
    rec.used += 1;
  }

  /**
   * 机制③：P2（inform）批量消费配额。
   *
   * 每 `informConsumeTurns` 轮最多消费 `informConsumeLimit` 次；超限返回 false，
   * 调用方应把这些 P2 降级为 digested 而不是丢弃。
   */
  canConsumeInform(agentId: string, turn: number): boolean {
    const winStart = Math.floor(turn / Math.max(1, this.cfg.informConsumeTurns));
    const rec = this.informBudget.get(agentId);
    if (!rec || rec.winStart !== winStart) {
      this.informBudget.set(agentId, { winStart, used: 1 });
      return true;
    }
    if (rec.used >= this.cfg.informConsumeLimit) return false;
    rec.used += 1;
    return true;
  }

  /**
   * 机制④：replan 配额。
   *
   * 窗口内超过上限 → 返回 false，调用方应降级为「记录」而不是改计划（EX-11）。
   */
  tryConsumeReplan(agentId: string, now: number): boolean {
    const list = (this.replans.get(agentId) ?? []).filter(
      (t) => now - t < this.cfg.replanQuotaWindowMs,
    );
    if (list.length >= this.cfg.replanQuota) {
      this.replans.set(agentId, list);
      return false;
    }
    list.push(now);
    this.replans.set(agentId, list);
    return true;
  }

  /**
   * 机制⑤：对聊刹车。
   *
   * 规则（设计 §6.6）：
   * - `isAck=true` 不计数；
   * - 双方任一方发出非 ack 消息 → 该对计数 +1；
   * - 任一方与**第三方**交互 → 该对计数清零；
   * - 超过 5 分钟静默 → 计数清零（按需判定，不靠定时器）。
   */
  recordPairMessage(input: {
    readonly fromId: string;
    readonly toId: string;
    readonly isAck?: boolean;
    readonly now: number;
  }): PingPongVerdict {
    const a = input.fromId;
    const b = input.toId;
    const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;

    // 与第三方交互 → 双方各自的旧对聊计数清零
    const prevPartnerA = this.lastPartner.get(a);
    if (prevPartnerA && prevPartnerA !== b) this.pairs.delete(pairKey(a, prevPartnerA));
    const prevPartnerB = this.lastPartner.get(b);
    if (prevPartnerB && prevPartnerB !== a) this.pairs.delete(pairKey(b, prevPartnerB));
    this.lastPartner.set(a, b);
    this.lastPartner.set(b, a);

    if (input.isAck === true) {
      const rec = this.pairs.get(key);
      return { count: rec?.count ?? 0, exceeded: false };
    }

    const rec = this.pairs.get(key);
    // 静默超时 → 重新计数
    const stale = rec !== undefined && input.now - rec.updatedAt > 5 * 60_000;
    const count = rec && !stale ? rec.count + 1 : 1;
    this.pairs.set(key, { count, updatedAt: input.now });
    return { count, exceeded: count >= this.cfg.pingPongLimit };
  }

  /** 当前对聊计数（只读，供 UI/日志） */
  pingPongCount(aId: string, bId: string): number {
    return this.pairs.get(pairKey(aId, bId))?.count ?? 0;
  }

  /** 机制⑥：未完成义务是否已超限 */
  allowsNewMessage(pendingObligationCount: number): boolean {
    return pendingObligationCount < this.cfg.maxPendingObligations;
  }

  /** 手动清零某对（Leader 介入后调用） */
  resetPair(aId: string, bId: string): void {
    this.pairs.delete(pairKey(aId, bId));
    this.pausedUntil.delete(pairKey(aId, bId));
  }

  /**
   * 机制⑤后半段：真正挂起一对 agent（设计 §6.6「双方邮箱置 paused」）。
   *
   * 纯内存记录，`durationMs` 后自动失效（不靠定时器，按需判定）。
   */
  pausePair(aId: string, bId: string, now: number, durationMs = 5 * 60_000): void {
    this.pausedUntil.set(pairKey(aId, bId), now + durationMs);
  }

  /** 该对是否处于挂起中（已过期的会顺手清掉） */
  isPairPaused(aId: string, bId: string, now: number): boolean {
    const key = pairKey(aId, bId);
    const until = this.pausedUntil.get(key);
    if (until === undefined) return false;
    if (now >= until) {
      this.pausedUntil.delete(key);
      return false;
    }
    return true;
  }

  /** 会话结束时清空全部状态 */
  reset(): void {
    this.seen.clear();
    this.pairs.clear();
    this.lastPartner.clear();
    this.pausedUntil.clear();
    this.informBudget.clear();
    this.replans.clear();
  }
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}
