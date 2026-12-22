/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  buildDecisionPayload,
  describeRouting,
  routeDecision,
} from '../../src/core/collab/decision.js';

describe('routeDecision（FR-2.5 裁决路由 · v2.0 全部交给主智能体）', () => {
  it('实现细节 → 主智能体自决（AC-2.5.1）', () => {
    for (const t of [
      '接口签名用 /pay/v2 还是 /api/pay 好？',
      '这个变量叫 userId 还是 uid？',
      '要不要抽个工具函数？',
      '错误处理用 try/catch 还是 Result？',
    ]) {
      const r = routeDecision(t);
      expect(r.kind, t).toBe('self_decidable');
      expect(r.escalateToHuman, t).toBe(false);
    }
  });

  it('破坏性操作 → 也交给主智能体决定（v2.0 调整）', () => {
    for (const t of [
      '需要删除旧的 payments 表',
      '要不要 drop table legacy_orders？',
      '这里需要 force push 覆盖远端',
      '建议 rm -rf 掉构建目录',
      '清空测试数据表',
      'git reset --hard 回退三个提交',
    ]) {
      const r = routeDecision(t);
      expect(r.kind, t).toBe('destructive');
      expect(r.escalateToHuman, t).toBe(false); // v2.0：不再直接升级到人
    }
  });

  it('范围变更 → 也交给主智能体决定（v2.0 调整）', () => {
    for (const t of [
      '顺便加一个导出功能',
      '需求改了，要先做退款',
      '范围变更：还要支持多币种',
      '这个原来没说要啊',
      '再多做一个管理页面',
    ]) {
      const r = routeDecision(t);
      expect(r.kind, t).toBe('scope_change');
      expect(r.escalateToHuman, t).toBe(false); // v2.0：不再直接升级到人
    }
  });

  it('需要外部信息 → 也交给主智能体决定（v2.0 调整）', () => {
    for (const t of [
      '需要生产环境的 API key',
      '缺少线上环境的配置',
      '优先级需要产品来决定',
      '无法判断用户期望的交互',
      '这里涉及合规审查',
    ]) {
      const r = routeDecision(t);
      expect(r.kind, t).toBe('external_info');
      expect(r.escalateToHuman, t).toBe(false); // v2.0：不再直接升级到人
    }
  });

  it('优先级：destructive > scope_change > external_info', () => {
    // 同时含破坏性与范围变更 → 按破坏性（不可逆的更紧急）
    const t1 = '需求改了，要删除旧表';
    expect(routeDecision(t1).kind).toBe('destructive');

    // 同时含范围变更与外部信息 → 按范围变更
    const t2 = '加一个功能，但需要产品确认优先级';
    expect(routeDecision(t2).kind).toBe('scope_change');
  });

  it('空输入 → 自决（不打扰人）', () => {
    expect(routeDecision('').kind).toBe('self_decidable');
    expect(routeDecision(null).escalateToHuman).toBe(false);
  });

  it('普通阻塞（非三类）→ 自决', () => {
    // 「卡住了」「等你确认」属于 blocked，但不属三类必须升级的
    expect(routeDecision('这里卡住了，不知道选哪个库').kind).toBe('self_decidable');
  });

  it('升级时带 reason', () => {
    expect(routeDecision('删除旧表').reason).toBeTruthy();
    expect(routeDecision('加个功能').reason).toBeTruthy();
    expect(routeDecision('接口签名').reason).toBeUndefined();
  });
});

describe('buildDecisionPayload（AC-2.5.2 四要素）', () => {
  it('含裁决人/问题/结论/依据', () => {
    const p = buildDecisionPayload({
      decidedBy: 'leader',
      question: '用 v1 还是 v2 签名',
      conclusion: '保留 v1，新增 v2 兼容层',
      basis: '避免破坏现有商户集成',
    });
    expect(p.decidedBy).toBe('leader');
    expect(p.question).toContain('v1');
    expect(p.conclusion).toContain('兼容层');
    expect(p.basis).toContain('商户');
  });

  it('可选字段缺省时不出现', () => {
    const p = buildDecisionPayload({ decidedBy: 'leader', question: 'q', conclusion: 'c' });
    expect(p.basis).toBeUndefined();
    expect(p.triggerMessageIds).toBeUndefined();
  });

  it('超长文本被截断', () => {
    const p = buildDecisionPayload({
      decidedBy: 'leader',
      question: 'x'.repeat(300),
      conclusion: 'y',
    });
    expect(String(p.question).length).toBeLessThanOrEqual(121);
  });

  it('带因果链时保留 triggerMessageIds', () => {
    const p = buildDecisionPayload({
      decidedBy: 'leader', question: 'q', conclusion: 'c',
      triggerMessageIds: ['m1', 'm2'],
    });
    expect(p.triggerMessageIds).toEqual(['m1', 'm2']);
  });
});

describe('describeRouting', () => {
  it('四类都有文案', () => {
    for (const t of ['删除表', '加个功能', '需要 API key', '接口签名']) {
      expect(describeRouting(routeDecision(t))).toBeTruthy();
    }
  });
});
