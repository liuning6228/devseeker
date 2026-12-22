/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  classifyFeedback,
  decideAction,
  evaluateFeedback,
  isMixedSignal,
} from '../../src/core/collab/feedback.js';

describe('classifyFeedback（FR-2.2 R8 四分类）', () => {
  it('静默：空值 / 纯空白 → silent', () => {
    expect(classifyFeedback(null).kind).toBe('silent');
    expect(classifyFeedback(undefined).kind).toBe('silent');
    expect(classifyFeedback('').kind).toBe('silent');
    expect(classifyFeedback('   \n\t ').kind).toBe('silent');
  });

  it('明确批准 → approve', () => {
    for (const t of ['可以', '行', '好', '好的', '同意', '批准', '没问题', '就这样', '就按这个来', '开始吧', '确认', 'OK', 'yes']) {
      expect(classifyFeedback(t).kind, `「${t}」应为 approve`).toBe('approve');
    }
  });

  it('明确调整 → adjust，且保留指令原文', () => {
    for (const t of ['不要前端', '不需要测试角色', '去掉文档角色', '改成 2 个后端', '加一个测试', '别动前端', '先别创建']) {
      const v = classifyFeedback(t);
      expect(v.kind, `「${t}」应为 adjust`).toBe('adjust');
      if (v.kind === 'adjust') expect(v.instruction).toBe(t);
    }
  });

  it('混合信号 → adjust（AC-2.2.9，关键）', () => {
    const v = classifyFeedback('可以，但是前端先别动');
    expect(v.kind).toBe('adjust');
  });

  it('模糊 → ambiguous', () => {
    for (const t of ['嗯…前端那块再想想', '是不是有点多', '这样行吗', '感觉差不多', '先等等', '说不上来', '...']) {
      expect(classifyFeedback(t).kind, `「${t}」应为 ambiguous`).toBe('ambiguous');
    }
  });

  it('无法识别的自由文本 → ambiguous（默认保守，不默认批准）', () => {
    expect(classifyFeedback('那个嘛 我们再聊一下背景').kind).toBe('ambiguous');
    expect(classifyFeedback('???').kind).toBe('ambiguous');
  });

  it('「可以」出现在长句中但没有精确匹配 → 不是 approve', () => {
    // 只有精确短句才算批准；长句走模糊/其余
    expect(classifyFeedback('可以呀我觉得应该差不多可以吧').kind).toBe('ambiguous');
  });
});

describe('decideAction（动作映射）', () => {
  it('approve → create', () => {
    expect(decideAction({ kind: 'approve' }, false)).toBe('create');
    expect(decideAction({ kind: 'approve' }, true)).toBe('create');
  });

  it('adjust → revise', () => {
    expect(decideAction({ kind: 'adjust', instruction: 'x' }, false)).toBe('revise');
    expect(decideAction({ kind: 'adjust', instruction: 'x' }, true)).toBe('revise');
  });

  it('ambiguous 首次 → clarify；已追问过 → hold（AC-2.2.8）', () => {
    expect(decideAction({ kind: 'ambiguous', raw: 'x' }, false)).toBe('clarify');
    expect(decideAction({ kind: 'ambiguous', raw: 'x' }, true)).toBe('hold');
  });

  it('silent → hold（永不自动执行）', () => {
    expect(decideAction({ kind: 'silent' }, false)).toBe('hold');
    expect(decideAction({ kind: 'silent' }, true)).toBe('hold');
  });
});

describe('evaluateFeedback（一站式）', () => {
  it('「可以」→ create', () => {
    const r = evaluateFeedback('可以', false);
    expect(r.verdict.kind).toBe('approve');
    expect(r.action).toBe('create');
  });

  it('「不要前端」→ revise', () => {
    const r = evaluateFeedback('不要前端', false);
    expect(r.verdict.kind).toBe('adjust');
    expect(r.action).toBe('revise');
  });

  it('模糊两次 → 先 clarify 后 hold', () => {
    expect(evaluateFeedback('嗯再想想', false).action).toBe('clarify');
    expect(evaluateFeedback('嗯再想想', true).action).toBe('hold');
  });

  it('未回复 → hold', () => {
    expect(evaluateFeedback(null, false).action).toBe('hold');
  });
});

describe('isMixedSignal（埋点用）', () => {
  it('批准 + 调整同时出现 → true', () => {
    expect(isMixedSignal('可以，但是前端先别动')).toBe(true);
    expect(isMixedSignal('同意，不过去掉测试')).toBe(true);
  });

  it('只有其中之一 → false', () => {
    expect(isMixedSignal('可以')).toBe(false);
    expect(isMixedSignal('不要前端')).toBe(false);
    expect(isMixedSignal('')).toBe(false);
  });
});
