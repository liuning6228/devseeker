/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Agent 采样参数默认值（M1-A）
 *
 * 背景：`createMessage` 此前只传 messages/tools/signal/modelOverride，
 * temperature / top_p / max_tokens 全部走服务端默认（DeepSeek 系 temperature=1.0），
 * 导致同一需求重跑结果漂移、输出长度不受控。
 *
 * 本模块是「单一事实源」：默认值 + 归一化 + 越界保护。
 * VS Code 配置读取在 panel 侧完成，core 层不依赖 vscode。
 */

/** 采样参数（与 CreateMessageOptions 的可选字段同构） */
export interface AgentSampling {
  temperature: number;
  topP: number;
  maxTokens: number;
}

/**
 * 编码代理推荐值。
 *
 * - temperature 0.2：工具调用/补丁生成需要确定性；1.0 会让同名工具/参数随机漂移。
 * - topP 0.95：与 0.2 温度配合，剪掉长尾低概率 token 而不牺牲代码词汇。
 * - maxTokens 16384：不得低于 `ContextManager` 的 outputReserve（16384），
 *   否则 write_file 一次写长文件会被 length 截断。
 */
export const DEFAULT_AGENT_SAMPLING: Readonly<AgentSampling> = Object.freeze({
  temperature: 0.2,
  topP: 0.95,
  maxTokens: 16384,
});

/** temperature 合法区间（对齐 OpenAI 兼容端点） */
export const TEMPERATURE_RANGE = { min: 0, max: 2 } as const;
/** top_p 合法区间 */
export const TOP_P_RANGE = { min: 0.01, max: 1 } as const;
/** max_tokens 合法区间：下限 1024（低于此无法产出可用补丁），上限 128K */
export const MAX_TOKENS_RANGE = { min: 1024, max: 131_072 } as const;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * 把（可能来自用户配置的）部分采样参数归一化为完整值。
 *
 * 非法/缺失字段回落到推荐值；数值越界被夹取而非丢弃（用户填 0.0 应保留）。
 */
export function resolveAgentSampling(partial?: Partial<AgentSampling> | null): AgentSampling {
  const p = partial ?? {};
  const temperature =
    typeof p.temperature === 'number'
      ? clamp(p.temperature, TEMPERATURE_RANGE.min, TEMPERATURE_RANGE.max)
      : DEFAULT_AGENT_SAMPLING.temperature;
  const topP =
    typeof p.topP === 'number'
      ? clamp(p.topP, TOP_P_RANGE.min, TOP_P_RANGE.max)
      : DEFAULT_AGENT_SAMPLING.topP;
  const maxTokens =
    typeof p.maxTokens === 'number' && Number.isFinite(p.maxTokens) && p.maxTokens > 0
      ? clamp(Math.round(p.maxTokens), MAX_TOKENS_RANGE.min, MAX_TOKENS_RANGE.max)
      : DEFAULT_AGENT_SAMPLING.maxTokens;
  return { temperature, topP, maxTokens };
}

/** 默认输出预留：maxTokens 缺失时的兼容值 */
export const DEFAULT_OUTPUT_RESERVE = 4096;
/** 输出预留占上下文窗口的上限比例（超过一半就没有可言可读的历史空间） */
const MAX_OUTPUT_RESERVE_RATIO = 0.5;
/** 输出预留下限：低于此值单次回复无法产出一个完整补丁 */
const MIN_OUTPUT_RESERVE = 1024;

/**
 * 计算上下文给「输出」预留的 token 数（M5-A2）。
 *
 * 旧行为直接把 `agent.maxTokens` 当作预留，而 `maxTokens` 的合法区间（1024–131072）
 * 与模型窗口无关：8K 窗口配 16K maxTokens → `inputBudget` 为负 →
 * `usageRatio < 阈值` 恒成立 → **压缩永不触发**，历史一路膨胀到安全帽后直接溢出。
 *
 * 约束：
 * - 不超过窗口的一半（给历史/系统提示留出空间）；
 * - 不低于 1024（否则单次回复太短，写长文件必被 length 截断）；
 * - 不超过用户配置的 maxTokens（预留多于上限等于浪费）。
 */
export function resolveOutputReserve(maxTokens: number, contextWindow: number): number {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 128_000;
  const wanted = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_OUTPUT_RESERVE;
  const cap = Math.floor(win * MAX_OUTPUT_RESERVE_RATIO);
  return Math.max(MIN_OUTPUT_RESERVE, Math.min(wanted, cap));
}

/** 把上行 `max_tokens` 夹到窗口的一半内（服务端不接受超过窗口的输出上限） */
export function clampMaxTokensToWindow(maxTokens: number, contextWindow: number): number {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 128_000;
  return Math.max(1, Math.min(maxTokens, Math.floor(win * MAX_OUTPUT_RESERVE_RATIO)));
}

/** 只保留显式给定的字段（用于 createMessage 透传，避免覆盖 Provider 自身默认） */
export function pickSampling(sampling: AgentSampling | undefined): {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
} {
  if (!sampling) return {};
  const out: { temperature?: number; topP?: number; maxTokens?: number } = {};
  if (typeof sampling.temperature === 'number') out.temperature = sampling.temperature;
  if (typeof sampling.topP === 'number') out.topP = sampling.topP;
  if (typeof sampling.maxTokens === 'number') out.maxTokens = sampling.maxTokens;
  return out;
}
