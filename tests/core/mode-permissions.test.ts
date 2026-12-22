/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  can,
  canUseCommTool,
  isCommTool,
  allowsCommunicationTools,
  MODE_CAPABILITIES,
  type AgentRole,
} from '../../src/core/collab/mode.js';
import {
  applyBlockedTools,
  isDelegateBlockedFor,
  type DelegateContext,
} from '../../src/core/subagent/toolset-resolver.js';
import { DELEGATE_BLOCKED_TOOLS, isWriterSubagentType } from '../../src/core/subagent/types.js';
import { isEditTool } from '../../src/core/tools/edit-tools.js';
import type { CollabMode } from '../../src/shared/protocol.js';

const MODES: CollabMode[] = ['qa', 'expert', 'team'];
const ROLES: AgentRole[] = ['main', 'worker'];
const CAPS = [
  'runsWorkLoop',
  'toolProfile',
  'talksToUser',
  'canSpawn',
  'canDirectMessage',
  'canGroup',
] as const;

describe('MODE_CAPABILITIES 矩阵（3 模式 × 2 角色 × 6 能力 = 36 断言）', () => {
  it('qa：只读、不对等通信、不能派生', () => {
    for (const role of ROLES) {
      expect(can('qa', role, 'runsWorkLoop')).toBe(true);
      expect(can('qa', role, 'talksToUser')).toBe(true);
      expect(can('qa', role, 'canSpawn')).toBe(false);
      expect(can('qa', role, 'canDirectMessage')).toBe(false);
      expect(can('qa', role, 'canGroup')).toBe(false);
    }
  });

  it('expert：可派临时只读子代理，但无协作（v1.6 / FR-1.2 R7、FR-11.1）', () => {
    expect(can('expert', 'main', 'runsWorkLoop')).toBe(true);
    expect(can('expert', 'main', 'talksToUser')).toBe(true);
    // v1.6：FR-11.1 R4 已迁移到团队模式；专家模式的派生依据改为 FR-1.2 R7（临时只读）
    expect(can('expert', 'main', 'canSpawn')).toBe(true);
    expect(can('expert', 'main', 'canDirectMessage')).toBe(false);
    expect(can('expert', 'main', 'canGroup')).toBe(false);

    // worker 在任何模式下都不能派生（`can()` 里的第二道闸）
    expect(can('expert', 'worker', 'canSpawn')).toBe(false);
    expect(can('expert', 'worker', 'canDirectMessage')).toBe(false);
    expect(can('expert', 'worker', 'canGroup')).toBe(false);
  });

  it('v1.6 · 模式能力门：专家模式无通信，团队模式成员可互通', () => {
    // 专家模式：通信/建群全拒，派生仍放行（临时只读子代理）
    for (const name of ['send_message', 'group_create', 'group_send']) {
      expect(canUseCommTool(name, 'expert', 'main'), name).toBe(false);
    }
    expect(canUseCommTool('agent', 'expert', 'main')).toBe(true);
    // v1.6：专家模式只保留 agent（临时只读子代理）；create_agent 会写 AGENT.md 模板
    expect(canUseCommTool('create_agent', 'expert', 'main')).toBe(false);

    // 团队模式：成员可点对点，但不能建群
    expect(canUseCommTool('send_message', 'team', 'worker')).toBe(true);
    expect(canUseCommTool('send_message', 'team', 'main')).toBe(true);
    expect(canUseCommTool('group_create', 'team', 'main')).toBe(true);
    expect(canUseCommTool('group_create', 'team', 'worker')).toBe(false);

    // 问答模式：全部通信工具拒
    for (const name of ['send_message', 'group_create', 'group_send', 'agent', 'create_agent']) {
      expect(canUseCommTool(name, 'qa', 'main'), name).toBe(false);
    }
  });

  it('team：主智能体可面向用户/派生/建群，子智能体不可（FR-2.4）', () => {
    expect(can('team', 'main', 'talksToUser')).toBe(true);
    expect(can('team', 'main', 'canSpawn')).toBe(true);
    expect(can('team', 'main', 'canGroup')).toBe(true);
    expect(can('team', 'worker', 'talksToUser')).toBe(false);
    expect(can('team', 'worker', 'canSpawn')).toBe(false);
    // 建群是「组织结构」职责，子智能体拉群等于绕过 Leader
    expect(can('team', 'worker', 'canGroup')).toBe(false);
    // 点对点通信两者都有
    for (const role of ROLES) {
      expect(can('team', role, 'canDirectMessage')).toBe(true);
      expect(can('team', role, 'runsWorkLoop')).toBe(true);
    }
  });

  it('toolProfile 与文档一致', () => {
    expect(MODE_CAPABILITIES.qa.toolProfile).toBe('readonly');
    expect(MODE_CAPABILITIES.expert.toolProfile).toBe('full');
    expect(MODE_CAPABILITIES.team.toolProfile).toBe('team');
  });

  it('allowsCommunicationTools：qa/expert false，team true', () => {
    for (const role of ROLES) {
      expect(allowsCommunicationTools('qa', role)).toBe(false);
      // v1.6：专家模式 = 单专家，无协作
      expect(allowsCommunicationTools('expert', role)).toBe(false);
      // team：main 靠 canGroup，worker 靠 canDirectMessage，两者都 true
      expect(allowsCommunicationTools('team', role)).toBe(true);
    }
  });
});

