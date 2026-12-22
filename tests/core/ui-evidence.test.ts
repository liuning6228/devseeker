/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * N1a · UI 证据状态机单测
 *
 * 这三组不变量是「前端改动恒缺证据」不再误报的全部依据：
 * 1. 只截图不读 console → 不算验证通过（否则模型截一张白屏图就能过门）；
 * 2. console 采集不可用 → 不给 `consoleErrors`，因此不会被误判为「干净」；
 * 3. 浏览器 capability-missing → 豁免硬拦，而不是逼模型伪造证据。
 */

import { describe, it, expect } from 'vitest';
import {
  createUiEvidenceState,
  isBrowserToolName,
  observeUiEvidence,
  shouldEscalateBrowserVerify,
  uiEvidenceSatisfied,
} from '../../src/core/verification/ui-evidence.js';

describe('ui-evidence · 工具名判定', () => {
  it('聚合 browser 与 7 个 browser_* 都算浏览器族', () => {
    expect(isBrowserToolName('browser')).toBe(true);
    expect(isBrowserToolName('browser_screenshot')).toBe(true);
    expect(isBrowserToolName('bash')).toBe(false);
    expect(isBrowserToolName('browserx')).toBe(false);
  });
});

describe('ui-evidence · 状态推进', () => {
  it('截图成功 + console 0 条 → 证据成立', () => {
    let s = createUiEvidenceState();
    s = observeUiEvidence(s, { toolName: 'browser_screenshot', ok: true });
    expect(uiEvidenceSatisfied(s)).toBe(false); // 只截图还不够
    s = observeUiEvidence(s, { toolName: 'browser_console', ok: true, display: { consoleErrors: 0 } });
    expect(uiEvidenceSatisfied(s)).toBe(true);
  });

  it('console 有报错 → 不成立', () => {
    let s = createUiEvidenceState();
    s = observeUiEvidence(s, { toolName: 'browser', op: 'screenshot', ok: true });
    s = observeUiEvidence(s, { toolName: 'browser', ok: true, display: { consoleErrors: 2 } });
    expect(uiEvidenceSatisfied(s)).toBe(false);
  });

  it('console 采集不可用（无 display.consoleErrors）→ 不得当“干净”', () => {
    let s = createUiEvidenceState();
    s = observeUiEvidence(s, { toolName: 'browser_screenshot', ok: true });
    s = observeUiEvidence(s, { toolName: 'browser_console', ok: true }); // 无该字段
    expect(s.consoleChecked).toBe(false);
    expect(uiEvidenceSatisfied(s)).toBe(false);
  });

  it('P1-3 · console 先报错后读空不得被洗成“干净”（脏状态粘滞）', () => {
    let s = createUiEvidenceState();
    s = observeUiEvidence(s, { toolName: 'browser_screenshot', ok: true });
    // 第一次读到 3 条
    s = observeUiEvidence(s, { toolName: 'browser_console', ok: true, display: { consoleErrors: 3 } });
    // drain 语义下第二次必然 0：不能据此放行
    s = observeUiEvidence(s, { toolName: 'browser_console', ok: true, display: { consoleErrors: 0 } });
    expect(s.consoleDirty).toBe(true);
    expect(uiEvidenceSatisfied(s)).toBe(false);
  });

  it('P1-3 · 导航到新文档后 console 证据重新采集', () => {
    let s = createUiEvidenceState();
    s = observeUiEvidence(s, { toolName: 'browser_screenshot', ok: true });
    s = observeUiEvidence(s, { toolName: 'browser_console', ok: true, display: { consoleErrors: 2 } });
    s = observeUiEvidence(s, { toolName: 'browser', op: 'navigate', ok: true });
    expect(s.consoleDirty).toBe(false);
    expect(s.consoleChecked).toBe(false);
    s = observeUiEvidence(s, { toolName: 'browser_console', ok: true, display: { consoleErrors: 0 } });
    expect(uiEvidenceSatisfied(s)).toBe(true);
  });

  it('P2-1 · 只有 BROWSER_EVAL_THREW 或 evalResult=false 才算断言失败', () => {
    let s = createUiEvidenceState();
    // 审批拒绝 = 没执行，不是断言没过
    s = observeUiEvidence(s, { toolName: 'browser_evaluate', ok: false, errorCode: 'TOOL_EXEC_UNSAFE_BLOCKED' });
    expect(s.evalFailed).toBe(false);
    s = observeUiEvidence(s, { toolName: 'browser_evaluate', ok: false, errorCode: 'BROWSER_EVAL_THREW' });
    expect(s.evalFailed).toBe(true);
    // 探测表达式（非布尔）不得洗掉真实的失败
    s = observeUiEvidence(s, { toolName: 'browser_evaluate', ok: true });
    expect(s.evalFailed).toBe(true);
    // 断言返回 true 才解除
    s = observeUiEvidence(s, { toolName: 'browser_evaluate', ok: true, display: { evalResult: true } });
    expect(s.evalFailed).toBe(false);
    // 断言返回 false 又置位
    s = observeUiEvidence(s, { toolName: 'browser_evaluate', ok: true, display: { evalResult: false } });
    expect(s.evalFailed).toBe(true);
  });

  it('evaluate 失败 → 即使截图与 console 都干净也不成立', () => {
    let s = createUiEvidenceState();
    s = observeUiEvidence(s, { toolName: 'browser_screenshot', ok: true });
    s = observeUiEvidence(s, { toolName: 'browser_console', ok: true, display: { consoleErrors: 0 } });
    s = observeUiEvidence(s, { toolName: 'browser_evaluate', ok: false, errorCode: 'BROWSER_EVAL_THREW' });
    expect(s.evalFailed).toBe(true);
    expect(uiEvidenceSatisfied(s)).toBe(false);
  });

  it('聚合工具按 args.operation 归并（screenshot / evaluate）', () => {
    let s = createUiEvidenceState();
    s = observeUiEvidence(s, { toolName: 'browser', op: 'screenshot', ok: true });
    s = observeUiEvidence(s, { toolName: 'browser', op: 'evaluate', ok: false, errorCode: 'BROWSER_EVAL_THREW' });
    expect(s.screenshotOk).toBe(true);
    expect(s.evalFailed).toBe(true);
    expect(uiEvidenceSatisfied(s)).toBe(false);
  });

  it('非浏览器工具不改变状态（同一引用）', () => {
    const s = createUiEvidenceState();
    expect(observeUiEvidence(s, { toolName: 'bash', ok: false })).toBe(s);
  });

  it('结构化 verdict=pass 直接成立（无需截图）', () => {
    const s = { ...createUiEvidenceState(), structuredPass: true };
    expect(uiEvidenceSatisfied(s)).toBe(true);
  });
});

describe('ui-evidence · capability-missing 豁免', () => {
  it('浏览器不可用 → 不再升级硬拦', () => {
    const s = observeUiEvidence(createUiEvidenceState(), {
      toolName: 'browser_navigate',
      ok: false,
      errorCode: 'BROWSER_CAPABILITY_MISSING',
    });
    expect(s.unavailable).toBe(true);
    expect(shouldEscalateBrowserVerify(s)).toBe(false);
    expect(uiEvidenceSatisfied(s)).toBe(false); // 豁免 ≠ 假装已验证
  });

  it('未调用过浏览器工具 → 仍按缺证据处理', () => {
    expect(shouldEscalateBrowserVerify(createUiEvidenceState())).toBe(true);
  });
});
