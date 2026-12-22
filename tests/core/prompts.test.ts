/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  buildGroupDispatchPrompt,
  buildPlanPrompt,
  parseMemberCapabilities,
  parseMemberScope,
  parseOrgPlan,
  renderPlanMessage,
  renderTeamPhaseSection,
} from '../../src/core/collab/prompts.js';

const CTX = { teamId: 'alpha', maxSubAgents: 12, now: 1000 };

const GOOD = JSON.stringify({
  goal: '重构支付模块',
  rationale: '三条线并行',
  parallelism: 2,
  members: [
    { name: 'Agent-1', role: '后端实现', duty: '通道适配', reason: '后端最复杂' },
    { name: 'Agent-2', role: '质量验证', duty: '回归用例', reason: '跨线验证' },
  ],
});

describe('parseOrgPlan（容错解析）', () => {
  it('纯 JSON 直接解析', () => {
    const p = parseOrgPlan(GOOD, CTX);
    expect(p).not.toBeNull();
    expect(p!.members).toHaveLength(2);
    expect(p!.teamId).toBe('alpha');
    expect(p!.version).toBe(1);
  });

  it('剥掉 markdown 围栏', () => {
    const p = parseOrgPlan('```json\n' + GOOD + '\n```', CTX);
    expect(p).not.toBeNull();
    expect(p!.members).toHaveLength(2);
  });

  it('前后有解释文字时截取首个 JSON 对象', () => {
    const p = parseOrgPlan(`好的，方案如下：\n${GOOD}\n以上，请确认。`, CTX);
    expect(p).not.toBeNull();
    expect(p!.rationale).toBe('三条线并行');
  });

  it('非法 JSON → null（不猜）', () => {
    expect(parseOrgPlan('{ 这不是 json }', CTX)).toBeNull();
    expect(parseOrgPlan('完全没有 JSON', CTX)).toBeNull();
    expect(parseOrgPlan('', CTX)).toBeNull();
  });

  it('缺 members → null', () => {
    expect(parseOrgPlan(JSON.stringify({ rationale: 'x' }), CTX)).toBeNull();
  });

  it('缺 rationale → null', () => {
    expect(parseOrgPlan(JSON.stringify({ members: [{ role: 'x' }] }), CTX)).toBeNull();
  });

  it('members 为空数组 → null', () => {
    expect(parseOrgPlan(JSON.stringify({ rationale: 'x', members: [] }), CTX)).toBeNull();
  });

  it('超过 maxSubAgents 被截断', () => {
    const many = JSON.stringify({
      rationale: 'x',
      members: Array.from({ length: 20 }, (_, i) => ({ name: `A${i}`, role: `r${i}` })),
    });
    const p = parseOrgPlan(many, { ...CTX, maxSubAgents: 5 });
    expect(p!.members).toHaveLength(5);
  });

  it('parallelism 越界被夹取', () => {
    const over = JSON.stringify({ rationale: 'x', parallelism: 99, members: [{ role: 'a' }, { role: 'b' }] });
    expect(parseOrgPlan(over, CTX)!.parallelism).toBe(2);

    const zero = JSON.stringify({ rationale: 'x', parallelism: 0, members: [{ role: 'a' }] });
    expect(parseOrgPlan(zero, CTX)!.parallelism).toBe(1);
  });

  it('成员缺 name 时自动补一个（不丢成员）', () => {
    const p = parseOrgPlan(JSON.stringify({ rationale: 'x', members: [{ role: '后端' }] }), CTX);
    expect(p!.members[0]?.name).toMatch(/^Agent-/);
    expect(p!.members[0]?.role).toBe('后端');
  });

  it('过滤掉没有 role 的脏成员', () => {
    const p = parseOrgPlan(
      JSON.stringify({ rationale: 'x', members: [{ role: 'ok' }, { name: 'bad' }] }),
      CTX,
    );
    expect(p!.members).toHaveLength(1);
  });
});

describe('renderPlanMessage（可导出文本，FR-8）', () => {
  const plan = parseOrgPlan(GOOD, CTX)!;

  it('包含版本、目标、依据、并行度', () => {
    const text = renderPlanMessage(plan);
    expect(text).toContain('组织架构方案 v1');
    expect(text).toContain('重构支付模块');
    expect(text).toContain('三条线并行');
    expect(text).toContain('并行度：2');
  });

  it('每个成员都列出职责与理由', () => {
    const text = renderPlanMessage(plan);
    expect(text).toContain('Agent-1 — 后端实现');
    expect(text).toContain('职责：通道适配');
    expect(text).toContain('需要它的原因：后端最复杂');
  });

  it('结尾给出明确的回复指引', () => {
    const text = renderPlanMessage(plan);
    expect(text).toContain('回复「可以」我就创建');
    expect(text).toContain('不要前端');
  });
});