describe('通信工具能力映射', () => {
  it('isCommTool 识别五个工具（大小写不敏感）', () => {
    for (const n of ['send_message', 'group_create', 'group_send', 'agent', 'create_agent']) {
      expect(isCommTool(n)).toBe(true);
      expect(isCommTool(n.toUpperCase())).toBe(true);
    }
    expect(isCommTool('read_file')).toBe(false);
    expect(isCommTool('write_file')).toBe(false);
  });

  it('canUseCommTool 按模式/角色判定', () => {
    expect(canUseCommTool('send_message', 'qa', 'main')).toBe(false);
    // v1.6：专家模式无协作
    expect(canUseCommTool('send_message', 'expert', 'worker')).toBe(false);
    expect(canUseCommTool('create_agent', 'team', 'worker')).toBe(false); // 子 agent 不可派生
    expect(canUseCommTool('create_agent', 'team', 'main')).toBe(true);
    // 建群：团队模式只有 Leader 可用
    expect(canUseCommTool('group_create', 'team', 'worker')).toBe(false);
    expect(canUseCommTool('group_create', 'team', 'main')).toBe(true);
    expect(canUseCommTool('read_file', 'expert', 'worker')).toBe(false); // 非通信工具
  });
});

describe('isDelegateBlockedFor · 关闭态快照（契约 C2）', () => {
  const TYPES = ['Implement', 'Research', 'Debug', 'custom-agent', 'Browser'];
  const TOOLS = [
    ...DELEGATE_BLOCKED_TOOLS,
    'read_file', 'search_codebase', 'bash', 'get_problems',
  ];

  /** 旧逻辑的参考实现（v1.4.2） */
  function legacyBlocked(type: string, name: string): boolean {
    if (!isDelegateBlockedOrBlacklist(name)) return false;
    if (isWriterSubagentType(type) && isEditTool(name)) return false;
    return true;
  }
  function isDelegateBlockedOrBlacklist(name: string): boolean {
    return DELEGATE_BLOCKED_TOOLS.some((b) => b.toLowerCase() === name.toLowerCase());
  }

  it('不传 ctx 时与旧逻辑逐项一致（不传 ctx = 关闭态）', () => {
    for (const type of TYPES) {
      for (const tool of TOOLS) {
        expect(isDelegateBlockedFor(type, tool)).toBe(legacyBlocked(type, tool));
      }
    }
  });
});

