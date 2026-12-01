/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队成员 = 专家模式成员（v2.8.3）回归：
 * 1. 权限：team/worker 放行 `skill`（只读指令集），用户级控制工具仍被拦；
 * 2. 提示词：成员 prompt = 共享 L0/L1/L2 + AGENT.md 身份段。
 */

import { describe, it, expect } from 'vitest';
import { isDelegateBlockedFor, type DelegateContext } from '../../src/core/subagent/toolset-resolver.js';
import { composeMemberSystemPrompt } from '../../src/core/collab/member-prompt.js';
import { MEMBER_EXCLUSIVE_DENY } from '../../src/core/collab/member-agent.js';
import type { Skill } from '../../src/core/skills/types.js';
import type { Rule } from '../../src/core/rules/types.js';

const teamWorker: DelegateContext = { mode: 'team', role: 'worker', depth: 1, maxDepth: 3 };
const expertWorker: DelegateContext = { mode: 'expert', role: 'worker', depth: 1, maxDepth: 3 };
const qaWorker: DelegateContext = { mode: 'qa', role: 'worker', depth: 1, maxDepth: 3 };

describe('team member permissions', () => {
  it('team worker may load skills (read-only instructions)', () => {
    expect(isDelegateBlockedFor('team1-expert1', 'skill', teamWorker)).toBe(false);
  });

  it('expert-mode temporary subagents still cannot load skills', () => {
    expect(isDelegateBlockedFor('Research', 'skill', expertWorker)).toBe(true);
  });

  it('qa mode keeps skill blocked', () => {
    expect(isDelegateBlockedFor('team1-expert1', 'skill', qaWorker)).toBe(true);
  });

  it('user/session control tools stay Leader-only', () => {
    for (const name of ['switch_mode', 'ask_user_question', 'todo_write']) {
      expect(isDelegateBlockedFor('team1-expert1', name, teamWorker)).toBe(true);
    }
  });

  it('plan/skill-create/memory/progress stay Leader-only via MEMBER_EXCLUSIVE_DENY', () => {
    for (const name of ['create_plan', 'update_plan', 'create_skill', 'memory', 'report_progress', 'assign_task']) {
      expect(MEMBER_EXCLUSIVE_DENY).toContain(name);
    }
  });

  it('team worker cannot spawn or create groups', () => {
    expect(isDelegateBlockedFor('team1-expert1', 'agent', teamWorker)).toBe(true);
    expect(isDelegateBlockedFor('team1-expert1', 'create_agent', teamWorker)).toBe(true);
    expect(isDelegateBlockedFor('team1-expert1', 'group_create', teamWorker)).toBe(true);
    expect(isDelegateBlockedFor('team1-expert1', 'send_message', teamWorker)).toBe(false);
  });

  it('edits follow writeScope: blocked without scope, allowed with scope', () => {
    expect(isDelegateBlockedFor('team1-expert1', 'write_file', teamWorker)).toBe(true);
    expect(
      isDelegateBlockedFor('team1-expert1', 'write_file', {
        ...teamWorker,
        writeScope: ['src/core'],
      }),
    ).toBe(false);
  });
});

describe('composeMemberSystemPrompt', () => {
  const skill: Skill = {
    name: 'commit',
    description: 'Write a conventional commit',
    content: 'use conventional commit',
    filePath: '/tmp/skills/commit/SKILL.md',
  };
  const rule: Rule = {
    name: 'repo-style',
    kind: 'always_on',
    description: 'repo conventions',
    globs: [],
    priority: 10,
    content: 'always use pnpm',
    filePath: '/tmp/.devseeker/rules/repo-style.md',
    source: 'workspace',
  };

  it('stitches shared L0/L1/L2 layers with the member identity section', () => {
    const out = composeMemberSystemPrompt({
      memberPrompt: '你是团队「Duck」的成员 **门禁**',
      skills: [skill],
      selectedRules: [rule],
      allRules: [rule],
      memories: [],
      toolContracts: 'TOOL_CONTRACT_MARKER',
      nickname: 'Duck',
      environmentBlock: '<environment>ws</environment>',
    });

    expect(out).toContain('# Available Skills');
    expect(out).toContain('commit');
    expect(out).toContain('TOOL_CONTRACT_MARKER');
    expect(out).toContain('always use pnpm');
    expect(out).toContain('<environment>ws</environment>');
    expect(out).toContain('你是团队「Duck」的成员');
    // 成员身份段在共享层之后
    expect(out.indexOf('你是团队「Duck」的成员')).toBeGreaterThan(
      out.indexOf('# Available Skills'),
    );
  });

  it('omits the separator when the member section is empty', () => {
    const out = composeMemberSystemPrompt({
      memberPrompt: '   ',
      skills: [],
      selectedRules: [],
      allRules: [],
      memories: [],
    });
    expect(out).not.toContain('---');
  });
});
