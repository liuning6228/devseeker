/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { ContextManager } from '../../src/core/context/manager.js';
import { TokenUsageCalibrator } from '../../src/core/context/token-calibrator.js';

describe('TokenUsageCalibrator', () => {
  it('按 provider usage 学习并限制离群值', () => {
    const c = new TokenUsageCalibrator();
    expect(c.ratio()).toBe(1);
    c.record(100, 200);
    expect(c.samplesCount()).toBe(1);
    expect(c.ratio()).toBe(2);
    c.record(100, 100);
    expect(c.ratio()).toBeCloseTo(1.8, 5);
    c.record(10, 10_000);
    expect(c.ratio()).toBeLessThanOrEqual(4);
    c.reset();
    expect(c.ratio()).toBe(1);
  });

  it('从持久化快照恢复并通知变更', () => {
    const changes: Array<{ ratio: number; samples: number }> = [];
    const c = new TokenUsageCalibrator({
      ratio: 1.7,
      samples: 5,
      onChange: (snapshot) => changes.push(snapshot),
    });
    expect(c.snapshot()).toEqual({ ratio: 1.7, samples: 5 });
    c.record(100, 170);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.samples).toBe(6);
    c.reset();
    expect(changes[1]).toEqual({ ratio: 1, samples: 0 });
  });

  it('ContextManager 使用校准系数放大估算', () => {
    const messages = [{ role: 'user' as const, content: 'x'.repeat(200) }];
    const base = new ContextManager({
      contextWindow: 10_000,
      outputReserve: 100,
      charsPerToken: 4,
    });
    const scaled = new ContextManager({
      contextWindow: 10_000,
      outputReserve: 100,
      charsPerToken: 4,
      tokenScale: () => 2,
    });
    expect(scaled.compress(messages).originalTokens)
      .toBe(base.compress(messages).originalTokens * 2);
  });
});
