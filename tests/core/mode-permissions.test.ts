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

  it('expert：全能力，Leader 可派生（FR-11.1 R4），worker 不可（防递归）', () => {
    expect(can('expert', 'main', 'runsWorkLoop')).toBe(true);
    expect(can('expert', 'main', 'talksToUser')).toBe(true);
    // v2.1.2：设计 §7.2 的 MODE_ALLOW.expert 含 agent/create_agent
    expect(can('expert', 'main', 'canSpawn')).toBe(true);
    expect(can('expert', 'main', 'canDirectMessage')).toBe(true);
    expect(can('expert', 'main', 'canGroup')).toBe(true);

    // worker 在任何模式下都不能派生（`can()` 里的第二道闸）
    expect(can('expert', 'worker', 'canSpawn')).toBe(false);
    expect(can('expert', 'worker', 'canDirectMessage')).toBe(true);
    expect(can('expert', 'worker', 'canGroup')).toBe(true);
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

  it('allowsCommunicationTools：qa 全员 false，其余 true', () => {
    for (const role of ROLES) {
      expect(allowsCommunicationTools('qa', role)).toBe(false);
      expect(allowsCommunicationTools('expert', role)).toBe(true);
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
    expect(canUseCommTool('send_message', 'expert', 'worker')).toBe(true);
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

  it('专家模式：通信/派生均放行（FR-11.1 R4），但受深度守卫约束', () => {
    expect(isDelegateBlockedFor('Agent', 'send_message', ctxOf('expert'))).toBe(false);
    expect(isDelegateBlockedFor('Agent', 'group_create', ctxOf('expert'))).toBe(false);
    // v2.1.2：设计 §7.2 MODE_ALLOW.expert 含 agent / create_agent，
    // FR-11.1 R4 也明确「专家模式下允许 create_agent（受深度约束）」
    expect(isDelegateBlockedFor('Agent', 'agent', ctxOf('expert'))).toBe(false);
    expect(isDelegateBlockedFor('Agent', 'create_agent', ctxOf('expert'))).toBe(false);
    // 深度到顶 → 仍拦
    expect(isDelegateBlockedFor('Agent', 'create_agent', ctxOf('expert', 'main', 2, 2))).toBe(true);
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
