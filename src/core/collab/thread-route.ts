/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 线程键解析（v2.3.8）
 *
 * 用户从 UI 发消息时只持有 `threadKey`，宿主必须反解出「这条消息该投给谁」。
 * 规则与 `thread-key.ts` 的派生严格互逆：
 *
 * ```
 * dm--a--b        → 双人线程（a、b 按字典序，可能是 user + agent，也可能 agent + agent）
 * group--<gid>    → 群聊
 * ```
 *
 * 为什么单独成模块：错解会把用户消息投给错误的对象（甚至投给不存在的人），
 * 而且这类错误不会有异常，只会“消息发出了但没人收到”。纯函数便于单测。
 */

export type ThreadRoute =
  | { readonly kind: 'dm'; readonly a: string; readonly b: string }
  | { readonly kind: 'group'; readonly groupId: string };

/** 解析线程键；无法识别返回 null（调用方应拒绝而不是猜） */
export function parseThreadKey(threadKey: string): ThreadRoute | null {
  if (typeof threadKey !== 'string') return null;
  const key = threadKey.trim();
  if (!key) return null;

  if (key.startsWith('group--')) {
    const groupId = key.slice('group--'.length);
    return groupId ? { kind: 'group', groupId } : null;
  }
  if (key.startsWith('dm--')) {
    const rest = key.slice('dm--'.length);
    // 参与者 id 本身可能含 '-'，所以按最后一个 '--' 切分而不是 split('-')
    const idx = rest.lastIndexOf('--');
    if (idx <= 0 || idx + 2 >= rest.length) return null;
    const a = rest.slice(0, idx);
    const b = rest.slice(idx + 2);
    if (!a || !b || a === b) return null;
    return { kind: 'dm', a, b };
  }
  return null;
}

/**
 * 双人线程里「另一个人」是谁。
 *
 * @returns 对方 id；自己是唯一参与者 / 自己不在线程里 → null
 */
export function peerOf(threadKey: string, selfId = 'user'): string | null {
  const route = parseThreadKey(threadKey);
  if (!route || route.kind !== 'dm') return null;
  if (route.a === selfId) return route.b;
  if (route.b === selfId) return route.a;
  return null;
}

/** 判断这个线程是不是「人 ↔ 某个 agent」 */
export function isUserAgentThread(threadKey: string, agentId: string, userId = 'user'): boolean {
  return peerOf(threadKey, userId) === agentId;
}
