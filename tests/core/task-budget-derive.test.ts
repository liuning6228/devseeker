/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  deriveMaxMessageBytes,
  deriveMaxRequestBytes,
  effectiveContextWindow,
} from '../../src/providers/request-budget.js';
import { resolveOutputReserve } from '../../src/core/task/agent-defaults.js';

const KB = 1024;

describe('请求体预算派生', () => {
  it('按模型窗口派生，并夹在 64KB–1MB', () => {
    expect(deriveMaxRequestBytes(1_048_576)).toBe(1024 * KB);
    expect(deriveMaxRequestBytes(1_000_000)).toBe(1_000_000);
    expect(deriveMaxRequestBytes(128_000)).toBe(128_000);
    expect(deriveMaxRequestBytes(32_000)).toBe(64 * KB);
    expect(deriveMaxRequestBytes(0)).toBe(128_000);
    expect(deriveMaxRequestBytes(undefined)).toBe(128_000);
  });

  it('单条消息上限随请求体预算缩放', () => {
    expect(deriveMaxMessageBytes(1024 * KB)).toBe(128 * KB);
    expect(deriveMaxMessageBytes(128 * KB)).toBe(64 * KB);
    expect(deriveMaxMessageBytes(64 * KB)).toBe(64 * KB);
  });
});

describe('有效上下文窗口', () => {
  it('取 min(模型窗口, 请求体预算/4)，保证 token 压缩先于字节折叠', () => {
    expect(effectiveContextWindow(1_000_000, 1024 * KB)).toBe(256 * KB);
    expect(effectiveContextWindow(128_000, 128 * KB)).toBe(32 * KB);
  });

  it('未配置请求体预算时使用模型窗口', () => {
    expect(effectiveContextWindow(1_000_000, 0)).toBe(1_000_000);
    expect(effectiveContextWindow(1_000_000, undefined)).toBe(1_000_000);
    expect(effectiveContextWindow(undefined, undefined)).toBe(128_000);
  });

  it('有效窗口不会低于 4096 token', () => {
    expect(effectiveContextWindow(32_000, 4 * KB)).toBe(4096);
  });

  it('输出预留按有效窗口夹取，小窗口下 inputBudget 不会被压到 1', () => {
    const eff = effectiveContextWindow(32_000, 64 * KB);
    const reserve = resolveOutputReserve(16_384, eff);
    expect(eff - reserve).toBeGreaterThan(eff * 0.25);
  });
});
