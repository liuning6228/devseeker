/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Mode 基础设施单测（W6b1）
 *
 * 覆盖：
 * - ModeManager：初始态 / setMode 幂等 / history 追加 / snapshot / setPlanDoc
 * - isToolAllowedInMode：4 mode × 5 safetyLevel + switch_mode 特例
 * - renderModePromptSection：四种 mode 均返回含 Mode 名称的字符串
 */

import { describe, it, expect } from 'vitest';
import {
  ModeManager,
  DEFAULT_MODE,
  ALL_MODES,
  MODE_INFO,
  CORE_TOOLS,
  TEAM_SCHEDULE_TOOLS,
  isToolAllowedInMode,
  renderModePromptSection,
  type Mode,
} from '../../src/core/modes/index.js';
import type { ToolSafetyLevel } from '../../src/core/tools/types.js';

function fakeTool(name: string, safetyLevel: ToolSafetyLevel, interactive?: boolean, isMcp?: boolean) {
  return {
    name,
    safetyLevel,
    ...(interactive ? { interactive } : {}),
    ...(isMcp ? { isMcp } : {}),
  };
}

const BROWSER_ALIASES = [
  'browser_navigate', 'browser_evaluate', 'browser_screenshot', 'browser_console',
  'browser_click', 'browser_type', 'browser_wait_for',
];

describe('ModeManager', () => {
  it('defaults to agent with initial history entry', () => {
    const mm = new ModeManager();
    expect(mm.getCurrent()).toBe(DEFAULT_MODE);
    expect(DEFAULT_MODE).toBe('agent');

    const snap = mm.snapshot();
    expect(snap.current).toBe('agent');
    expect(snap.history).toHaveLength(1);
    expect(snap.history[0]).toMatchObject({ mode: 'agent', reason: 'initial' });
    expect(snap.planDoc).toBeUndefined();
  });

  it('accepts non-default initial mode', () => {
    const mm = new ModeManager('plan');
    expect(mm.getCurrent()).toBe('plan');
    expect(mm.snapshot().history[0]).toMatchObject({ mode: 'plan', reason: 'initial' });
  });

  it('setMode appends history and returns true on change', () => {
    const mm = new ModeManager();
    const changed = mm.setMode('plan', 'user_selected');
    expect(changed).toBe(true);
    expect(mm.getCurrent()).toBe('plan');

    const snap = mm.snapshot();
    expect(snap.history).toHaveLength(2);
    expect(snap.history[1]).toMatchObject({ mode: 'plan', reason: 'user_selected' });
    expect(typeof snap.history[1].enteredAt).toBe('number');
  });

  it('setMode is idempotent: same target returns false and does not append', () => {
    const mm = new ModeManager();
    const changed = mm.setMode('agent', 'noop');
    expect(changed).toBe(false);
    expect(mm.snapshot().history).toHaveLength(1);
  });

  it('setPlanDoc updates snapshot', () => {
    const mm = new ModeManager();
    expect(mm.snapshot().planDoc).toBeUndefined();
    mm.setPlanDoc('/tmp/plan.md');
    expect(mm.snapshot().planDoc).toBe('/tmp/plan.md');
    mm.setPlanDoc(undefined);
    expect(mm.snapshot().planDoc).toBeUndefined();
  });

  it('snapshot history is a copy (caller cannot mutate internal state)', () => {
    const mm = new ModeManager();
    const snap = mm.snapshot();
    snap.history.push({ mode: 'ask', enteredAt: 0, reason: 'tamper' });
    expect(mm.snapshot().history).toHaveLength(1);
  });
});

