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

/**
 * v2.4.1 · 这个双人线程是否等价于「主对话」（人 ↔ 主智能体）。
 *
 * 为什么必须单独判定：Leader 只有一条输出流（主对话区），
 * `dm--user--<leaderId>` 只是镜像入口。UI 若把它当普通会话打开，
 * 会用一个会话面板替掉 Composer —— 协作模式（专家/团队）、模式选择器、
 * 草稿全部消失，用户看到的就是“切回主智能体后发送窗口没还原”。
 *
 * @param leaderIds 所有可能的主智能体 id（`'leader'` + 各团队的 `leaderId`）
 */
export function isLeaderDmThread(
  threadKey: string,
  leaderIds: ReadonlySet<string>,
  userId = 'user',
): boolean {
  const peer = peerOf(threadKey, userId);
  return peer !== null && leaderIds.has(peer);
}

/**
 * v2.4.2 · 是否接受一条带会话标识的线程回包（消息 / 落盘缓存共用）。
 *
 * `'default'` 是**通配符**：表示 UI 还没有会话（宿主启动时不自动恢复
 * `currentSession`，回包里的会话是“最近会话”）。不放行的话，重载后
 * 打开任何窗口都会因为会话对不上而被丢弃 —— 面板永久空白。
 *
 * 其余情况严格相等：切会话后迟到的旧回包必须丢弃，否则会污染新会话缓冲。
 */
export function acceptThreadPayload(expectSessionId: string, payloadSessionId: string): boolean {
  if (expectSessionId === 'default') return true;
  return expectSessionId === payloadSessionId;
}
