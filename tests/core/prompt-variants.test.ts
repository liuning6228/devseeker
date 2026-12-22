/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import {
  selectVariant,
  getVariantL0Suffix,
  getVariantEnvSuffix,
} from '../../src/core/prompts/variants/index.js';
import { buildL0Identity, DEFAULT_SYSTEM_PROMPT } from '../../src/core/prompts/layers/identity.js';
import { PromptBuilder } from '../../src/core/prompts/builder.js';

describe('prompt variants · WP-05', () => {
  it('按模型名选择：deepseek / qwen / claude / gpt', () => {
    expect(selectVariant('deepseek-v4-pro').id).toBe('deepseek');
    expect(selectVariant('qwen3.8-max').id).toBe('qwen');
    expect(selectVariant('claude-sonnet-4-6').id).toBe('anthropic');
    expect(selectVariant('gpt-4o').id).toBe('openai');
    expect(selectVariant('o3').id).toBe('openai');
  });

  it('模型名未命中时按 providerType 回退', () => {
    expect(selectVariant('', 'anthropic').id).toBe('anthropic');
    expect(selectVariant('custom-model', 'openai').id).toBe('openai');
    expect(selectVariant('custom-model', 'qwen-code').id).toBe('qwen');
  });

  it('模型名优先于 providerType（第三方托管的 deepseek 模型命中 deepseek）', () => {
    expect(selectVariant('deepseek-v4-pro', 'qwen').id).toBe('deepseek');
    expect(selectVariant('claude-sonnet-4-6', 'openrouter').id).toBe('anthropic');
  });

  it('未知模型/Provider 回落 generic，且无后缀', () => {
    expect(selectVariant('unknown-model').id).toBe('generic');
    expect(getVariantL0Suffix('unknown-model')).toBe('');
    expect(getVariantEnvSuffix('unknown-model')).toBe('');
  });

  it('buildL0Identity 支持 providerType 回退并保持无参数输出不变', () => {
    expect(buildL0Identity()).toContain(DEFAULT_SYSTEM_PROMPT);
    const anthropic = buildL0Identity('', undefined, 'anthropic');
    expect(anthropic).toContain('Model-specific Notes (Claude)');
    expect(anthropic).toContain(DEFAULT_SYSTEM_PROMPT);

    const ds = buildL0Identity('deepseek-chat');
    expect(ds).toContain('Model-specific Notes (DeepSeek)');
  });

  it('PromptBuilder 透传 providerType 到 L0', () => {
    const p = PromptBuilder.build({
      mode: 'agent',
      skills: [],
      selectedRules: [],
      allRules: [],
      memories: [],
      modelId: 'claude-sonnet-4-6',
      providerType: 'anthropic',
    });
    expect(p.L0).toContain('Model-specific Notes (Claude)');
  });
});
