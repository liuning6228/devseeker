/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 多智能体协作 · 领域类型（设计方案 §4.2）
 *
 * 分层约定：本文件只有类型，**不 import vscode、不含逻辑**。
 * DB 读写见 `thread-store.ts`，key 派生见 `thread-key.ts`。
 */

import type { CollabMode } from '../../shared/protocol.js';

/** 线程种类。`user-agent` 同时覆盖「人↔主智能体」与「人↔专家」 */
export type ThreadKind = 'user-agent' | 'agent-agent' | 'group';

/** 参与者（落库时存 JSON 数组） */
export interface ThreadParticipant {
  /** `user` 固定；agent 用稳定 id（如 `leader` / `agent-1`） */
  readonly id: string;
  readonly name: string;
  readonly type: 'human' | 'agent';
  /** 仅 agent 有；Leader 为 main */
  readonly role?: 'main' | 'worker';
  /** 仅 agent 有：专家类型（Agent / Planner / Debugger …） */
  readonly agentType?: string;
}

/** 线程（`threads` 表一行） */
export interface Thread {
  readonly threadKey: string;
  readonly sessionId: string;
  readonly kind: ThreadKind;
  readonly mode: CollabMode;
  readonly participants: readonly ThreadParticipant[];
  /** 群聊专属 */
  readonly group?: {
    readonly groupId: string;
    readonly name: string;
    readonly ownerId: string;
    readonly description?: string;
  };
  /** 单调递增，从 1 开始 */
  readonly seq: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archived: boolean;
}

/** 消息内容种类 */
export type MessageKind =
  | 'text'
  | 'code_change'
  | 'task_assign'
  | 'progress'
  | 'system'
  /** 组织架构方案（FR-2.2：以消息形式呈现） */
  | 'org_plan';

/** 投递优先级（设计方案 §6.5） */
export type DeliveryPriority = 'P0' | 'P1' | 'P2' | 'P3';

/** 单收件人的投递状态（设计方案 §6.4.4） */
export type DeliveryState = 'queued' | 'delivered' | 'consumed' | 'digested' | 'dropped';

/**
 * 投递条目（`mailboxes` 表一行）。
 *
 * **一条消息投 N 份**（I4）：每个收件人一条独立生命周期，
 * 因此「Agent-1 已读」不会影响「Agent-2 未读」。
 */
export interface MailboxEntry {
  readonly entryId: string;
  readonly agentId: string;
  readonly messageId: string;
  readonly threadKey: string;
  readonly priority: DeliveryPriority;
  readonly state: DeliveryState;
  readonly queuedAt: number;
  readonly deliveredAt?: number;
  readonly consumedAt?: number;
  /** 消费时的安全点标识，如 `turn-boundary@turn=7` */
  readonly safePoint?: string;
  /** 合并了多少条（batch-coalesce 时 > 1） */
  readonly coalescedCount?: number;
}

/** 附件（文件差异 / 计划 / 文件 / 日志） */
export interface ChatAttachment {
  readonly type: 'file_diff' | 'plan' | 'file' | 'log';
  readonly ref: string;
  readonly title: string;
  readonly meta?: Readonly<Record<string, string | number>>;
}

/** 聊天消息（`thread_messages.payload` 的 JSON 本体） */
export interface ChatMessage {
  readonly messageId: string;
  readonly threadKey: string;
  /** 线程内单调递增，用于排序与补洞 */
  readonly seq: number;
  readonly ts: number;
  readonly sender: ThreadParticipant;
  /** 群聊为群 id；私聊为对方 id 数组 */
  readonly recipientIds: readonly string[];
  readonly kind: MessageKind;
  readonly content: {
    readonly text: string;
    /** 被 @ 的 agent id */
    readonly mentions?: readonly string[];
    /** 引用回复 */
    readonly replyTo?: string;
    readonly attachments?: readonly ChatAttachment[];
  };
  readonly delivery: {
    readonly priority: DeliveryPriority;
    /** 是否要求被 @ 者必须回复（FR-4.2） */
    readonly requiresReply: boolean;
    /** 回执不计入对聊刹车（§6.6） */
    readonly isAck?: boolean;
  };
}

/** @ 回应义务（`mention_obligations` 表一行） */
export type ObligationState = 'pending' | 'answered' | 'escalated' | 'waived';

export interface MentionObligation {
  readonly obligationId: string;
  readonly threadKey: string;
  readonly messageId: string;
  readonly mentionedAgentId: string;
  readonly issuerId: string;
  readonly createdAt: number;
  readonly deadlineAt: number;
  readonly state: ObligationState;
  readonly answerMessageId?: string;
  readonly escalatedAt?: number;
}

/** 工作事件类型（设计方案 §4.2.9） */
export type WorkEventType =
  | 'tool_call'
  | 'state_change'
  | 'plan_change'
  | 'phase_change'
  | 'steering'
  | 'blocker'
  /** 主智能体对子智能体请示的裁决（FR-2.5） */
  | 'decision';

/** 工作事件（`work_events` 表一行） */
export interface WorkEvent {
  readonly eventId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly type: WorkEventType;
  readonly ts: number;
  /** 发生时的轮次；非 loop 内事件为 0 */
  readonly turn: number;
  readonly payload: Readonly<Record<string, unknown>>;
  /** 仅 plan_change：触发它的消息 id 列表（因果链，BR-6） */
  readonly triggerMessageIds?: readonly string[];
}

/**
 * 追加消息的输入（不含 seq，由 store 在事务内分配）。
 */
export interface AppendMessageInput {
  readonly threadKey: string;
  readonly messageId: string;
  readonly ts: number;
  readonly sender: ThreadParticipant;
  readonly recipientIds: readonly string[];
  readonly kind: MessageKind;
  readonly content: ChatMessage['content'];
  readonly delivery: ChatMessage['delivery'];
}