describe('isToolAllowedInMode', () => {
  const levels: ToolSafetyLevel[] = [
    'read_only',
    'workspace_write',
    'destructive',
    'network',
    'external',
  ];

  it('Agent / Debug allow every regular tool', () => {
    for (const lvl of levels) {
      const t = fakeTool(`t_${lvl}`, lvl);
      expect(isToolAllowedInMode(t, 'agent')).toBe(true);
      expect(isToolAllowedInMode(t, 'debug')).toBe(true);
    }
  });

  it('Plan allows read_only + network + create_plan (extra)', () => {
    expect(isToolAllowedInMode(fakeTool('read_file', 'read_only'), 'plan')).toBe(true);
    expect(isToolAllowedInMode(fakeTool('create_plan', 'workspace_write'), 'plan')).toBe(true);
    // W6b3：联网工具在 Plan 允许（DESIGN §M12.8 鼓励 Plan 联网）
    expect(isToolAllowedInMode(fakeTool('fetch_content', 'network'), 'plan')).toBe(true);

    expect(isToolAllowedInMode(fakeTool('write_file', 'workspace_write'), 'plan')).toBe(false);
    expect(isToolAllowedInMode(fakeTool('bash', 'destructive'), 'plan')).toBe(false);
    expect(isToolAllowedInMode(fakeTool('skill', 'external'), 'plan')).toBe(false);
  });

  it('Plan 专属工具不会泄漏到 agent/debug（core/full 均同）', () => {
    for (const profile of ['core', 'full'] as const) {
      for (const mode of ['agent', 'debug'] as const) {
        expect(isToolAllowedInMode(fakeTool('create_plan', 'workspace_write'), mode, profile)).toBe(false);
        expect(isToolAllowedInMode(fakeTool('update_plan', 'workspace_write'), mode, profile)).toBe(false);
      }
    }
    expect(isToolAllowedInMode(fakeTool('create_plan', 'workspace_write'), 'plan', 'core')).toBe(true);
  });

  it('core 档位只放行标记为 MCP 的 external 工具，plan/ask 只读边界仍拒绝', () => {
    const mcpTool = fakeTool('filesystem.read_file', 'external', false, true);
    expect(isToolAllowedInMode(mcpTool, 'agent', 'core')).toBe(true);
    expect(isToolAllowedInMode(mcpTool, 'debug', 'core')).toBe(true);
    expect(isToolAllowedInMode(mcpTool, 'plan', 'core')).toBe(false);
    expect(isToolAllowedInMode(mcpTool, 'ask', 'core')).toBe(false);
    // 普通 external（browser_* 别名等）不再被 core 豁免
    expect(isToolAllowedInMode(fakeTool('browser_click', 'external'), 'agent', 'core')).toBe(false);
  });

  it('默认 agent/core 实际暴露数（CORE + 交互 + 元工具）不超过 28，browser 别名不占位', () => {
    const candidates = [
      ...[...CORE_TOOLS].map((name) => fakeTool(name, 'read_only')),
      fakeTool('ask_user_question', 'external', true),
      fakeTool('switch_mode', 'read_only'),
      ...BROWSER_ALIASES.map((name) => fakeTool(name, 'external')),
    ];
    const exposed = candidates.filter((t) => isToolAllowedInMode(t, 'agent', 'core'));
    expect(exposed.length).toBe(CORE_TOOLS.size + 2);
    expect(exposed.length).toBeLessThanOrEqual(28);
  });

  it('团队调度工具仅在协作开启 + team 模式下暴露', () => {
    const assign = fakeTool('assign_task', 'workspace_write');
    expect(TEAM_SCHEDULE_TOOLS.has('assign_task')).toBe(true);
    expect(CORE_TOOLS.has('assign_task')).toBe(false);
    expect(CORE_TOOLS.has('verify_task')).toBe(false);
    // 默认（未传协作上下文）不暴露，即使 full 档位 / agent 模式
    expect(isToolAllowedInMode(assign, 'agent', 'core')).toBe(false);
    expect(isToolAllowedInMode(assign, 'agent', 'full')).toBe(false);
    expect(isToolAllowedInMode(assign, 'agent', 'core', { collabEnabled: true, collabMode: 'qa' })).toBe(false);
    expect(isToolAllowedInMode(assign, 'agent', 'core', { collabEnabled: true, collabMode: 'expert' })).toBe(false);
    // team 模式放行（core/full 均可），ask 仍拒绝
    expect(isToolAllowedInMode(assign, 'agent', 'core', { collabEnabled: true, collabMode: 'team' })).toBe(true);
    expect(isToolAllowedInMode(assign, 'debug', 'full', { collabEnabled: true, collabMode: 'team' })).toBe(true);
    expect(isToolAllowedInMode(assign, 'ask', 'core', { collabEnabled: true, collabMode: 'team' })).toBe(false);
  });

  // 交互类工具由 ITool.interactive 标记放行（不再依赖 PLAN_EXTRA_ALLOW_TOOLS 硬编码名单）
  it('interactive tools are allowed in agent/debug/plan but not ask', () => {
    const askTool = () => fakeTool('ask_user_question', 'external', true);
    expect(isToolAllowedInMode(askTool(), 'agent')).toBe(true);
    expect(isToolAllowedInMode(askTool(), 'debug')).toBe(true);
    // Plan 的 Interview Phase 需要向用户提问
    expect(isToolAllowedInMode(askTool(), 'plan')).toBe(true);
    // Ask 模式仍然不放（用户已经直接提问，不需要弹窗反问打断）
    expect(isToolAllowedInMode(askTool(), 'ask')).toBe(false);

    // 关键：放行来源于 interactive 标记而非工具名。
    // 同名但未标记的 external 工具在 Plan 仍应被拒。
    expect(isToolAllowedInMode(fakeTool('ask_user_question', 'external'), 'plan')).toBe(false);
  });

  it('Ask allows read_only + network (no create_plan, no switch_mode)', () => {
    expect(isToolAllowedInMode(fakeTool('read_file', 'read_only'), 'ask')).toBe(true);
    // W6b3：联网工具在 Ask 允许（需要查资料才能回答）
    expect(isToolAllowedInMode(fakeTool('fetch_content', 'network'), 'ask')).toBe(true);

    expect(isToolAllowedInMode(fakeTool('create_plan', 'workspace_write'), 'ask')).toBe(false);
    expect(isToolAllowedInMode(fakeTool('write_file', 'workspace_write'), 'ask')).toBe(false);
    expect(isToolAllowedInMode(fakeTool('bash', 'destructive'), 'ask')).toBe(false);
  });

  it('switch_mode is visible only in agent / debug', () => {
    const sm = fakeTool('switch_mode', 'read_only');
    expect(isToolAllowedInMode(sm, 'agent')).toBe(true);
    expect(isToolAllowedInMode(sm, 'debug')).toBe(true);
    expect(isToolAllowedInMode(sm, 'plan')).toBe(false);
    expect(isToolAllowedInMode(sm, 'ask')).toBe(false);
  });

  it('collaboration mode opens switch_mode in plan, and only there', () => {
    const sm = fakeTool('switch_mode', 'read_only');
    const opts = { collabPlanReturn: true };
    expect(isToolAllowedInMode(sm, 'plan', 'core', opts)).toBe(true);
    // 选项不放宽 ask，也不放宽 plan 的只读边界
    expect(isToolAllowedInMode(sm, 'ask', 'core', opts)).toBe(false);
    expect(isToolAllowedInMode(fakeTool('write_file', 'workspace_write'), 'plan', 'core', opts)).toBe(false);
    expect(isToolAllowedInMode(fakeTool('bash', 'destructive'), 'plan', 'core', opts)).toBe(false);
  });
});

