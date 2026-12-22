/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * v3.9.3 · 任务级终止错误不得触发跨 Level 降级
 */

import { describe, expect, it } from 'vitest';
import { classifyErrorCode, FAILOVER_STRATEGY } from '../../src/core/errors/failover-reason.js';
import { ErrorCodes } from '../../src/core/errors/index.js';

describe('classifyErrorCode · 任务级终止', () => {
  it('无进展收敛/预算/轮次上限映射到 task_stopped 且 no_fallback', () => {
    for (const code of [
      ErrorCodes.TASK_NO_PROGRESS,
      ErrorCodes.TASK_BUDGET_EXCEEDED,
      ErrorCodes.TASK_LOOP_INFINITE,
    ]) {
      const reason = classifyErrorCode(code);
      expect(reason).toBe('task_stopped');
      expect(FAILOVER_STRATEGY[reason]).toBe('no_fallback');
    }
  });

  it('用户中止仍然优先判为 aborted', () => {
    const reason = classifyErrorCode(ErrorCodes.TASK_LOOP_ABORTED);
    expect(reason).toBe('aborted');
    expect(FAILOVER_STRATEGY[reason]).toBe('no_fallback');
  });

  it('已有网络/格式等分类不受影响', () => {
    expect(classifyErrorCode(ErrorCodes.PROVIDER_NET_TIMEOUT)).toBe('timeout');
    expect(classifyErrorCode(ErrorCodes.PROVIDER_STREAM_BROKEN)).toBe('stream_broken');
    expect(classifyErrorCode(ErrorCodes.PROVIDER_BAD_REQUEST)).toBe('format');
  });
});
