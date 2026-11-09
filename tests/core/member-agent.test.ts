/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 团队成员 → 专属子代理（v2.3.7）
 *
 * 锁住三件事：名字稳定（幂等，否则每轮重建目录）、
 * 描述含成员与职责（Agent 工具靠它选型）、
 * systemPrompt 带“只读 + 交回主智能体”的边界。
 */

import { describe, expect, it } from 'vitest';
import {
  MEMBER_AGENT_TOOLS,
  buildMemberAgentSpecs,
  memberAgentDescription,
  memberAgentName,
  memberAgentSystemPrompt,
  isLegacyMemberAgentName,
} from '../../src/core/collab/member-agent.js';
import { renderAgentMd } from '../../src/core/tools/create_agent.js';

const MEMBER = {
  name: 'Agent-1',
  role: '门禁与迁移治理',
  duty: '结清 G17 上游漂移并维护 MANIFEST',
  reason: '需要独立复核',
};

describe('memberAgentName', () => {
  it('稳定：同输入同输出（幂等，不会每次批准都换目录）', () => {
    expect(memberAgentName(1, 1)).toBe('team1-expert1');
    expect(memberAgentName(1, 1)).toBe(memberAgentName(1, 1));
  });

  it('不与内置类型冲突', () => {
    const reserved = ['research', 'browser', 'verify', 'guide', 'vision', 'debug', 'implement'];
    for (let i = 1; i <= 12; i++) {
      expect(reserved).not.toContain(memberAgentName(1, i));
    }
  });

  it('序号非法时夹到 1', () => {
    expect(memberAgentName(0, 0)).toBe('team1-expert1');
    expect(memberAgentName(-3, -9)).toBe('team1-expert1');
  });
});

describe('memberAgentDescription / systemPrompt', () => {
  it('描述里同时含团队、成员名、角色与职责', () => {
    const d = memberAgentDescription('DraftPort', MEMBER);
    expect(d).toContain('DraftPort');
    expect(d).toContain(MEMBER.name);
    expect(d).toContain(MEMBER.role);
    expect(d).toContain('G17');
  });

  it('systemPrompt 明确只读与“不要直接问用户”', () => {
    const p = memberAgentSystemPrompt({ teamName: 'DraftPort', member: MEMBER });
    expect(p).toContain(MEMBER.name);
    expect(p).toContain(MEMBER.role);
    expect(p).toContain(MEMBER.duty);
    expect(p).toContain('只读');
    expect(p).toContain('不要向用户直接提问');
  });

  it('duty 为空时给出兜底而不是空洞标题', () => {
    const p = memberAgentSystemPrompt({
      teamName: 'T', member: { ...MEMBER, duty: '' },
    });
    expect(p).toContain('方案未写具体职责');
  });
});

describe('buildMemberAgentSpecs', () => {
  it('按成员顺序产出，名字连续且与成员一一对应', () => {
    const specs = buildMemberAgentSpecs(
      { members: [MEMBER, { ...MEMBER, name: 'Agent-2', role: '工具装配链' }] },
      'DraftPort',
    );
    expect(specs.map((s) => s.agentName)).toEqual(['team1-expert1', 'team1-expert2']);
    expect(specs.map((s) => s.member.name)).toEqual(['Agent-1', 'Agent-2']);
  });

  it('工具集是只读白名单（不含 bash / write / edit）', () => {
    for (const t of MEMBER_AGENT_TOOLS) {
      expect(t).not.toMatch(/bash|write|edit|delete|append|search_replace/i);
    }
    expect(MEMBER_AGENT_TOOLS).toContain('read_file');
  });

  it('渲染成 AGENT.md 后 frontmatter 可被解析器读回', () => {
    const [spec] = buildMemberAgentSpecs({ members: [MEMBER] }, 'DraftPort');
    const md = renderAgentMd({
      description: spec!.description,
      tools: spec!.tools,
      maxTurns: spec!.maxTurns,
      body: spec!.systemPrompt,
    });
    expect(md.startsWith('---\n')).toBe(true);
    expect(md).toContain('description:');
    expect(md).toContain('tools:');
    expect(md).toContain('max_turns: 20');
    expect(md).toContain(MEMBER.role);
  });
});

describe('buildMemberAgentSpecs · 多团队不冲突（v2.3.9）', () => {
  it('不同 teamIndex 产出不同的 agentName（否则第二个团队会覆盖第一个的 AGENT.md）', () => {
    const plan = { members: [MEMBER] };
    const t1 = buildMemberAgentSpecs(plan, 'A', 1);
    const t2 = buildMemberAgentSpecs(plan, 'B', 2);
    expect(t1[0]!.agentName).not.toBe(t2[0]!.agentName);
    expect(t1[0]!.agentName).toBe('team1-expert1');
    expect(t2[0]!.agentName).toBe('team2-expert1');
  });
});

describe('memberAgentName · teamId 派生（v2.3.10 可反算/可清理）', () => {
  it('同一 teamId 始终得到同一名字', () => {
    expect(memberAgentName('team-mw4y4nz6-bjno', 1)).toBe(memberAgentName('team-mw4y4nz6-bjno', 1));
  });

  it('不同 teamId 得到不同名字（不会互相覆盖）', () => {
    expect(memberAgentName('team-aaa111', 1)).not.toBe(memberAgentName('team-bbb222', 1));
  });

  it('名字只含 [a-z0-9-]，可直接做目录名', () => {
    expect(memberAgentName('team-mw4y4nz6-bjno', 3)).toMatch(/^team[a-z0-9]+-expert3$/);
  });

  it('数字形式仍兼容（旧用例/测试）', () => {
    expect(memberAgentName(2, 1)).toBe('team2-expert1');
  });
});

describe('isLegacyMemberAgentName（v2.3.11 旧命名清扫）', () => {
  it('识别 v2.3.7~2.3.9 的纯数字短键', () => {
    expect(isLegacyMemberAgentName('team1-expert1')).toBe(true);
    expect(isLegacyMemberAgentName('team12-expert3')).toBe(true);
  });

  it('不误伤新命名与用户自定义 agent', () => {
    expect(isLegacyMemberAgentName('teamz6bjno-expert1')).toBe(false);
    expect(isLegacyMemberAgentName('my-reviewer')).toBe(false);
    expect(isLegacyMemberAgentName('team-abc-expert1')).toBe(false);
    expect(isLegacyMemberAgentName('team123-expert1')).toBe(false);
  });
});
