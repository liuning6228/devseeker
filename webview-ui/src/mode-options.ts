/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 工作模式 × 协作规模 的正交解析（v2.1 修正）
 *
 * ## 为什么要有这个文件
 *
 * v2.0 的 Composer 用「智能问答 / 专家 / 团队」三模式**替换**了四模式选择器
 * （见 `Composer.tsx` 旧实现）。这带来三个问题：
 *
 * 1. **能力丢失**：开启协作后「规划师」不可达，而团队组建的四阶段流程
 *    （创建→沟通→方案→批准）本身就是规划行为；
 * 2. **同名不同义**：协作的 `qa` 与工作模式的 `ask` 在 UI 上都叫「智能问答」，
 *    背后却是两套权限实现（`collab/mode.ts` 的能力矩阵 vs `modes/index.ts` 的
 *    safetyLevel 过滤）；
 * 3. **默认值跳变**：`collabMode` 默认 `expert`，一开协作就从「智能体」变成
 *    「专家模式」，用户没有点过任何东西。
 *
 * ## 修正后的模型
 *
 * ```
 * 工作模式（决定工具权限）：智能体 | 规划师 | 调试专家 | 智能问答
 * 协作规模（决定派多少人）：单人   | 专家并行 | 团队
 * ```
 *
 * 两个维度正交：工作模式始终可选；协作规模只在「智能体」模式下出现。
 *
 * 为什么只在智能体模式下可选：
 * - `plan` / `debug` 有固定的只读/排障流程，组队会打乱它们的行为边界；
 * - `ask` 本身就不派活（只读检索）；
 * - 只有 `agent` 是「什么都允许」的模式，派多少人交给用户决定才合理。
 */

/** 工作模式（与 `src/core/modes/index.ts` 的 `Mode` 对齐） */
export type WorkMode = 'agent' | 'plan' | 'debug' | 'ask';

/** 协作规模（`off` 是 v2.1 新增：不派团队） */
export type CollabScope = 'off' | 'expert' | 'team';

export interface CollabScopeOption {
  readonly id: CollabScope;
  readonly label: string;
  readonly hint: string;
}

/** 协作规模下拉的可选项（顺序即 UI 顺序） */
export const COLLAB_SCOPE_OPTIONS: readonly CollabScopeOption[] = [
  {
    id: 'off',
    label: '单人',
    hint: '不派团队：由主智能体独自完成，行为与未开启协作一致',
  },
  {
    id: 'expert',
    label: '专家并行',
    hint: '并行咨询：主智能体在同一轮派多个只读子智能体分头调研',
  },
  {
    id: 'team',
    label: '团队',
    hint: '组队执行：Leader + Worker 分工，可写入、可群聊、可 @ 提及',
  },
] as const;

/** `id` → `hint` 的查表（下拉 title 用），缺省落到 `off` */
export function collabScopeHint(scope: CollabScope | undefined): string {
  const found = COLLAB_SCOPE_OPTIONS.find((o) => o.id === (scope ?? 'off'));
  return found?.hint ?? COLLAB_SCOPE_OPTIONS[0]!.hint;
}

/**
 * 协作规模下拉是否可见。
 *
 * @param collabEnabled 总开关 `devSeeker.collab.enabled`
 * @param workMode      当前工作模式（来自 `mode_status.current`）
 */
export function canPickCollabScope(collabEnabled: boolean, workMode: WorkMode | string): boolean {
  return collabEnabled === true && workMode === 'agent';
}

/**
 * 工作模式下拉的选项。
 *
 * 无数据时兜底为单个「智能体」，避免渲染出空下拉（用户看到的是"模式选不了"）。
 */
export function resolveWorkModeOptions(
  available: ReadonlyArray<{ id: string; label: string }> | undefined,
): ReadonlyArray<{ id: string; label: string }> {
  if (available && available.length > 0) {
    return available.map((m) => ({ id: m.id, label: m.label }));
  }
  return [{ id: 'agent', label: '智能体' }];
}

/**
 * 归一化协作规模：未设置 / 非法值一律按 `off`。
 *
 * 为什么不用 `expert` 兜底：v2.0 用 `expert` 兜底导致"开协作即切专家模式"的
 * 静默变化（用户没点过任何东西）。`off` 才是"未选择"的正确语义。
 */
export function normalizeCollabScope(scope: string | undefined): CollabScope {
  return scope === 'expert' || scope === 'team' ? scope : 'off';
}

/**
 * 侧栏「组织架构」Tab 是否可用。
 *
 * 只读问答不碰工作区，展示组织结构会让人误以为它在管团队（FR-6.1.2）。
 * v2.1 起判断依据从「协作模式 == qa」改为「工作模式 == ask」——
 * 因为协作维度已不再包含 `qa`，只读语义统一由工作模式承载。
 */
export function isOrgTabAvailable(workMode: WorkMode | string): boolean {
  return workMode !== 'ask';
}