describe('renderModePromptSection', () => {
  it('includes the mode label for every mode', () => {
    for (const m of ALL_MODES) {
      const s = renderModePromptSection(m);
      expect(s).toContain(MODE_INFO[m].label);
      expect(s.length).toBeGreaterThan(0);
    }
  });

  it('plan section explicitly marks read-only', () => {
    expect(renderModePromptSection('plan')).toMatch(/READ-ONLY/i);
  });

  it('plan section names switch_mode only when collaboration mode opens the direct return', () => {
    expect(renderModePromptSection('plan')).not.toContain('switch_mode');
    const s = renderModePromptSection('plan', { planReturnDirect: true });
    expect(s).toContain('switch_mode(target_mode_id="agent")');
    expect(s).toMatch(/do NOT ask the user to approve/i);
  });

  it('ask section explicitly marks read-only', () => {
    expect(renderModePromptSection('ask')).toMatch(/READ-ONLY/i);
  });

  it('agent section mentions switch_mode hint', () => {
    expect(renderModePromptSection('agent')).toContain('switch_mode');
  });

  it('debug section contains the 5-step troubleshooting loop', () => {
    const s = renderModePromptSection('debug');
    expect(s).toContain('Step 1');
    expect(s).toContain('REPRODUCE');
    expect(s).toContain('Step 2');
    expect(s).toContain('COLLECT EVIDENCE');
    expect(s).toContain('Step 3');
    expect(s).toContain('LOCATE ROOT CAUSE');
    expect(s).toContain('Step 4');
    expect(s).toContain('FIX');
    expect(s).toContain('Step 5');
    expect(s).toContain('VERIFY');
  });

  it('debug section forbids editing before seeing error output', () => {
    const s = renderModePromptSection('debug');
    expect(s).toMatch(/NEVER edit code before seeing the actual error output/i);
  });

  it('debug section mandates the verify step', () => {
    const s = renderModePromptSection('debug');
    expect(s).toMatch(/NEVER skip the VERIFY step/i);
  });
});

describe('ALL_MODES / MODE_INFO consistency', () => {
  it('MODE_INFO covers every mode with non-empty label/description', () => {
    for (const m of ALL_MODES) {
      const info = MODE_INFO[m as Mode];
      expect(info.id).toBe(m);
      expect(info.label.length).toBeGreaterThan(0);
      expect(info.description.length).toBeGreaterThan(0);
    }
  });
});