describe('isDelegateBlockedFor · 模式放行', () => {
  const ctxOf = (
    mode: CollabMode,
    role: AgentRole = 'main',
    depth = 0,
    maxDepth = 2,
  ): DelegateContext => ({ mode, role, depth, maxDepth });

  it('专家模式：只放行派生（临时只读子代理），通信/建群被拦（v1.6）', () => {
    // v1.6 · FR-11.1/11.2 已迁移到团队模式：专家模式不再有互通与建群
    expect(isDelegateBlockedFor('Agent', 'send_message', ctxOf('expert'))).toBe(true);
    expect(isDelegateBlockedFor('Agent', 'group_create', ctxOf('expert'))).toBe(true);
    // FR-1.2 R7：专家模式可派临时只读子代理（受深度约束）
    expect(isDelegateBlockedFor('Agent', 'agent', ctxOf('expert'))).toBe(false);
    // v1.6：专家模式只保留 agent；create_agent 会写 AGENT.md 模板，一并拦
    expect(isDelegateBlockedFor('Agent', 'create_agent', ctxOf('expert'))).toBe(true);
    // 深度到顶 → 团队模式仍拦（用 team 才能单独验证深度守卫）
    expect(isDelegateBlockedFor('Agent', 'create_agent', ctxOf('team', 'main', 2, 2))).toBe(true);
  });

  it('团队模式子 agent：send_message 放行，create_agent 拦', () => {
    expect(isDelegateBlockedFor('Agent', 'send_message', ctxOf('team', 'worker'))).toBe(false);
    expect(isDelegateBlockedFor('Agent', 'create_agent', ctxOf('team', 'worker'))).toBe(true);
  });

  it('团队模式 Leader：create_agent 放行（未超深度）', () => {
    expect(isDelegateBlockedFor('Agent', 'create_agent', ctxOf('team', 'main', 0, 2))).toBe(false);
  });

  it('深度守卫：depth >= maxDepth 时派生类工具被拦', () => {
    expect(isDelegateBlockedFor('Agent', 'create_agent', ctxOf('team', 'main', 2, 2))).toBe(true);
    expect(isDelegateBlockedFor('Agent', 'agent', ctxOf('expert', 'main', 3, 2))).toBe(true);
    // 非派生类不受深度影响
    expect(isDelegateBlockedFor('Agent', 'send_message', ctxOf('team', 'main', 5, 2))).toBe(false);
  });

  it('问答模式：严格白名单（group_* 缺口已被 qa-mode 补上）', () => {
    // 黑名单内的工具：拦
    expect(isDelegateBlockedFor('Agent', 'send_message', ctxOf('qa'))).toBe(true);
    // P3 时是「不在黑名单故放行」的缺口，P6 接入 qa 白名单后改为拦截
    expect(isDelegateBlockedFor('Agent', 'group_create', ctxOf('qa'))).toBe(true);
    expect(isDelegateBlockedFor('Agent', 'group_send', ctxOf('qa'))).toBe(true);
    // 白名单内的只读工具仍放行（否则问答模式无法工作）
    expect(isDelegateBlockedFor('Agent', 'read_file', ctxOf('qa'))).toBe(false);
    expect(isDelegateBlockedFor('Agent', 'search_web', ctxOf('qa'))).toBe(false);
  });

  it('编辑类永不被模式放行（安全底线）', () => {
    for (const mode of MODES) {
      for (const role of ROLES) {
        const ctx = ctxOf(mode, role);
        // 非 Writer 类型：编辑工具仍拦
        expect(isDelegateBlockedFor('Agent', 'write_file', ctx)).toBe(true);
        expect(isDelegateBlockedFor('Agent', 'search_replace', ctx)).toBe(true);
      }
    }
    // Writer 类型：编辑工具本来就放行（与 ctx 无关）
    expect(isDelegateBlockedFor('Implement', 'write_file', ctxOf('team', 'main'))).toBe(false);
  });

  it('ask_user_question 不在通信放行表内，仍受黑名单约束', () => {
    for (const mode of MODES) {
      expect(isDelegateBlockedFor('Agent', 'ask_user_question', ctxOf(mode, 'main'))).toBe(true);
    }
  });
});


describe('v1.6 · 成员受限写：工具层放行 + 白名单保留', () => {
  const ctx = (writeScope?: readonly string[]) => ({
    mode: 'team' as const,
    role: 'worker' as const,
    depth: 1,
    maxDepth: 2,
    ...(writeScope ? { writeScope } : {}),
  });

  it('带 writeScope 的自定义成员 → 编辑类放行（路径由 toolGuard 校验）', () => {
    expect(isDelegateBlockedFor('team-abcd-expert1', 'write_file', ctx(['src/core']))).toBe(false);
    expect(isDelegateBlockedFor('team-abcd-expert1', 'search_replace', ctx(['src/core']))).toBe(false);
  });

  it('无 writeScope → 编辑类仍硬禁（只读降级）', () => {
    expect(isDelegateBlockedFor('team-abcd-expert1', 'write_file', ctx())).toBe(true);
    expect(isDelegateBlockedFor('team-abcd-expert1', 'delete_file', ctx())).toBe(true);
  });

  it('Implement 类型不受 v1.6 影响', () => {
    expect(isDelegateBlockedFor('Implement', 'write_file', ctx())).toBe(false);
  });

  it('applyBlockedTools allowEdit 保留编辑类，否则剔掉', () => {
    const allowed = new Set(['read_file', 'write_file', 'delete_file']);
    expect([...applyBlockedTools(allowed, { allowEdit: true })])
      .toEqual(['read_file', 'write_file', 'delete_file']);
    expect([...applyBlockedTools(allowed)]).toEqual(['read_file']);
  });
});


describe('v1.6 · 群成员/改名也受 canGroup 约束', () => {
  it('专家模式与团队 worker 都不能改群', () => {
    for (const name of ['group_add_member', 'group_rename']) {
      expect(canUseCommTool(name, 'expert', 'main'), name).toBe(false);
      expect(canUseCommTool(name, 'team', 'worker'), name).toBe(false);
      expect(canUseCommTool(name, 'team', 'main'), name).toBe(true);
    }
  });
});
