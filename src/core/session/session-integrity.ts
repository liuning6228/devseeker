/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 会话快照与事件回放的完整性比较。
 *
 * 只做只读判断，不修改 session；自动修复由宿主按 recoverable 判定执行。
 */

import type { Message } from '../../providers/types.js';

export type SessionIntegrityIssue =
  | 'ok'
  | 'no_replay'
  | 'replay_extends'
  | 'snapshot_extends'
  | 'diverged';

export interface SessionIntegrityResult {
  readonly ok: boolean;
  /** 快照是回放的严格前缀：丢失了后续消息，可安全用回放补齐。 */
  readonly recoverable: boolean;
  readonly issue: SessionIntegrityIssue;
  readonly snapshotCount: number;
  readonly replayCount: number;
  readonly message?: string;
}

function modelMessages(messages: readonly Message[]): Message[] {
  return messages.filter((message) => message.role !== 'system');
}

function isPrefix(prefix: readonly Message[], full: readonly Message[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (JSON.stringify(prefix[i]) !== JSON.stringify(full[i])) return false;
  }
  return true;
}

export function validateSessionSnapshot(
  snapshot: readonly Message[],
  replay: readonly Message[] | undefined,
): SessionIntegrityResult {
  const actual = modelMessages(snapshot);
  if (!replay) {
    return {
      ok: true,
      recoverable: false,
      issue: 'no_replay',
      snapshotCount: actual.length,
      replayCount: 0,
      message: '没有压缩回放基线，无法比较',
    };
  }
  const expected = modelMessages(replay);
  if (actual.length === expected.length
    && JSON.stringify(actual) === JSON.stringify(expected)) {
    return {
      ok: true,
      recoverable: false,
      issue: 'ok',
      snapshotCount: actual.length,
      replayCount: expected.length,
    };
  }
  if (isPrefix(actual, expected)) {
    return {
      ok: false,
      recoverable: true,
      issue: 'replay_extends',
      snapshotCount: actual.length,
      replayCount: expected.length,
      message: `会话快照 ${actual.length} 条，事件回放 ${expected.length} 条；快照缺少 ${expected.length - actual.length} 条，可用回放补齐`,
    };
  }
  if (isPrefix(expected, actual)) {
    return {
      ok: false,
      recoverable: false,
      issue: 'snapshot_extends',
      snapshotCount: actual.length,
      replayCount: expected.length,
      message: `会话快照 ${actual.length} 条，事件回放 ${expected.length} 条；快照有 ${actual.length - expected.length} 条回放中没有的内容，不自动覆盖`,
    };
  }
  return {
    ok: false,
    recoverable: false,
    issue: 'diverged',
    snapshotCount: actual.length,
    replayCount: expected.length,
    message: `会话快照 ${actual.length} 条，事件回放 ${expected.length} 条；内容已分叉，需要人工确认`,
  };
}


export interface ReplayTurnBatch {
  readonly seq?: number;
  readonly turnId?: string;
  readonly createdAt?: number;
  readonly messages: readonly Message[];
}

export interface MergedReplay {
  readonly messages: Message[];
  /** 时间早于压缩基线的过期事件数（被丢弃） */
  readonly timeFilteredEvents: number;
  /** 同 turnId 且消息体完全一致的重复事件数（被去重） */
  readonly duplicateEvents: number;
  /** afterMessages 尾部与后续事件头部重叠的消息数（被裁剪） */
  readonly overlapTrimmed: number;
}

/**
 * v3.9.4 · 合并压缩基线快照与后续 turn 事件，并做三类清洗：
 * 1. 丢弃创建时间早于基线压缩事件的过期事件（避免基线 seq 异常/清理竞态导致旧消息回灌）；
 * 2. 去掉 turnId + payload 完全相同的重复事件（避免重放/续跑重复写入）；
 * 3. 裁剪 afterMessages 后缀与后续事件前缀的重叠部分（避免边界重复）。
 *
 * 纯函数，便于单测；任何清洗都会通过统计字段回传以便宿主记录日志。
 */
export function mergeReplayMessages(
  afterMessages: readonly Message[],
  batches: readonly ReplayTurnBatch[],
  opts: { readonly since?: number } = {},
): MergedReplay {
  let timeFilteredEvents = 0;
  let lastKey: string | undefined;
  let lastAt: number | undefined;
  let duplicateEvents = 0;
  const laterMessages: Message[] = [];
  for (const batch of batches) {
    if (opts.since !== undefined && batch.createdAt !== undefined && batch.createdAt < opts.since) {
      timeFilteredEvents += 1;
      continue;
    }
    const key = `${batch.turnId ?? ''}|${JSON.stringify(batch.messages)}`;
    // v3.9.4 · 只把「紧跟在上一条事件之后、5s 内、时间戳齐全」的同 key 事件视为重复写入
    if (
      lastKey === key
      && lastAt !== undefined
      && batch.createdAt !== undefined
      && Math.abs(batch.createdAt - lastAt) <= 5_000
    ) {
      duplicateEvents += 1;
      continue;
    }
    lastKey = key;
    lastAt = batch.createdAt;
    laterMessages.push(...batch.messages);
  }
  let overlapTrimmed = 0;
  const maxOverlap = Math.min(afterMessages.length, laterMessages.length);
  // v3.9.4 · 仅裁剪 >=2 条的重叠段：单条重复消息（如连续发送相同“继续”）可能是合法交互，不能误删
  for (let k = maxOverlap; k >= 2; k -= 1) {
    let matches = true;
    for (let i = 0; i < k; i += 1) {
      if (
        JSON.stringify(afterMessages[afterMessages.length - k + i])
        !== JSON.stringify(laterMessages[i])
      ) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlapTrimmed = k;
      break;
    }
  }
  return {
    messages: [...afterMessages, ...laterMessages.slice(overlapTrimmed)],
    timeFilteredEvents,
    duplicateEvents,
    overlapTrimmed,
  };
}
