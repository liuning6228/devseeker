/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  classifyImpact,
  describeImpact,
  requiresHumanAttention,
  requiresReplan,
  serializeImpact,
} from '../../src/core/collab/chat-impact.js';

describe('classifyImpact（FR-5.2 五态）', () => {
  it('空消息 → no-op', () => {
    expect(classifyImpact(null).kind).toBe('no-op');
    expect(classifyImpact('   ').kind).toBe('no-op');
  });

  it('寒暄/确认 → no-op', () => {
    for (const t of ['收到', '好的', 'ok', '谢谢', '明白', '嗯嗯']) {
      expect(classifyImpact(t).kind, t).toBe('no-op');
    }
  });

  it('明确改计划 → replan', () => {
    for (const t of [
      '改成方案 B',
      '调整一下计划',
      '需求变更：支付要先做',
      '重新规划一下',
      '加一个子任务做埋点',
    ]) {
      expect(classifyImpact(t).kind, t).toBe('replan');
    }
  });

  it('卡住/需要外部输入 → blocked', () => {
    for (const t of [
      '等你确认后再继续',
      '缺少权限，无法访问',
      '需要人工介入',
      '这里卡住了',
    ]) {
      expect(classifyImpact(t).kind, t).toBe('blocked');
    }
  });

  it('转交 → handoff', () => {
    expect(classifyImpact('这件事交给 Agent-2 做').kind).toBe('handoff');
    expect(classifyImpact('转给前端那边').kind).toBe('handoff');
  });

  it('建议类 → note', () => {
    for (const t of ['建议保留旧签名', '注意兼容性', '不要动 v1 接口']) {
      expect(classifyImpact(t).kind, t).toBe('note');
    }
  });

  it('无法识别 → 兜底 note（不丢信息，不动计划）', () => {
    expect(classifyImpact('那个接口的参数我再看看').kind).toBe('note');
  });

  it('blocked 优先于 replan（卡住比改计划更紧急）', () => {
    const t = '需求变更了，但现在缺少权限无法继续';
    expect(classifyImpact(t).kind).toBe('blocked');
  });

  it('replan 优先于 note（明确改计划时不能被建议词稀释）', () => {
    const t = '建议改成方案 B';
    expect(classifyImpact(t).kind).toBe('replan');
  });

  it('replan 带 suggestion', () => {
    const i = classifyImpact('改成方案 B 吧');
    expect(i.kind).toBe('replan');
    expect(i.suggestion).toBeTruthy();
  });

  it('长文本被截断', () => {
    const i = classifyImpact(`建议${'x'.repeat(100)}`);
    expect(i.summary.length).toBeLessThanOrEqual(61);
  });
});

describe('辅助函数', () => {
  it('requiresReplan 只对 replan 为 true', () => {
    expect(requiresReplan(classifyImpact('调整计划'))).toBe(true);
    expect(requiresReplan(classifyImpact('建议保留'))).toBe(false);
    expect(requiresReplan(classifyImpact('收到'))).toBe(false);
  });

  it('requiresHumanAttention 只对 blocked 为 true', () => {
    expect(requiresHumanAttention(classifyImpact('卡住了'))).toBe(true);
    expect(requiresHumanAttention(classifyImpact('调整计划'))).toBe(false);
  });

  it('serializeImpact 可 JSON 往返', () => {
    const i = classifyImpact('改成方案 B');
    const back = JSON.parse(serializeImpact(i));
    expect(back.kind).toBe('replan');
    expect(back.summary).toBe(i.summary);
  });

  it('describeImpact 对五态都有文案', () => {
    for (const t of ['调整计划', '卡住了', '交给别人', '建议保留', '收到']) {
      expect(describeImpact(classifyImpact(t))).toBeTruthy();
    }
  });
});
