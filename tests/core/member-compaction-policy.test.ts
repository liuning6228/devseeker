/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it, afterEach } from 'vitest';
import { __resetConfiguration, __setConfiguration } from 'vscode';
import { DualMindChatPanel } from '../../src/webview/panel.js';

function readPolicy(providerId = 'deepseek:llm:L1', profile: 'main' | 'member' = 'member') {
  return (DualMindChatPanel.prototype as any).readCompactionPolicy.call({}, providerId, profile);
}

describe('readCompactionPolicy · 成员压缩策略优先级（v3.9.4）', () => {
  afterEach(() => __resetConfiguration());

  it('默认成员策略更早压缩且少保留轮次', () => {
    __resetConfiguration();
    expect(readPolicy()).toEqual({
      softThreshold: 0.3,
      hardThreshold: 0.45,
      protectedTurns: 1,
    });
  });

  it('用户显式调低全局阈值时成员继承，不被默认 0.30 抬高', () => {
    __setConfiguration({
      'agent.compactionSoftThreshold': 0.10,
      'agent.compactionHardThreshold': 0.20,
      'agent.compactionProtectedTurns': 1,
    });
    expect(readPolicy()).toEqual({
      softThreshold: 0.10,
      hardThreshold: 0.20,
      protectedTurns: 1,
    });
  });

  it('显式配置 collab.memberCompaction* 时优先生效', () => {
    __setConfiguration({
      'agent.compactionSoftThreshold': 0.35,
      'agent.compactionHardThreshold': 0.55,
      'collab.memberCompactionSoftThreshold': 0.2,
      'collab.memberCompactionHardThreshold': 0.25,
      'collab.memberCompactionProtectedTurns': 2,
    });
    expect(readPolicy()).toEqual({
      softThreshold: 0.2,
      hardThreshold: 0.25,
      protectedTurns: 2,
    });
  });

  it('成员阈值非法时回退主策略', () => {
    __setConfiguration({
      'agent.compactionSoftThreshold': 0.35,
      'agent.compactionHardThreshold': 0.55,
      'collab.memberCompactionSoftThreshold': 0.5,
      'collab.memberCompactionHardThreshold': 0.4,
    });
    const policy = readPolicy();
    expect(policy.softThreshold).toBe(0.35);
    expect(policy.hardThreshold).toBe(0.55);
  });

  it('主策略 profile 保持不变', () => {
    __resetConfiguration();
    expect(readPolicy('deepseek:llm:L1', 'main')).toEqual({
      softThreshold: 0.35,
      hardThreshold: 0.55,
      protectedTurns: 2,
    });
  });
});
