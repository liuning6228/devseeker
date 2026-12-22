/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 多智能体协作 · 配置纯函数与默认值（FR-12）
 *
 * 分层约定：
 * - 本文件**不 import vscode**，只做纯计算，供 core / ui 共用；
 * - 真正读写 VS Code 配置在 `src/ui/collab-config.ts`。
 *
 * 为什么读取侧也要夹取：用户在 settings.json 里手写 `0` 或 `"abc"` 时，
 * VS Code 不一定拦住，会出现「上限 0 → 完全无法创建子智能体」的死局。
 */

import type { CollabConfigSnapshot, CollabMode } from '../../shared/protocol.js';

/** 子智能体数量上限默认值（= package.json 的 default，两处必须一致） */
export const DEFAULT_MAX_SUB_AGENTS = 12;

/** 合法下界 */
export const MAX_SUB_AGENTS_LOWER = 1;

/** 合法上界 */
export const MAX_SUB_AGENTS_UPPER = 50;

/** 合法模式集合（顺序即 UI 展示顺序） */
export const COLLAB_MODES: readonly CollabMode[] = ['qa', 'expert', 'team'] as const;

/**
 * 关闭态快照。
 *
 * `enabled=false` 时所有协作路径都读它，保证行为与 v1.4.2 逐字节等价（C8）。
 */
export const COLLAB_CONFIG_OFF: CollabConfigSnapshot = {
  enabled: false,
  mode: 'qa',
  maxSubAgents: DEFAULT_MAX_SUB_AGENTS,
};

/**
 * 夹取子智能体上限。
 *
 * 五种输入的行为（见 tests/core/collab-config.test.ts）：
 * - `0`     → `1`   （夹到下界，并提示"已调整为最小值"）
 * - `100`   → `50`  （夹到上界）
 * - `'abc'` → `12`  （非数值 → 默认值，**不写入**）
 * - `3.5`   → `12`  （非整数 → 默认值，**不写入**）
 * - `12`    → `12`  （合法原样返回）
 *
 * 边界：`null` / `undefined` / `''` / 布尔值一律回默认值，**不能交给 Number()** ——
 * `Number(null) === 0`、`Number('') === 0`、`Number(true) === 1`，会被误夹成下界。
 */
export function clampMaxSubAgents(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return DEFAULT_MAX_SUB_AGENTS;
  }
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return DEFAULT_MAX_SUB_AGENTS;
  return Math.min(MAX_SUB_AGENTS_UPPER, Math.max(MAX_SUB_AGENTS_LOWER, n));
}

/**
 * 规范化模式值：非法一律回落 `qa`。
 *
 * 为什么默认是 qa 而不是 team：qa 是只读模式，误配置的代价最小。
 */
export function normalizeCollabMode(raw: unknown): CollabMode {
  return typeof raw === 'string' && (COLLAB_MODES as readonly string[]).includes(raw)
    ? (raw as CollabMode)
    : 'qa';
}

/** 该值是否已是合法上限（用于「值未变则不写盘」判断） */
export function isValidMaxSubAgents(raw: unknown): boolean {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return false;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && Number.isInteger(n)
    && n >= MAX_SUB_AGENTS_LOWER && n <= MAX_SUB_AGENTS_UPPER;
}

/**
 * v2.1.6 · 解析当前生效的协作模式（优先级：内部覆盖 > UI 同步 > 默认）。
 *
 * 为什么抽成纯函数：这个优先级曾经出现过真实故障 ——
 * 宿主 `runtimeCollabMode` 为 null 时回落到 `cfg.mode`（恒为 `'qa'`），
 * 而 UI 显示的是「专家」，结果所有 `Agent` 派发被按只读拦掉。
 *
 * 回落到 `expert` 而不是 `qa` 的理由：
 * - `qa` 是「智能问答」的语义，合作者开启协作后默认不该是只读；
 * - UI 本地默认也是 `expert`，两边必须一致；
 * - 关闭态不会走到这里（`enabled=false` 时所有协作路径已短路）。
 */
export function resolveEffectiveCollabMode(input: {
  /** 内部流程强制（如团队创建期间的 `team`） */
  readonly override?: CollabMode | null;
  /** UI 通过 `collab_mode_switch` 同步过来的模式 */
  readonly runtime?: CollabMode | null;
  readonly enabled: boolean;
  /** 配置默认值（无配置项时恒为 `qa`） */
  readonly configMode: CollabMode;
}): CollabMode {
  if (input.override) return input.override;
  if (input.runtime) return input.runtime;
  return input.enabled ? 'expert' : input.configMode;
}