describe('v1.6 · 受限写作用域（scope）端到端可见', () => {
  it('renderPlanMessage 展示每个成员的可写路径；无 scope 时标为只读', () => {
    const plan = parseOrgPlan(GOOD, CTX)!;
    const text = renderPlanMessage(plan);
    expect(text).toContain('可写：');
    expect(text).toContain('只读');
  });

  it('buildPlanPrompt 的输出格式包含 scope 键（防 schema 脱钩）', () => {
    const p = buildPlanPrompt({ teamName: 'T', goal: 'G', constraints: [], maxSubAgents: 4 });
    // 出方案时模型看不到 scope 字段 → 解析器永远拿不到 scope → 受限写整条链路全是死代码
    expect(p).toContain('"scope"');
    expect(p).toContain('受限写作用域');
    // v3.1.0 · 规划前代码勘察 + workstream 契约
    expect(p).toContain('规划前置');
    expect(p).toContain('"codeEvidence"');
    expect(p).toContain('"workstreams"');
    expect(p).toContain('"acceptance"');
    expect(p).toContain('"testCommand"');
  });
});

describe('renderTeamPhaseSection（v2.1.8 阶段约束注入）', () => {
  it('非团队模式 → 空串（零注入，关闭态零变化）', () => {
    for (const mode of ['qa', 'expert'] as const) {
      expect(renderTeamPhaseSection({ mode, phase: 'requirement', maxSubAgents: 12 }), mode)
        .toBe('');
    }
  });

  it('团队模式但无团队 → 空串', () => {
    expect(renderTeamPhaseSection({ mode: 'team', maxSubAgents: 12 })).toBe('');
  });

  it('requirement → 只澄清需求、禁止提方案/建人，并带数量上限', () => {
    const s = renderTeamPhaseSection({ mode: 'team', phase: 'requirement', maxSubAgents: 7 });
    expect(s).toContain('需求沟通');
    expect(s).toContain('禁止');
    expect(s).toContain('7');
  });

  it('planning → 等审批、禁止创建子智能体', () => {
    const s = renderTeamPhaseSection({ mode: 'team', phase: 'planning', maxSubAgents: 12 });
    expect(s).toContain('待审批方案');
    expect(s).toContain('禁止创建子智能体');
  });

  it('executing → 成员在 scope 内可写 + 提示 report_progress', () => {
    const s = renderTeamPhaseSection({ mode: 'team', phase: 'executing', maxSubAgents: 12 });
    expect(s).toContain('执行中');
    // v2.8.10 · 成员在自己的 scope 内可写；Leader 只调度/监督，不直接改代码
    expect(s).toContain('写作用域（scope）内');
    expect(s).toContain('你不直接改代码');
    expect(s).toContain('团队只有一个预建群');
    expect(s).toContain('不要宣称整体任务已完成');
    expect(s).not.toContain('scope 外的改动由你执行');
    expect(s).not.toContain('子代理拿不到编辑工具');
    expect(s).toContain('report_progress');
    // v2.10.0 · Leader 监督控制面与任务板依赖
    expect(s).toContain('list_agents');
    expect(s).toContain('wait_agent({drainAll:true})');
    expect(s).toContain('interrupt_agent');
    expect(s).toContain('dependsOn');
  });

  it('三个阶段互不相同（避免阶段约束互相覆盖）', () => {
    const a = renderTeamPhaseSection({ mode: 'team', phase: 'requirement', maxSubAgents: 12 });
    const b = renderTeamPhaseSection({ mode: 'team', phase: 'planning', maxSubAgents: 12 });
    const c = renderTeamPhaseSection({ mode: 'team', phase: 'executing', maxSubAgents: 12 });
    expect(new Set([a, b, c]).size).toBe(3);
  });
});

describe('parseOrgPlan · v2.3.5 稳定命名', () => {
  it('成员缺 name 时按位置命名 Agent-1/Agent-2（不能随机）', () => {
    const raw = JSON.stringify({
      rationale: '按线并行',
      parallelism: 2,
      members: [
        { role: '后端', duty: 'a', reason: 'r1' },
        { role: '测试', duty: 'b', reason: 'r2' },
      ],
    });
    const first = parseOrgPlan(raw, CTX)!;
    const second = parseOrgPlan(raw, CTX)!;
    expect(first.members.map((m) => m.name)).toEqual(['Agent-1', 'Agent-2']);
    // 关键：两次解析必须一致，否则每次采集都被当成“新方案”，版本会无限膨胀
    expect(second.members.map((m) => m.name)).toEqual(first.members.map((m) => m.name));
  });
});


