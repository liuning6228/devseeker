/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { HintsCooldown } from '../../src/core/index/hint-cooldown.js';

describe('HintsCooldown', () => {
  it('超时失败后进入冷却，窗口内跳过，成功记录后恢复', () => {
    const c = new HintsCooldown({ timeoutCooldownMs: 1000, errorCooldownMs: 500 });
    expect(c.isCoolingDown(100)).toBe(false);
    expect(c.recordFailure(true, 100)).toBe(1000);
    expect(c.isCoolingDown(1099)).toBe(true);
    expect(c.isCoolingDown(1100)).toBe(false);
    c.recordSuccess();
    expect(c.getFailureCount()).toBe(0);
    expect(c.isCoolingDown(1100)).toBe(false);
  });

  it('连续失败冷却时间倍增（上限 4 倍）', () => {
    const c = new HintsCooldown({ errorCooldownMs: 100 });
    expect(c.recordFailure(false, 0)).toBe(100);
    expect(c.recordFailure(false, 0)).toBe(200);
    expect(c.recordFailure(false, 0)).toBe(300);
    expect(c.recordFailure(false, 0)).toBe(400);
    expect(c.recordFailure(false, 0)).toBe(400);
  });
});
