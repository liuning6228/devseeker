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
  isMemberPaused,
  isSamePlan,
  markClarified,
  pauseTeamMembers,
  pickSessionToRestore,
  resumeTeamMembers,
  MAX_DELEGATION_DEPTH,
  pickPendingMemberIndex,
  planSignature,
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

describe('pickPendingMemberIndex（v2.1 agentId 回写匹配）', () => {
  const members = [
    { id: 'member-t-1', name: '支付拆分', role: '后端工程师', state: 'pending' as const },
    { id: 'member-t-2', name: '接口联调', role: '前端工程师', state: 'pending' as const },
  ];

  it('description 含 role → 优先按 role 命中', () => {
    expect(pickPendingMemberIndex(members, '某个任务 — 前端工程师')).toBe(1);
  });

  it('role 不命中但含 name → 按 name 命中', () => {
    expect(pickPendingMemberIndex(members, '支付拆分 的调研')).toBe(0);
  });

  it('role 优先于 name（两者都命中时取 role 对应的人）', () => {
    // description 同时含 name（支付拆分）与 role（前端工程师）→ role 优先
    expect(pickPendingMemberIndex(members, '支付拆分 — 前端工程师')).toBe(1);
  });

  it('都不命中 → 认领第一个 pending（宁可认错也不能不认）', () => {
    expect(pickPendingMemberIndex(members, '完全无关的描述')).toBe(0);
  });

  it('已 active 的成员不会被再次认领', () => {
    const mixed = [
      { id: 'agent-x', name: '支付拆分', role: '后端工程师', state: 'active' as const },
      { id: 'member-t-2', name: '接口联调', role: '前端工程师', state: 'pending' as const },
    ];
    expect(pickPendingMemberIndex(mixed, '支付拆分')).toBe(1);
  });

  it('无 pending 成员 → -1', () => {
    const allActive = members.map((m) => ({ ...m, state: 'active' as const }));
    expect(pickPendingMemberIndex(allActive, '支付拆分')).toBe(-1);
  });

  it('空描述 → 只走兜底（第一个 pending）', () => {
    expect(pickPendingMemberIndex(members, '')).toBe(0);
  });

  it('空列表 → -1', () => {
    expect(pickPendingMemberIndex([], 'x')).toBe(-1);
  });
});

describe('planSignature / isSamePlan（v2.3.2 方案采集幂等）', () => {
  const m = (name: string, role: string) => ({ name, role, duty: 'd', reason: 'r' });

  it('分工相同 → 指纹相同（不因 rationale/版本变化而误判为新方案）', () => {
    const a = { members: [m('Agent-1', '后端'), m('Agent-2', '测试')] };
    const b = { members: [m('Agent-1', '后端'), m('Agent-2', '测试')] };
    expect(isSamePlan(a, b)).toBe(true);
  });

  it('角色变化 → 视为新方案', () => {
    expect(isSamePlan({ members: [m('Agent-1', '后端')] }, { members: [m('Agent-1', '前端')] }))
      .toBe(false);
  });

  it('新增成员 → 视为新方案', () => {
    expect(isSamePlan({ members: [m('A', 'x')] }, { members: [m('A', 'x'), m('B', 'y')] }))
      .toBe(false);
  });

  it('顺序不同 → 视为新方案（顺序即分工语义）', () => {
    const a = { members: [m('A', 'x'), m('B', 'y')] };
    const b = { members: [m('B', 'y'), m('A', 'x')] };
    expect(isSamePlan(a, b)).toBe(false);
  });

  it('undefined 视为“没有方案”，与任何非空方案都不同', () => {
    expect(planSignature(undefined)).toBe('');
    expect(isSamePlan(undefined, { members: [m('A', 'x')] })).toBe(false);
    expect(isSamePlan(undefined, undefined)).toBe(true);
  });
});

