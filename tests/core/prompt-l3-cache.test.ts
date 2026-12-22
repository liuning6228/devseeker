/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * L3 是每轮动态内容：RollingPrefixCache 命中时只能复用 L0–L2 前缀，
 * 不得把旧 L3 一起带回来（否则第二轮起系统提示重复/保留过期计划）。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { PromptBuilder, type PromptBuildContext } from '../../src/core/prompts/index.js';

const base: PromptBuildContext = {
  mode: 'agent',
  skills: [],
  selectedRules: [],
  allRules: [],
  memories: [],
};

describe('PromptBuilder · L3 不进入滚动前缀缓存', () => {
  beforeEach(() => PromptBuilder.clearCache());

  it('相同 L3 连续构建两次不重复', () => {
    const ctx: PromptBuildContext = {
      ...base,
      attachments: { environment: '<environment>REVIEW_UNIQUE_ENV</environment>' },
    };
    PromptBuilder.build(ctx);
    const second = PromptBuilder.build(ctx);
    expect(second.full.split('REVIEW_UNIQUE_ENV')).toHaveLength(2);
    expect(second.full.match(/<environment>/g)).toHaveLength(1);
  });

  it('L3 变化时只保留本轮值，不带回旧 L3', () => {
    const first = PromptBuilder.build({
      ...base,
      attachments: { environment: '<environment>OLD_ENV_TOKEN</environment>' },
    });
    expect(first.full).toContain('OLD_ENV_TOKEN');
    const second = PromptBuilder.build({
      ...base,
      attachments: { environment: '<environment>NEW_ENV_TOKEN</environment>' },
    });
    expect(second.full).toContain('NEW_ENV_TOKEN');
    expect(second.full).not.toContain('OLD_ENV_TOKEN');
  });
});
