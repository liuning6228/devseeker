/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  clampMaxSubAgents,
  COLLAB_CONFIG_OFF,
  DEFAULT_MAX_SUB_AGENTS,
  isValidMaxSubAgents,
  MAX_SUB_AGENTS_LOWER,
  MAX_SUB_AGENTS_UPPER,
  normalizeCollabMode,
  resolveEffectiveCollabMode,
} from '../../src/core/collab/config.js';

describe('clampMaxSubAgents（FR-12.3 输入校验）', () => {
  it('0 → 夹到下界', () => {
    expect(clampMaxSubAgents(0)).toBe(MAX_SUB_AGENTS_LOWER);
  });

  it('负数 → 夹到下界', () => {
    expect(clampMaxSubAgents(-5)).toBe(MAX_SUB_AGENTS_LOWER);
  });

  it('100 → 夹到上界', () => {
    expect(clampMaxSubAgents(100)).toBe(MAX_SUB_AGENTS_UPPER);
  });

  it("'abc' → 默认值（非数值不写入）", () => {
    expect(clampMaxSubAgents('abc')).toBe(DEFAULT_MAX_SUB_AGENTS);
  });

  it('3.5 → 默认值（非整数不写入）', () => {
    expect(clampMaxSubAgents(3.5)).toBe(DEFAULT_MAX_SUB_AGENTS);
  });

  it('12 → 原样返回', () => {
    expect(clampMaxSubAgents(12)).toBe(12);
  });

  it('null / undefined → 默认值', () => {
    expect(clampMaxSubAgents(null)).toBe(DEFAULT_MAX_SUB_AGENTS);
    expect(clampMaxSubAgents(undefined)).toBe(DEFAULT_MAX_SUB_AGENTS);
  });

  it('边界 1 / 50 原样返回', () => {
    expect(clampMaxSubAgents(MAX_SUB_AGENTS_LOWER)).toBe(1);
    expect(clampMaxSubAgents(MAX_SUB_AGENTS_UPPER)).toBe(50);
  });

  it("字符串数字 '8' → 8（VS Code 可能以字符串存储）", () => {
    expect(clampMaxSubAgents('8')).toBe(8);
  });
});

describe('normalizeCollabMode（模式回落）', () => {
  it('三个合法值原样返回', () => {
    expect(normalizeCollabMode('qa')).toBe('qa');
    expect(normalizeCollabMode('expert')).toBe('expert');
    expect(normalizeCollabMode('team')).toBe('team');
  });

  it('非法值一律回落 qa（默认安全）', () => {
    expect(normalizeCollabMode('unknown')).toBe('qa');
    expect(normalizeCollabMode(null)).toBe('qa');
    expect(normalizeCollabMode(123)).toBe('qa');
    expect(normalizeCollabMode(undefined)).toBe('qa');
  });
});

describe('isValidMaxSubAgents（是否可写入）', () => {
  it('区间内整数为 true', () => {
    expect(isValidMaxSubAgents(1)).toBe(true);
    expect(isValidMaxSubAgents(12)).toBe(true);
    expect(isValidMaxSubAgents(50)).toBe(true);
  });

  it('越界 / 非整数 / 非数值为 false', () => {
    expect(isValidMaxSubAgents(0)).toBe(false);
    expect(isValidMaxSubAgents(51)).toBe(false);
    expect(isValidMaxSubAgents(3.5)).toBe(false);
    expect(isValidMaxSubAgents('abc')).toBe(false);
  });
});

describe('COLLAB_CONFIG_OFF（关闭态快照，契约 C8）', () => {
  it('开关为 false', () => {
    expect(COLLAB_CONFIG_OFF.enabled).toBe(false);
  });

  it('模式为 qa（只读，误用代价最小）', () => {
    expect(COLLAB_CONFIG_OFF.mode).toBe('qa');
  });

  it('上限为默认值（关闭态也保留配置可读）', () => {
    expect(COLLAB_CONFIG_OFF.maxSubAgents).toBe(DEFAULT_MAX_SUB_AGENTS);
  });
});

describe('resolveEffectiveCollabMode（v2.1.6 模式优先级）', () => {
  it('内部覆盖优先（团队创建期间强制 team）', () => {
    expect(resolveEffectiveCollabMode({
      override: 'team', runtime: 'qa', enabled: true, configMode: 'qa',
    })).toBe('team');
  });

  it('其次用 UI 同步值', () => {
    expect(resolveEffectiveCollabMode({
      override: null, runtime: 'team', enabled: true, configMode: 'qa',
    })).toBe('team');
  });

  it('都没有且已启用 → 回落 expert（不是 qa，否则会把派发全拦掉）', () => {
    expect(resolveEffectiveCollabMode({
      override: null, runtime: null, enabled: true, configMode: 'qa',
    })).toBe('expert');
  });

  it('未启用 → 用配置默认值', () => {
    expect(resolveEffectiveCollabMode({
      override: null, runtime: null, enabled: false, configMode: 'qa',
    })).toBe('qa');
  });
});
