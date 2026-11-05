/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 发送守卫（设计方案 §7.3）—— 工具层放行之后，**运行时**还要再过一遍。
 *
 * 为什么工具层之外还要守卫：
 * - 工具放行是「能不能用这个工具」，守卫是「这一次发送允许不允许」；
 * - 频率、长度、作用域、优先级这些是**单次调用**的属性，工具层看不到；
 * - 守卫是最后一道闸，必须能在不信任调用方的情况下独立拒绝。
 *
 * 六项守卫（顺序固定，先拒后调）：
 * 1. **作用域**：收件人必须在同一 team；
 * 2. **用户直连**：团队模式子 agent 不得发给 `user`（FR-2.4 / I10）；
 * 3. **频率**：每分钟 > 20 条 → 拒；
 * 4. **长度**：> 8KB → 截断（不拒，但标记）；
 * 5. **优先级提升**：非 Leader / 非 user 发 P0/P1 → 降为 P2；
 * 6. **空收件人**：无收件人 → 拒（避免静默丢弃）。
 */

import type { CollabMode } from '../../shared/protocol.js';
import type { DeliveryPriority } from './types.js';
import type { AgentRole } from './mode.js';

/** 发送者身份（守卫只关心 id 与角色） */
export interface SendSender {
  readonly id: string;
  readonly role: AgentRole;
}

export interface SendGuardInput {
  readonly sender: SendSender;
  readonly recipients: readonly string[];
  readonly mode: CollabMode;
  /** 同团队成员 id（含 sender 自己） */
  readonly teamMemberIds: readonly string[];
  readonly priority: DeliveryPriority;
  /** 正文长度（字符数） */
  readonly textLength: number;
  /** 最近 60 秒该 sender 的出站条数 */
  readonly recentOutboundCount: number;
}

export type SendGuardResult =
  | {
      readonly allowed: true;
      /** 被降级后的优先级（若发生降级） */
      readonly adjustedPriority?: DeliveryPriority;
      /** 正文被建议截断到的长度（若超长） */
      readonly truncatedTo?: number;
    }
  | { readonly allowed: false; readonly reason: string };

/** 每分钟出站上限 */
export const MAX_OUTBOUND_PER_MINUTE = 20;

/** 单条消息长度上限（字符） */
export const MAX_MESSAGE_CHARS = 8 * 1024;

/** 人类收件人 id（固定值） */
const USER_ID = 'user';

/**
 * 执行发送守卫。
 *
 * 纯函数：不读配置、不查库，所有上下文由调用方传入（便于单测与复用）。
 */
export function guardSend(input: SendGuardInput): SendGuardResult {
  const { sender, recipients, mode, teamMemberIds, priority } = input;

  // ① 空收件人
  if (recipients.length === 0) {
    return { allowed: false, reason: '必须至少有一个收件人' };
  }

  // ② 作用域：收件人必须在同团队
  const memberSet = new Set(teamMemberIds);
  const outside = recipients.filter((r) => !memberSet.has(r));
  if (outside.length > 0) {
    return {
      allowed: false,
      reason: `收件人不在同一团队：${outside.join(', ')}`,
    };
  }

  // ③ 用户直连：团队模式子 agent 不得发给 user
  if (mode === 'team' && sender.role === 'worker' && recipients.includes(USER_ID)) {
    return {
      allowed: false,
      reason: '团队模式下子智能体不得直接向用户发送消息，请通过主智能体',
    };
  }

  // ④ 频率
  if (input.recentOutboundCount >= MAX_OUTBOUND_PER_MINUTE) {
    return {
      allowed: false,
      reason: `超过出站频率上限（${MAX_OUTBOUND_PER_MINUTE} 条/分钟）`,
    };
  }

  // ⑤ 优先级提升：只有 Leader / user 可用 P0/P1
  let adjustedPriority: DeliveryPriority | undefined;
  const canRaise = sender.role === 'main' || sender.id === USER_ID;
  if (!canRaise && (priority === 'P0' || priority === 'P1')) {
    adjustedPriority = 'P2';
  }

  // ⑥ 长度（截断而非拒绝）
  const truncatedTo =
    input.textLength > MAX_MESSAGE_CHARS ? MAX_MESSAGE_CHARS : undefined;

  return {
    allowed: true,
    ...(adjustedPriority ? { adjustedPriority } : {}),
    ...(truncatedTo ? { truncatedTo } : {}),
  };
}

/**
 * 简单的出站频率计数器（per sender 滑动窗口）。
 *
 * 为什么不用定时器：只需在发送时惰性清理过期时间戳，零后台开销（契约 C6）。
 */
export class OutboundRateCounter {
  private readonly hits = new Map<string, number[]>();

  /** 记录一次出站，返回当前窗口内的总数 */
  record(senderId: string, now: number): number {
    const windowStart = now - 60_000;
    const list = (this.hits.get(senderId) ?? []).filter((t) => t > windowStart);
    list.push(now);
    this.hits.set(senderId, list);
    return list.length;
  }

  /** 只读查询（不记录） */
  count(senderId: string, now: number): number {
    const windowStart = now - 60_000;
    return (this.hits.get(senderId) ?? []).filter((t) => t > windowStart).length;
  }

  /** 清空（会话结束时调用） */
  reset(senderId?: string): void {
    if (senderId) this.hits.delete(senderId);
    else this.hits.clear();
  }
}
