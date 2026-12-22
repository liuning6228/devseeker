/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-A2 白盒回归 · 输出预留必须与上下文窗口匹配。
 *
 * 缺陷复现（修复前必失败）：
 * `outputReserve` 直接取用户配置的 `agent.maxTokens`（合法区间 1024–131072），
 * 与实际窗口无关。8K 窗口 + 16K maxTokens 时：
 *   inputBudget = 8192 - 16384 = **-8192**
 *   usageRatio = tokens / (-8192) → 恒为负 → `usageRatio < 0.35` 恒成立
 *   → 自动压缩永不触发，历史一路膨胀到 90% 安全帽后抛 CONTEXT_OVERFLOW。
 *
 * 修复：`resolveOutputReserve()` 夹到 `[1024, window/2]`，`ContextManager.inputBudget`
 * 再兜一层 `Math.max(1, …)`，并保证上行 `max_tokens` 不超过窗口一半。
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_OUTPUT_RESERVE,
  clampMaxTokensToWindow,
  resolveOutputReserve,
} from '../../src/core/task/agent-defaults.js';
import { ContextManager } from '../../src/core/context/manager.js';

describe('M5-A2 · resolveOutputReserve 边界', () => {
  it('maxTokens 超过窗口一半时被夹到窗口一半（8K 窗口 + 16K maxTokens）', () => {
    // 修复前这里是 16384 → inputBudget 为负
    expect(resolveOutputReserve(16384, 8192)).toBe(4096);
    expect(8192 - resolveOutputReserve(16384, 8192)).toBe(4096);
  });

  it('大窗口下按“窗口一半”封顶（128K 窗口 + 131072 maxTokens）', () => {
    expect(resolveOutputReserve(131072, 128_000)).toBe(64_000);
  });

  it('maxTokens 较小时保留用户意图（不被强行放大）', () => {
    expect(resolveOutputReserve(1024, 128_000)).toBe(1024);
    expect(resolveOutputReserve(4096, 128_000)).toBe(4096);
  });

  it('极小窗口：预留下限 1024（保证单次回复仍能写出完整补丁）', () => {
    expect(resolveOutputReserve(8192, 1000)).toBe(1024);
  });

  it('非法入参（NaN / 0 / 负数）退化为默认值，不产生负预算', () => {
    expect(resolveOutputReserve(Number.NaN, Number.NaN)).toBe(DEFAULT_OUTPUT_RESERVE);
    expect(resolveOutputReserve(0, 0)).toBe(DEFAULT_OUTPUT_RESERVE);
    expect(resolveOutputReserve(-5, -5)).toBe(DEFAULT_OUTPUT_RESERVE);
  });

  it('不变量：任意合法窗口下，预留都不超过窗口一半，且窗口 ≥ 4096 时留下正预算', () => {
    for (const win of [2048, 4096, 8192, 32_000, 128_000, 1_000_000]) {
      const reserve = resolveOutputReserve(131_072, win);
      expect(reserve).toBeLessThanOrEqual(Math.floor(win / 2));
      if (win >= 4096) expect(win - reserve).toBeGreaterThan(0);
    }
  });
});

describe('M5-A2 · clampMaxTokensToWindow（上行 max_tokens）', () => {
  it('超过窗口一半时夹取，否则原样返回', () => {
    expect(clampMaxTokensToWindow(16384, 8192)).toBe(4096);
    expect(clampMaxTokensToWindow(4096, 8192)).toBe(4096);
    expect(clampMaxTokensToWindow(15_000, 128_000)).toBe(15_000);
  });

  it('永不返回 0（服务端会直接 400）', () => {
    expect(clampMaxTokensToWindow(0, 0)).toBeGreaterThanOrEqual(1);
  });
});

describe('M5-A2 · ContextManager 预算与压缩触发（回归）', () => {
  const smallWindow = 8192;
  const workspaceMaxTokens = 16384;

  it('小窗口 + 大 maxTokens：inputBudget 为正，historyBudget 为正', () => {
    const mgr = new ContextManager({
      contextWindow: smallWindow,
      outputReserve: resolveOutputReserve(workspaceMaxTokens, smallWindow),
    });
    expect(mgr.inputBudget).toBe(4096);
    expect(mgr.systemBudget).toBeGreaterThan(0);
    expect(mgr.historyBudget).toBeGreaterThan(0);
  });

  it('修复前口径（直接把 maxTokens 当预留）会得到负预算 —— 用 Math.max(1) 兜底后仍不致死', () => {
    const buggy = new ContextManager({ contextWindow: smallWindow, outputReserve: workspaceMaxTokens });
    // 修复前的实现里这里会是 -8192，usageRatio 永远为负；现在至少是 1，压缩能触发
    expect(buggy.inputBudget).toBe(1);
  });

  it('小窗口下历史超预算时压缩会真正触发（修复前 usageRatio 恒负 → 永不触发）', () => {
    const mgr = new ContextManager({
      contextWindow: smallWindow,
      outputReserve: resolveOutputReserve(workspaceMaxTokens, smallWindow),
    });
    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
      { role: 'system', content: 'sys' },
    ];
    // 6 轮 × 2 条 × 1 万字：远超 4096 预算，且轮次够多可被逐级压缩
    for (let i = 0; i < 6; i++) {
      messages.push({ role: 'user', content: `turn ${i} ` + 'x'.repeat(10_000) });
      messages.push({ role: 'assistant', content: `reply ${i} ` + 'y'.repeat(10_000) });
    }
    const result = mgr.compress(messages);
    expect(result.level).not.toBe('none');
    expect(result.compressedTokens).toBeLessThan(result.originalTokens);
  });

  it('历史很小时不触发压缩（避免每轮都压）', () => {
    const mgr = new ContextManager({
      contextWindow: smallWindow,
      outputReserve: resolveOutputReserve(workspaceMaxTokens, smallWindow),
    });
    const result = mgr.compress([
      { role: 'user' as const, content: 'hi' },
      { role: 'assistant' as const, content: 'hello' },
    ]);
    expect(result.level).toBe('none');
  });
});