describe('v1.6 · 成员能力/作用域解析', () => {
  it('parseMemberCapabilities 只保留合法三角色', () => {
    expect(parseMemberCapabilities(['agent', 'DEBUGGER', ' x ', 'planner']))
      .toEqual(['agent', 'debugger', 'planner']);
    expect(parseMemberCapabilities([])).toBeUndefined();
    expect(parseMemberCapabilities('agent')).toBeUndefined();
    expect(parseMemberCapabilities([1, null, 'unknown'])).toBeUndefined();
  });

  it('parseMemberScope 去空白去重', () => {
    expect(parseMemberScope([' src/a ', 'src/a', '', 3, 'docs'])).toEqual(['docs', 'src/a']);
    expect(parseMemberScope(undefined)).toEqual([]);
  });

  it('parseOrgPlan 读回能力/目标/首批任务/作用域', () => {
    const raw = JSON.stringify({
      goal: 'g',
      rationale: 'r',
      parallelism: 1,
      members: [{
        name: 'A', role: '后端', duty: 'd', reason: 'x',
        capabilities: ['planner'], goal: '拆任务', initialTask: '先看代码', scope: ['src/**'],
      }],
    });
    const plan = parseOrgPlan(raw, { teamId: 't', maxSubAgents: 4, now: 1 })!;
    expect(plan.members[0]).toMatchObject({
      capabilities: ['planner'],
      goal: '拆任务',
      initialTask: '先看代码',
      scope: ['src/**'],
    });
  });

  it('parseOrgPlan 读回 codeEvidence/workstreams 并过滤非法 owner/依赖', () => {
    const raw = JSON.stringify({
      goal: 'g',
      rationale: 'r',
      parallelism: 1,
      codeEvidence: ['src/a.ts：入口'],
      workstreams: [
        {
          id: 'ws-1', goal: '改 A', owner: 'A',
          ownedPaths: ['src/a.ts'], outputs: ['fn a()'],
          acceptance: ['测试通过'], testCommand: 'npm test -- a',
        },
        { id: 'ws-2', goal: '非法 owner', owner: 'B' },
        { id: 'ws-3', goal: '依赖 A', owner: 'A', blockedBy: ['ws-1', 'ws-404'] },
      ],
      members: [{ name: 'A', role: '后端', duty: 'd', reason: 'x' }],
    });
    const plan = parseOrgPlan(raw, { teamId: 't', maxSubAgents: 4, now: 1 })!;
    expect(plan.codeEvidence).toEqual(['src/a.ts：入口']);
    expect(plan.workstreams).toHaveLength(2);
    expect(plan.workstreams![0]).toMatchObject({
      id: 'ws-1',
      owner: 'A',
      ownedPaths: ['src/a.ts'],
      acceptance: ['测试通过'],
      testCommand: 'npm test -- a',
    });
    // 只允许引用已出现的依赖
    expect(plan.workstreams![1]!.blockedBy).toEqual(['ws-1']);
  });

  it('parseOrgPlan 缺少 workstreams 时按成员合成最小工作流', () => {
    const raw = JSON.stringify({
      rationale: 'r',
      members: [
        { name: 'A', role: '后端', duty: '改接口', scope: ['src/a'] },
        { name: 'B', role: '前端', duty: '改页面' },
      ],
    });
    const plan = parseOrgPlan(raw, { teamId: 't', maxSubAgents: 4, now: 1 })!;
    expect(plan.workstreams).toHaveLength(2);
    expect(plan.workstreams![0]).toMatchObject({
      id: 'ws-1',
      owner: 'A',
      ownedPaths: ['src/a'],
      acceptance: ['改接口'],
    });
  });
});


describe('v1.6 · parseMemberScope 归一与排序（避免签名抖动）', () => {
  it('./src 归一为 src，顺序不影响结果', () => {
    expect(parseMemberScope(['./src', 'docs'])).toEqual(['docs', 'src']);
    expect(parseMemberScope(['docs', 'src'])).toEqual(['docs', 'src']);
    expect(parseMemberScope(['src/', 'src'])).toEqual(['src']);
  });
});

describe('buildGroupDispatchPrompt（v2.7.3 群聊派发）', () => {
  it('包含群名/主智能体/原任务与执行要求', () => {
    const p = buildGroupDispatchPrompt({
      groupName: '迁移攻坚',
      leaderName: 'DraftPort',
      body: '把 scope-guard.ts 同步到 dest 并更新 MANIFEST',
    });
    expect(p).toContain('#迁移攻坚');
    expect(p).toContain('DraftPort');
    expect(p).toContain('把 scope-guard.ts 同步到 dest 并更新 MANIFEST');
    // 必须要求执行而不是回执
    expect(p).toContain('直接执行');
    expect(p).toContain('group--<群 id>');
    expect(p).toContain('leader');
  });
});
