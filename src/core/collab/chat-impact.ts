/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 聊天影响判定（FR-5.2）—— 一条消息被消费后，对工作产生什么影响。
 *
 * ## 五态
 *
 * | kind | 含义 | 是否改计划 |
 * |---|---|---|
 * | `no-op` | 与本任务无关（闲聊、致谢） | ❌ |
 * | `note` | 记下来，后续实现时参考 | ❌ |
 * | `replan` | 需要调整计划/方案 | ✅（需模型参与） |
 * | `handoff` | 该换别人做 | ❌ |
 * | `blocked` | 卡住了，需要外部信息或权限 | ❌ |
 *
 * ## 为什么先用规则而不是 LLM
 *
 * 判定发生在**轮次边界的同步路径**上，调模型会阻塞主循环。
 * 规则能覆盖多数明确表达（"改为方案 B"、"等你确认"），长尾交给 `note` 兜底 ——
 * 宁可按 note 处理（保守，不改计划），也不误判成 replan（会打乱正在做的事）。
 *
 * 与 `feedback.ts` 的区别：那个判的是**人对方案的反馈**（四分类），
 * 这个判的是**消息对工作的影响**（五态）。两者不能混用。
 */

/** 影响类型 */
export type ChatImpactKind = 'no-op' | 'note' | 'replan' | 'handoff' | 'blocked';

export interface ChatImpact {
  readonly kind: ChatImpactKind;
  /** 一句话说明（写入 `mailboxes.impact`，供时间线与导出读取） */
  readonly summary: string;
  /** 仅 `replan`：建议的新方向（供 Leader 参考，不自动执行） */
  readonly suggestion?: string;
}

/** 明确要求改计划 */
const REPLAN_PATTERNS: readonly RegExp[] = [
  /改(一下)?计划/,
  /重新规划/,
  /调整(一下)?(计划|方案)/,
  /改成方案\s*[A-Za-z一二三]/,
  /换(个|一种)(方案|做法)/,
  /需求(有)?变更/,
  /范围(有)?变更/,
  /加(一个|个)子任务/,
  /去掉(这个)?子任务/,
];

/** 卡住/需要外部输入 */
const BLOCKED_PATTERNS: readonly RegExp[] = [
  /等你(确认|回复|提供)/,
  /缺少(权限|信息|凭证|配置)/,
  /无法(继续|完成|访问)/,
  /需要(你|人工)(确认|介入|授权)/,
  /卡住/,
  /被阻塞/,
];

/** 该换人做 */
const HANDOFF_PATTERNS: readonly RegExp[] = [
  /交给\s*\S+\s*(做|处理)/,
  /让\s*\S+\s*来做/,
  /转给/,
  /分工调整/,
];

/** 需要记下的建议 */
const NOTE_PATTERNS: readonly RegExp[] = [
  /建议/,
  /注意/,
  /记得/,
  /保留(旧|原)/,
  /兼容/,
  /不要(动|改|删)/,
  /最好/,
  /可以考虑/,
];

/** 纯寒暄（明确判 no-op，不进上下文） */
const NOOP_PATTERNS: readonly RegExp[] = [
  /^(收到|好的|好|ok|嗯+|谢谢|thanks?|👍)$/i,
  /^(已读|明白|了解)$/,
];

/**
 * 判定一条消息对工作的影响。
 *
 * 判定顺序（固定）：blocked → replan → handoff → no-op → note → note 兜底。
 *
 * **为什么 blocked 优先于 replan**：卡住比改计划更紧急，
 * 先升级才能让人及时介入。
 *
 * **为什么默认 note 而不是 no-op**：宁可能记一条无用备注，
 * 也不要漏掉真正的指令（no-op 会被直接丢弃）。
 */
export function classifyImpact(text: string | null | undefined): ChatImpact {
  const raw = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return { kind: 'no-op', summary: '空消息' };

  // ① 阻塞：最紧急
  if (BLOCKED_PATTERNS.some((re) => re.test(raw))) {
    return { kind: 'blocked', summary: truncate(raw) };
  }

  // ② 改计划
  const replanHit = REPLAN_PATTERNS.find((re) => re.test(raw));
  if (replanHit) {
    return { kind: 'replan', summary: truncate(raw), suggestion: truncate(raw, 40) };
  }

  // ③ 换人
  if (HANDOFF_PATTERNS.some((re) => re.test(raw))) {
    return { kind: 'handoff', summary: truncate(raw) };
  }

  // ④ 纯寒暄
  if (NOOP_PATTERNS.some((re) => re.test(raw))) {
    return { kind: 'no-op', summary: '寒暄/确认，无需处理' };
  }

  // ⑤ 建议类
  if (NOTE_PATTERNS.some((re) => re.test(raw))) {
    return { kind: 'note', summary: truncate(raw) };
  }

  // ⑥ 兜底：保守记一条 note（不丢信息，但不动计划）
  return { kind: 'note', summary: truncate(raw) };
}

function truncate(s: string, n = 60): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/** 该影响是否需要主智能体重新规划 */
export function requiresReplan(impact: ChatImpact): boolean {
  return impact.kind === 'replan';
}

/** 该影响是否需要升级给人 */
export function requiresHumanAttention(impact: ChatImpact): boolean {
  return impact.kind === 'blocked';
}

/** 序列化为 `mailboxes.impact` 的 JSON */
export function serializeImpact(impact: ChatImpact): string {
  return JSON.stringify(impact);
}

/**
 * 把影响汇总成一行文案（时间线/导出用）。
 */
export function describeImpact(impact: ChatImpact): string {
  switch (impact.kind) {
    case 'no-op': return '无影响';
    case 'note': return `记录：${impact.summary}`;
    case 'replan': return `改计划：${impact.summary}`;
    case 'handoff': return `转交：${impact.summary}`;
    case 'blocked': return `阻塞：${impact.summary}`;
  }
}
