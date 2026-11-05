/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  approvePlan,
  assertTransition,
  beginPlanning,
  buildClarifyCandidates,
  canTransition,
  guardCreateSubAgent,
  isExecutablePlan,
  markClarified,
  MAX_DELEGATION_DEPTH,
  revisePlan,
  type OrgPlan,
  type TeamSnapshot,
} from '../../src/core/collab/team.js';

const PLAN: OrgPlan = {
  version: 1,
  teamId: 'alpha',
  goal: '重构支付模块',
  rationale: '按后端/前端/质量三条线并行',
  parallelism: 3,
  createdAt: 1000,
  members: [
    { name: 'Agent-1', role: '后端实现', duty: '支付通道适配', reason: '后端逻辑最复杂' },
    { name: 'Agent-2', role: '前端实现', duty: '收银台改造', reason: '需与后端联调' },
    { name: 'Agent-3', role: '质量验证', duty: '回归用例', reason: '跨两条线验证' },
  ],
};

function team(over: Partial<TeamSnapshot> = {}): TeamSnapshot {
  return {
    teamId: 'alpha',
    name: 'Alpha',
    phase: 'requirement',
    leaderId: 'leader',
    sessionId: 's1',
    memberIds: [],
    clarifiedOnce: false,
    ...over,
  };
}

describe('阶段状态机（FR-2 四阶段）', () => {
  it('合法迁移', () => {
    expect(canTransition('requirement', 'planning')).toBe(true);
    expect(canTransition('planning', 'executing')).toBe(true);
    expect(canTransition('planning', 'planning')).toBe(true); // 调整后重出方案
  });

  it('非法迁移：跳过方案 / 从执行回退', () => {
    expect(canTransition('requirement', 'executing')).toBe(false);
    expect(canTransition('executing', 'planning')).toBe(false);
    expect(canTransition('executing', 'requirement')).toBe(false);
  });

  it('assertTransition 非法时抛错', () => {
    expect(() => assertTransition('requirement', 'executing')).toThrow(/非法团队阶段迁移/);
    expect(() => assertTransition('planning', 'executing')).not.toThrow();
  });

  it('beginPlanning：requirement → planning，清追问计数', () => {
    const t = beginPlanning(team({ clarifiedOnce: true }));
    expect(t.phase).toBe('planning');
    expect(t.clarifiedOnce).toBe(false);
  });

  it('beginPlanning 在错误阶段抛错', () => {
    expect(() => beginPlanning(team({ phase: 'executing' }))).toThrow();
  });

  it('approvePlan：planning → executing', () => {
    const t = approvePlan(team({ phase: 'planning', plan: PLAN }));
    expect(t.phase).toBe('executing');
  });

  it('approvePlan 在 requirement 阶段抛错（不能跳过方案）', () => {
    expect(() => approvePlan(team({ phase: 'requirement' }))).toThrow();
  });

  it('revisePlan：版本 +1，追问计数清零', () => {
    const t = revisePlan(
      team({ phase: 'planning', plan: PLAN, clarifiedOnce: true }),
      { goal: '重构支付模块', rationale: '去掉前端', parallelism: 2, members: PLAN.members.slice(0, 2) },
    );
    expect(t.plan?.version).toBe(2);
    expect(t.clarifiedOnce).toBe(false);
    expect(t.phase).toBe('planning');
  });

  it('markClarified 只改计数', () => {
    const t = markClarified(team({ phase: 'planning' }));
    expect(t.clarifiedOnce).toBe(true);
    expect(t.phase).toBe('planning');
  });
});

describe('guardCreateSubAgent（FR-2.3 数量与深度）', () => {
  const base = {
    currentCount: 0,
    maxSubAgents: 12,
    depth: 0,
    maxDepth: MAX_DELEGATION_DEPTH,
    requesterRole: 'main' as const,
  };

  it('正常通过', () => {
    expect(guardCreateSubAgent(base).allowed).toBe(true);
  });

  it('子智能体不可再派生（防树爆炸）', () => {
    const r = guardCreateSubAgent({ ...base, requesterRole: 'worker' });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toContain('只有主智能体');
  });

  it('达到数量上限 → 拒，并提示去哪里改', () => {
    const r = guardCreateSubAgent({ ...base, currentCount: 12, maxSubAgents: 12 });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toContain('设置→协作');
  });

  it('接近上限仍可通过', () => {
    expect(guardCreateSubAgent({ ...base, currentCount: 11, maxSubAgents: 12 }).allowed).toBe(true);
  });

  it('超过深度上限 → 拒', () => {
    const r = guardCreateSubAgent({ ...base, depth: MAX_DELEGATION_DEPTH });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.reason).toContain('深度');
  });

  it('数量闸先于深度闸（先报更直观的错）', () => {
    const r = guardCreateSubAgent({ ...base, currentCount: 12, depth: 5 });
    if (!r.allowed) expect(r.reason).toContain('数量已达上限');
  });
});

describe('buildClarifyCandidates（FR-2.2 R8 追问）', () => {
  it('3 成员 → 2 个具体项 + 1 个安全出口', () => {
    const c = buildClarifyCandidates(PLAN);
    expect(c).toHaveLength(3);
    expect(c[0]).toContain('后端实现');
    expect(c[1]).toContain('前端实现');
    expect(c[2]).toBe('③ 都保留，先不动');
  });

  it('最后一项永远是「都保留，先不动」', () => {
    const c = buildClarifyCandidates(PLAN, 3);
    expect(c[c.length - 1]).toContain('都保留');
  });

  it('单成员方案 → 2 项', () => {
    const c = buildClarifyCandidates({ ...PLAN, members: PLAN.members.slice(0, 1) });
    expect(c).toHaveLength(2);
    expect(c[0]).toContain('后端实现');
    expect(c[1]).toContain('都保留');
  });

  it('去掉某一项后的并行度计算正确', () => {
    const c = buildClarifyCandidates(PLAN);
    expect(c[0]).toContain('并行度降到 2');
  });

  it('空成员方案 → 只有安全出口', () => {
    const c = buildClarifyCandidates({ ...PLAN, members: [] });
    expect(c).toHaveLength(1);
    expect(c[0]).toContain('都保留');
  });
});

describe('isExecutablePlan', () => {
  it('有目标且版本 >= 1 → true', () => {
    expect(isExecutablePlan(PLAN)).toBe(true);
  });

  it('空目标 → false', () => {
    expect(isExecutablePlan({ ...PLAN, goal: '   ' })).toBe(false);
  });
});
