/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 请示路由（FR-2.5）—— 子智能体的问题该由谁裁决。
 *
 * ## 设计原则（v2.0 调整）
 *
 * **所有请示一律交给主智能体决定**，包括破坏性操作、范围变更、需要外部信息。
 * 主智能体作为团队 Leader，有权判断：
 * - 自行裁决（实现细节、命名、代码风格）
 * - 必要时再升级到人（通过 steerUser 注入主 loop 后，Leader 自行判断是否需要问人）
 *
 * 这样做的理由：
 * 1. 减少对人的打扰，让团队真正自主运转
 * 2. 主智能体拥有完整上下文，能做出更合理的判断
 * 3. 即使破坏性操作，主智能体也可以在升级前先行确认方案
 *
 * ## 分类仍保留（用于审计与日志）
 *
 * | 类别 | 例子 | 说明 |
 * |---|---|---|
 * | 范围变更 | 「加个导出功能」「需求改成方案 B」 | 超出已批准方案 |
 * | 破坏性操作 | 「删掉旧表」「force push」 | 不可逆操作 |
 * | 需要外部信息 | 「需要产品决定优先级」「缺少生产环境凭证」 | Agent 无法凭空知道 |
 * | 自决 | 接口签名、命名、实现细节 | 主智能体自行定 |
 *
 * ## 为什么用规则而不是 LLM
 *
 * 裁决发生在子智能体阻塞的同步路径上。调模型判定会额外阻塞数十秒，
 * 而"删除表"这类词根本不需要语义理解。
 * 分类结果用于日志审计，不用于拦截——拦截一律由主智能体自行判断。
 */

/** 路由类别 */
export type DecisionRouteKind =
  | 'scope_change'
  | 'destructive'
  | 'external_info'
  /** 主智能体可自决 */
  | 'self_decidable';

export interface DecisionRouting {
  readonly kind: DecisionRouteKind;
  /** 是否必须升级到人（v2.0：一律 false，所有请示交给主智能体决定） */
  readonly escalateToHuman: boolean;
  /** 分类说明（用于日志审计） */
  readonly reason?: string;
}

/** 破坏性操作：不可逆（v2.0：分类仍保留，但交由主智能体裁决而非自动升级） */
const DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
  // 放宽到 20 字符：「需要删除旧的 payments 表」中间隔了 12 个字符
  /删除[^\u3002\uff01\uff1f]{0,20}(表|数据库|数据|索引|分支|仓库)/,
  /清空[^\u3002\uff01\uff1f]{0,10}(表|数据|目录)/,
  /drop\s+(table|database|index)/i,
  /truncate\s+table/i,
  /rm\s+-rf/i,
  /force\s*-?\s*push/i,
  /git\s+reset\s+--hard/i,
  /回滚(全部|所有)[^\u3002\uff01\uff1f]{0,10}(提交|变更)/,
  /覆盖[^\u3002\uff01\uff1f]{0,10}(生产|线上)/,
];

/** 范围变更：超出已批准方案 */
const SCOPE_PATTERNS: readonly RegExp[] = [
  // 「加一个导出功能」中间有修饰词，不能紧跟
  /加(一个|个)?[^\u3002\uff01\uff1f]{0,10}(功能|模块|页面|接口)/,
  /再[^\u3002\uff01\uff1f]{0,4}做一个/,
  /顺手做/,
  /需求(有)?(变更|改了)/,
  /范围(有)?(变更|变大|变小)/,
  /多做[^\u3002\uff01\uff1f]{0,10}(功能|需求)/,
  /原来没说要/,
  /额外(加|做)/,
];

/** 需要外部信息：Agent 无法凭空知道 */
const EXTERNAL_PATTERNS: readonly RegExp[] = [
  /需要.{0,8}(密钥|api\s*key|凭证|账号|token)/i,
  /缺少.{0,6}(生产|线上|测试)环境/,
  /需要.{0,6}(产品|业务|运营).{0,4}(决定|确认)/,
  /优先级.{0,6}(需要|由).{0,4}(人|产品)/,
  /无法.{0,6}(判断|确定).{0,6}(需求|期望)/,
  /合规|法务|安全审计/,
];

function matchAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}

/**
 * 判断一条请示该由谁裁决。
 *
 * 优先级：destructive > scope_change > external_info > self_decidable
 *
 * **v2.0 调整**：`escalateToHuman` 一律返回 `false`，所有请示交给主智能体决定。
 * 分类结果仅用于日志审计，不用于拦截。
 */
export function routeDecision(text: string | null | undefined): DecisionRouting {
  const raw = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) {
    return { kind: 'self_decidable', escalateToHuman: false };
  }

  if (matchAny(raw, DESTRUCTIVE_PATTERNS)) {
    return {
      kind: 'destructive',
      escalateToHuman: false, // v2.0：交给主智能体决定
      reason: '涉及不可逆操作（已转交主智能体裁决）',
    };
  }

  if (matchAny(raw, SCOPE_PATTERNS)) {
    return {
      kind: 'scope_change',
      escalateToHuman: false, // v2.0：交给主智能体决定
      reason: '超出已批准的需求范围（已转交主智能体裁决）',
    };
  }

  if (matchAny(raw, EXTERNAL_PATTERNS)) {
    return {
      kind: 'external_info',
      escalateToHuman: false, // v2.0：交给主智能体决定
      reason: '需要外部信息（已转交主智能体裁决）',
    };
  }

  return { kind: 'self_decidable', escalateToHuman: false };
}

/**
 * 生成 `decision` 工作事件的 payload（AC-2.5.2）。
 *
 * 四要素：裁决人、结论、依据、时间（时间由 event 的 ts 承载）。
 */
export function buildDecisionPayload(input: {
  readonly decidedBy: string;
  readonly question: string;
  readonly conclusion: string;
  readonly basis?: string;
  readonly triggerMessageIds?: readonly string[];
}): Record<string, unknown> {
  return {
    decidedBy: input.decidedBy,
    question: truncate(input.question, 120),
    conclusion: truncate(input.conclusion, 120),
    ...(input.basis ? { basis: truncate(input.basis, 120) } : {}),
    ...(input.triggerMessageIds && input.triggerMessageIds.length > 0
      ? { triggerMessageIds: input.triggerMessageIds }
      : {}),
  };
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/** 分类说明（用于日志审计，v2.0 后不再用于人工升级路径） */
export function describeRouting(r: DecisionRouting): string {
  switch (r.kind) {
    case 'destructive': return '需要确认：涉及不可逆操作';
    case 'scope_change': return '需要确认：超出已批准范围';
    case 'external_info': return '需要你提供信息';
    case 'self_decidable': return '主智能体可自行决定';
  }
}
