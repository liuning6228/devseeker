/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Variants（M3.14.6 · V2 轻量级模型适配；WP-05 扩展）
 *
 * 差异仅限于向 L0 追加模型专属说明段 / 向 L3 environment 追加说明，
 * 不改变 L0/L1/L2/L3 四层架构与基础 14 模块。
 *
 * 选择策略：
 * 1. 先从模型名匹配（最长前缀优先，例如 deepseek-v4-pro → deepseek、claude-* → anthropic）；
 * 2. 模型名未命中时按 providerType 匹配（anthropic / openai / deepseek / qwen / qwen-code）；
 * 3. 都不命中 → generic（零追加，保持既有缓存前缀）。
 */

export type VariantId = 'generic' | 'deepseek' | 'qwen' | 'anthropic' | 'openai';

export interface VariantProfile {
  id: VariantId;
  /** 主匹配前缀（兼容旧字段；完整列表见 modelPrefixes） */
  modelPrefix: string;
  /** 模型名前缀列表（小写匹配） */
  modelPrefixes?: readonly string[];
  /** Provider 类型（provider.id 的 provider 段，如 'anthropic'） */
  providerTypes?: readonly string[];
  /** 该 variant 的友好名称 */
  label: string;
  /** L0 追加的专属段落（在 memory-policy 之后、web-research 之前插入） */
  l0Suffix?: string;
  /** L3 environment 块追加的模型专属说明 */
  envSuffix?: string;
}

const VARIANTS: VariantProfile[] = [
  {
    id: 'generic',
    modelPrefix: '',
    label: '通用',
  },
  {
    id: 'deepseek',
    modelPrefix: 'deepseek',
    modelPrefixes: ['deepseek'],
    providerTypes: ['deepseek'],
    label: 'DeepSeek V4 优化',
    l0Suffix: [
      '# Model-specific Notes (DeepSeek)',
      '',
      '- You have a 1M token context window — use it effectively.',
      '- Your reasoning output (`reasoning_content`) is your internal chain-of-thought.',
      '- You may call up to 8 tools in one response when they are independent.',
      '- For long files, prefer reading by line range rather than the entire file.',
      '- This model optimizes for Chinese-mixed queries — default to Chinese when unsure.',
    ].join('\n'),
    envSuffix: [
      'Context window: 1M tokens',
      'Model type: DeepSeek V4 (with reasoning capability)',
    ].join('\n'),
  },
  {
    id: 'qwen',
    modelPrefix: 'qwen',
    modelPrefixes: ['qwen', 'qwq'],
    providerTypes: ['qwen', 'qwen-code'],
    label: 'Qwen 适配',
    l0Suffix: [
      '# Model-specific Notes (Qwen)',
      '',
      '- This model supports vision (image understanding).',
      '- When calling tools, ensure function call parameters follow OpenAI-compatible format.',
      '- Default to Chinese for all responses.',
    ].join('\n'),
    envSuffix: [
      'Model type: Qwen (with vision capability)',
    ].join('\n'),
  },
  {
    id: 'anthropic',
    modelPrefix: 'claude',
    modelPrefixes: ['claude'],
    providerTypes: ['anthropic'],
    label: 'Claude 适配',
    l0Suffix: [
      '# Model-specific Notes (Claude)',
      '',
      '- Use native reasoning when available; do not print literal pseudo-XML `<thinking>` tags in user-visible output.',
      '- Follow the declared tool JSON schemas exactly and keep independent read/search calls parallel.',
      '- Cite evidence as `path#Lx-Ly` before editing; keep diffs minimal and verifiable.',
    ].join('\n'),
    envSuffix: [
      'Model type: Claude (Anthropic)',
    ].join('\n'),
  },
  {
    id: 'openai',
    modelPrefix: 'gpt',
    modelPrefixes: ['gpt', 'o1', 'o3', 'o4'],
    providerTypes: ['openai'],
    label: 'OpenAI 适配',
    l0Suffix: [
      '# Model-specific Notes (OpenAI)',
      '',
      '- Keep tool calls minimal and schema-compliant; batch independent read/search calls in one turn.',
      '- For reasoning models (o-series), use internal reasoning for planning and keep user-visible output concise.',
      '- Verify with tests/typecheck before claiming completion.',
    ].join('\n'),
    envSuffix: [
      'Model type: OpenAI',
    ].join('\n'),
  },
];

function prefixesOf(v: VariantProfile): readonly string[] {
  const list = v.modelPrefixes ?? (v.modelPrefix ? [v.modelPrefix] : []);
  return list.map((p) => p.toLowerCase()).filter(Boolean);
}

/**
 * 根据模型 id + provider 类型选择 variant。
 * - modelId 未命中前缀时回退到 providerType；
 * - 都不命中返回 generic。
 */
export function selectVariant(modelId: string, providerType?: string): VariantProfile {
  const id = (modelId ?? '').trim().toLowerCase();
  const pt = (providerType ?? '').trim().toLowerCase();

  const candidates = VARIANTS
    .filter((v) => v.id !== 'generic')
    .flatMap((v) => prefixesOf(v).map((p) => ({ v, p })))
    .filter(({ p }) => id.startsWith(p))
    .sort((a, b) => b.p.length - a.p.length);
  if (candidates[0]) return candidates[0].v;

  if (pt) {
    const byProvider = VARIANTS.find((v) => v.providerTypes?.includes(pt));
    if (byProvider) return byProvider;
  }
  return VARIANTS[0]!;
}

/**
 * 获取 variant 专属的 L0 后缀段（在 memory-policy 之后、web-research 之前插入）。
 * generic variant 返回空串。
 */
export function getVariantL0Suffix(modelId: string, providerType?: string): string {
  return selectVariant(modelId, providerType).l0Suffix ?? '';
}

/**
 * 获取 variant 专属的环境信息后缀。
 * 追加到 <environment> 块末尾。
 */
export function getVariantEnvSuffix(modelId: string, providerType?: string): string {
  return selectVariant(modelId, providerType).envSuffix ?? '';
}
