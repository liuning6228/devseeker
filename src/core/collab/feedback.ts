/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 反馈判定（设计方案 §6.10.1）—— 用户在方案消息后的回复必须先分类，再决定动作。
 *
 * **不允许「猜一个执行」**。四条不变量：
 * 1. **混合信号按 adjust**：「可以，但是前端先别动」→ adjust（不是 approve）；
 *    忽略其中的调整意图会造成事故（AC-2.2.9）；
 * 2. **ambiguous 永不等于 approve**：宁可 hold，不可做错；
 * 3. **只追问一次**：第二次仍模糊 → hold，不再追问（AC-2.2.8）；
 * 4. **silent 不超时**：方案保持 pending，不自动执行。
 *
 * 本文件是纯函数，不依赖 LLM、不依赖 vscode；
 * 真实实现可先用本规则做**兜底**，再用模型判定覆盖长尾表达。
 */

/** 反馈分类 */
export type FeedbackVerdict =
  /** 明确批准 */
  | { readonly kind: 'approve' }
  /** 明确调整（带指令文本） */
  | { readonly kind: 'adjust'; readonly instruction: string }
  /** 模糊（候选理解由上层根据方案生成） */
  | { readonly kind: 'ambiguous'; readonly raw: string }
  /** 未回复 */
  | { readonly kind: 'silent' };

/** 应执行的动作 */
export type FeedbackAction = 'create' | 'revise' | 'clarify' | 'hold';

/** 调整意图词（优先级最高，命中即 adjust） */
const ADJUST_PATTERNS: readonly RegExp[] = [
  /不要/,
  /不需要/,
  /去掉/,
  /删掉/,
  /改成/,
  /改为/,
  /换成/,
  /加一个/,
  /再加/,
  /增加/,
  /减少/,
  /调整/,
  /别动/,
  /先别/,
  /不用/,
];

/** 纯批准词（只有在**不含**调整意图时才生效） */
const APPROVE_PATTERNS: readonly RegExp[] = [
  /^可以$/,
  /^行$/,
  /^好$/,
  /^好的$/,
  /^同意$/,
  /^批准$/,
  /^没问题$/,
  /^就这样$/,
  /^就按这个/,
  /^开始吧$/,
  /^创建吧$/,
  /^确认$/,
  /^ok$/i,
  /^yes$/i,
];

/** 模糊/试探词 */
const AMBIGUOUS_PATTERNS: readonly RegExp[] = [
  /再想想/,
  /再看看/,
  /有点多/,
  /有点少/,
  /是不是/,
  /感觉/,
  /差不多/,
  /行吗/,
  /先等等/,
  /说不上/,
  /嗯/,
  /^\.{2,}$/,
];

/**
 * 分类用户反馈。
 *
 * 判定顺序（**固定，不得调换**）：
 * 1. 空/未回复 → `silent`
 * 2. 含调整意图 → `adjust`（**即使同时说了"可以"**）
 * 3. 纯批准 → `approve`
 * 4. 模糊词 → `ambiguous`
 * 5. 其他 → `ambiguous`（**默认保守**）
 */
export function classifyFeedback(text: string | null | undefined): FeedbackVerdict {
  const raw = (text ?? '').trim();
  if (raw.length === 0) return { kind: 'silent' };

  // ① 调整优先（混合信号按 adjust）
  if (ADJUST_PATTERNS.some((re) => re.test(raw))) {
    return { kind: 'adjust', instruction: raw };
  }

  // ② 纯批准
  if (APPROVE_PATTERNS.some((re) => re.test(raw))) {
    return { kind: 'approve' };
  }

  // ③ 模糊
  if (AMBIGUOUS_PATTERNS.some((re) => re.test(raw))) {
    return { kind: 'ambiguous', raw };
  }

  // ④ 默认保守
  return { kind: 'ambiguous', raw };
}

/**
 * 由分类决定动作。
 *
 * @param clarifiedOnce 本轮方案是否已经追问过一次
 */
export function decideAction(
  verdict: FeedbackVerdict,
  clarifiedOnce: boolean,
): FeedbackAction {
  switch (verdict.kind) {
    case 'approve':
      return 'create';
    case 'adjust':
      return 'revise';
    case 'ambiguous':
      // 只追问一次：第二次仍模糊 → 保持现状
      return clarifiedOnce ? 'hold' : 'clarify';
    case 'silent':
      return 'hold';
  }
}

/**
 * 一站式：分类 + 决策。
 *
 * ```ts
 * const { verdict, action } = evaluateFeedback(text, alreadyClarified);
 * ```
 */
export function evaluateFeedback(
  text: string | null | undefined,
  clarifiedOnce: boolean,
): { readonly verdict: FeedbackVerdict; readonly action: FeedbackAction } {
  const verdict = classifyFeedback(text);
  return { verdict, action: decideAction(verdict, clarifiedOnce) };
}

/**
 * 判断是否为「混合信号」（同时含批准与调整）。
 *
 * 仅用于日志/埋点 —— 分类结果已经是 `adjust`，不需要再特殊处理。
 *
 * 注意：这里用**宽松**匹配（句中出现即算），与 `classifyFeedback` 的精确短句匹配不同：
 * 分类要严格（避免误判批准），埋点要宽松（观察模型/用户的混合表达频率）。
 */
export function isMixedSignal(text: string | null | undefined): boolean {
  const raw = (text ?? '').trim();
  if (!raw) return false;
  const hasAdjust = ADJUST_PATTERNS.some((re) => re.test(raw));
  const hasApprove = /可以|同意|批准|没问题|就按这个|就这样|^行|^好/.test(raw);
  return hasAdjust && hasApprove;
}