describe('planSignature · v2.3.5 扩充（duty / parallelism 必须进指纹）', () => {
  const m = (name: string, role: string, duty: string) => ({ name, role, duty, reason: 'r' });

  it('只改 duty → 视为新方案（否则“把职责改成写测试”永远不生效）', () => {
    const a = { parallelism: 2, members: [m('A', '后端', '写接口')] };
    const b = { parallelism: 2, members: [m('A', '后端', '写测试')] };
    expect(isSamePlan(a, b)).toBe(false);
  });

  it('只改 parallelism → 视为新方案', () => {
    const a = { parallelism: 2, members: [m('A', '后端', '写接口')] };
    const b = { parallelism: 1, members: [m('A', '后端', '写接口')] };
    expect(isSamePlan(a, b)).toBe(false);
  });

  it('duty/parallelism 全同 → 同一方案', () => {
    const a = { parallelism: 3, members: [m('A', 'x', 'd1'), m('B', 'y', 'd2')] };
    const b = { parallelism: 3, members: [m('A', 'x', 'd1'), m('B', 'y', 'd2')] };
    expect(isSamePlan(a, b)).toBe(true);
  });
});


describe('v1.6 · planSignature 纳入写作用域', () => {
  const m = (scope?: string[]) => ({
    name: 'A', role: '后端', duty: 'd', reason: 'x',
    ...(scope ? { scope } : {}),
  });

  it('scope 变化 → 视为新方案（权限变了）', () => {
    expect(isSamePlan(
      { parallelism: 1, members: [m(['src'])] },
      { parallelism: 1, members: [m(['docs'])] },
    )).toBe(false);
  });

  it('scope 相同 → 同一方案', () => {
    expect(isSamePlan(
      { parallelism: 1, members: [m(['src'])] },
      { parallelism: 1, members: [m(['src'])] },
    )).toBe(true);
  });
});

describe('v2.6 · FR-1.4 R2 成员暂停/恢复', () => {
  const team = (states: Array<'pending' | 'active' | 'paused'>) => ({
    teamId: 't1',
    name: 'T',
    phase: 'executing' as const,
    leaderId: 'leader-t1',
    sessionId: 's1',
    memberIds: states.map((_, i) => `m${i}`),
    clarifiedOnce: false,
    members: states.map((state, i) => ({ id: `m${i}`, name: `M${i}`, role: 'r', state })),
  });

  it('团队→专家：active 转 paused，pending 不动', () => {
    const r = pauseTeamMembers(team(['active', 'pending', 'active']));
    expect(r.changed).toBe(2);
    expect(r.team.members?.map((m) => m.state)).toEqual(['paused', 'pending', 'paused']);
    // 原快照不被改写（纯函数）
    expect(team(['active']).members?.[0]?.state).toBe('active');
  });

  it('已是 paused 的不重复计数', () => {
    const r = pauseTeamMembers(team(['paused']));
    expect(r.changed).toBe(0);
    expect(r.team.members?.[0]?.state).toBe('paused');
  });

  it('专家→团队：paused 恢复 active，pending 保持', () => {
    const r = resumeTeamMembers(team(['paused', 'pending', 'active']));
    expect(r.changed).toBe(1);
    expect(r.team.members?.map((m) => m.state)).toEqual(['active', 'pending', 'active']);
  });

  it('isMemberPaused 只对 paused 成员为真', () => {
    const t = team(['paused', 'active']);
    expect(isMemberPaused(t, 'm0')).toBe(true);
    expect(isMemberPaused(t, 'm1')).toBe(false);
    expect(isMemberPaused(t, 'nope')).toBe(false);
    expect(isMemberPaused(undefined, 'm0')).toBe(false);
  });
});

describe('v2.7.5 · pickSessionToRestore', () => {
  const t = (teamId: string, states: Array<'pending' | 'active' | 'paused'>) => ({
    teamId,
    name: teamId,
    phase: 'executing' as const,
    leaderId: `l-${teamId}`,
    sessionId: `s-${teamId}`,
    memberIds: states.map((_, i) => `${teamId}-m${i}`),
    clarifiedOnce: false,
    members: states.map((state, i) => ({ id: `${teamId}-m${i}`, name: `M${i}`, role: 'r', state })),
  });

  it('优先返回还有 active 成员的团队（顺序即最新在前）', () => {
    const paused = t('newer-paused', ['paused']);
    const running = t('older-running', ['active']);
    expect(pickSessionToRestore([paused, running])?.teamId).toBe('older-running');
  });

  it('全部 paused 时退回第一个（团队仍在，不该被当成不存在）', () => {
    const a = t('a', ['paused']);
    const b = t('b', ['paused']);
    expect(pickSessionToRestore([a, b])?.teamId).toBe('a');
  });

  it('没有团队 → undefined', () => {
    expect(pickSessionToRestore([])).toBeUndefined();
  });
});
