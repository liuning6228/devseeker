/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 线程键派生（设计方案 §4.2.4）—— 「窗口复用」的唯一判据。
 *
 * 四条不变量（单测覆盖）：
 * 1. **幂等**：同输入必得同输出；
 * 2. **对称**：`dm--a--b` === `dm--b--a`（字典序排序保证）；
 * 3. **无碰撞**：不同参与者集合不产生同 key；
 * 4. **可解析**：能从 key 取回参与者 id。
 *
 * 为什么 `user-agent` 与 `agent-agent` 共用 `dm--` 前缀：
 * 二者结构完全一致（恰好两个参与者），`kind` 存在 `threads` 表里，
 * key 只负责唯一性。这样「人↔主智能体」与「agent↔agent」用同一套前缀，
 * 将来增加第三种双人关系也不需要迁移。
 */

import type { ThreadKind } from './types.js';

/** `dm--` 前缀（双人线程） */
const DM_PREFIX = 'dm--';
/** `group--` 前缀 */
const GROUP_PREFIX = 'group--';

export interface DeriveThreadKeyInput {
  readonly kind: ThreadKind;
  readonly participantIds: readonly string[];
  /** 群聊必填（群 id 稳定，改名不改 id） */
  readonly groupId?: string;
}

/**
 * 派生线程键。
 *
 * @throws 群聊缺 `groupId`、双人线程参与者数 ≠ 2
 */
export function deriveThreadKey(input: DeriveThreadKeyInput): string {
  switch (input.kind) {
    case 'group': {
      const gid = input.groupId?.trim();
      if (!gid) throw new Error('group thread 必须提供非空 groupId');
      return `${GROUP_PREFIX}${gid}`;
    }
    case 'user-agent':
    case 'agent-agent': {
      const ids = input.participantIds.map((s) => s.trim()).filter(Boolean);
      if (ids.length !== 2) {
        throw new Error(`${input.kind} thread 必须恰好 2 个参与者，实际 ${ids.length}`);
      }
      return `${DM_PREFIX}${[...ids].sort().join('--')}`;
    }
    default: {
      // 穷尽检查：新增 ThreadKind 时此处编译报错
      const never: never = input.kind;
      throw new Error(`未知 thread kind: ${String(never)}`);
    }
  }
}

/**
 * 从 threadKey 取回参与者 id（迁移校验 / 调试用）。
 *
 * 注意：`dm--` 同时表示 `user-agent` 与 `agent-agent`，本函数**不返回 kind**
 * —— kind 以 `threads` 表为准，不从 key 反推。
 *
 * @returns 参与者 id 数组；格式非法返回 `null`
 */
export function parseThreadKey(key: string): readonly string[] | null {
  if (key.startsWith(GROUP_PREFIX)) {
    const gid = key.slice(GROUP_PREFIX.length);
    return gid ? [gid] : null;
  }
  if (key.startsWith(DM_PREFIX)) {
    const ids = key.slice(DM_PREFIX.length).split('--').filter(Boolean);
    return ids.length === 2 ? ids : null;
  }
  return null;
}

/** 是否为双人线程键 */
export function isDirectThreadKey(key: string): boolean {
  return key.startsWith(DM_PREFIX);
}

/** 是否为群聊线程键 */
export function isGroupThreadKey(key: string): boolean {
  return key.startsWith(GROUP_PREFIX);
}
