/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-A1 白盒回归 · 提示词里点名要用的工具，必须是「真的可选」的。
 *
 * 缺陷复现（修复前必失败）：
 * - L0 `web-research` 模块教模型 `search_web` → `fetch_content` → `read_url` 三段式，
 *   但 core 档位（产品默认）只暴露前两个之外的……实际一个都没暴露，
 *   模型照提示词调用会直接被档位过滤掉，白丢一轮（模型只能说“我无法联网”）。
 * - `fetch_rules` 由 L2 的 model_decision 索引明确指示调用，同样不在 core 档位。
 *
 * 断言策略：从真实 `PromptBuilder.build()` 产出的四层文本里抽出「反引号工具名」，
 * 逐个过 `isToolAllowedInMode(tool, 'agent', 'core')`。只要提示词新增了一个
 * 档位里没有的工具名，本用例就会失败，从而把“提示词与档位漂移”挡在合入前。
 */

import { describe, it, expect } from 'vitest';
import { PromptBuilder } from '../../src/core/prompts/builder.js';
import { CORE_TOOLS, isToolAllowedInMode } from '../../src/core/modes/index.js';
import type { Rule } from '../../src/core/rules/types.js';
import type { Skill } from '../../src/core/skills/types.js';

/** core 之外仍可在某些模式下出现的工具（由 mode 白名单而非档位放行） */
const MODE_ONLY_TOOLS = new Set<string>([
  'create_plan',
  'update_plan',
  'switch_mode',
  'ask_user_question',
  'Agent',
]);

/**
 * 被反引号包住但**不是工具**的标识符（参数名 / 记忆分类 / 记忆动作）。
 * 新增条目必须说明理由，避免把真正的工具名误豁免。
 */
const NON_TOOL_IDENTIFIERS = new Set<string>([
  'feat', // 提交规范示例 `feat(scope): ...`，不是工具
  'timeout_ms', // bash 工具的参数
  'start_line', // read_file 的参数
  'end_line', // read_file 的参数
  'is_background', // bash 工具的参数
  'common_pitfalls_experience', // update_memory 的记忆分类
  'target_mode_id', // switch_mode 的参数
  'skill_experience', // update_memory 的记忆分类
  'task_summary_experience', // update_memory 的记忆分类
]);

function buildPrompt(mode: 'agent' | 'plan' | 'debug' | 'ask'): string {
  const decisionRule: Rule = {
    name: 'demo-model-decision',
    kind: 'model_decision',
    description: 'demo',
    globs: [],
    priority: 0,
    content: 'demo body',
    filePath: '/tmp/demo-rule.md',
    source: 'workspace',
  };
  const alwaysRule: Rule = { ...decisionRule, name: 'demo-always', kind: 'always_on' };
  const skill: Skill = {
    name: 'demo-skill',
    description: 'demo skill',
    content: 'body',
    filePath: '/tmp/demo-skill/SKILL.md',
  };
  const p = PromptBuilder.build({
    mode,
    skills: [skill],
    selectedRules: [alwaysRule],
    allRules: [alwaysRule, decisionRule],
    memories: [],
  });
  return [p.L0, p.L1, p.L2, p.L3].join('\n\n');
}

/** 抽取提示词中「被反引号包裹、形态像工具名」的标识符 */
export function extractBacktickedToolNames(text: string): Set<string> {
  const out = new Set<string>();
  // 形态 1：`read_file(...)` — 带调用括号
  for (const m of text.matchAll(/`([a-z][a-z0-9_]*)\(/g)) out.add(m[1]!);
  // 形态 2：`todo_write` — 不带括号但含下划线（本仓库工具名一律 snake_case）
  for (const m of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) out.add(m[1]!);
  // 形态 3：`Agent(...)` — 唯一的大写工具名
  for (const m of text.matchAll(/`(Agent)\(/g)) out.add(m[1]!);
  return out;
}

/** 桩工具：只带档位/模式判定需要的字段 */
function stubTool(
  name: string,
  safetyLevel: 'read_only' | 'workspace_write' = 'read_only',
  interactive = false,
) {
  return { name, safetyLevel, interactive };
}

/** 按真实工具的 interactive 标记重建桩：ask_user_question 是交互类 */
function realTool(name: string) {
  return stubTool(name, 'read_only', name === 'ask_user_question');
}

describe('M5-A1 · 提示词工具名与工具档位一致', () => {
  it('L0 联网模块点名的三个工具都在 core 档位（修复前 fetch 侧全部缺失）', () => {
    const l0 = buildPrompt('agent');
    expect(l0).toContain('`search_web`');
    expect(l0).toContain('`fetch_content`');
    expect(l0).toContain('`read_url`');
    for (const name of ['search_web', 'fetch_content', 'read_url']) {
      expect(CORE_TOOLS.has(name), `${name} 必须在 CORE_TOOLS 中`).toBe(true);
    }
  });

  it('agent 模式提示词里出现的每个工具名，都能在 core 档位下被选中', () => {
    const text = buildPrompt('agent');
    const mentioned = [...extractBacktickedToolNames(text)].filter(
      (n) => !NON_TOOL_IDENTIFIERS.has(n),
    );
    // 防止抽取逻辑被改坏后用例静默通过
    expect(mentioned.length).toBeGreaterThan(10);

    const blocked = mentioned.filter(
      (name) => !isToolAllowedInMode(realTool(name), 'agent', 'core'),
    );
    expect(blocked, `以下工具被提示词点名但 core/agent 不可选：${blocked.join(', ')}`).toEqual([]);
  });

  it('提示词点名的工具名必须属于「档位工具」或「模式专属工具」，不允许拼错', () => {
    const text = buildPrompt('agent');
    const unknown = [...extractBacktickedToolNames(text)].filter(
      (n) => !NON_TOOL_IDENTIFIERS.has(n) && !CORE_TOOLS.has(n) && !MODE_ONLY_TOOLS.has(n),
    );
    expect(unknown, `疑似拼错的工具名：${unknown.join(', ')}`).toEqual([]);
  });

  it('L2 的 model_decision 索引要求调 fetch_rules，该工具必须在 core 档位', () => {
    const text = buildPrompt('agent');
    expect(text).toContain('`fetch_rules(rule_names=[');
    expect(CORE_TOOLS.has('fetch_rules')).toBe(true);
  });

  it('core 档位自身形态约束：数量受控、无重复、命名合规', () => {
    // 上限用于防止“把全量工具又塞回 core”，下限用于防止误删到无法完成读改写闭环
    // 2026-12-20 · 团队调度/任务板工具拆出到 TEAM_SCHEDULE_TOOLS，按协作模式动态暴露
    expect(CORE_TOOLS.size).toBeGreaterThanOrEqual(17);
    expect(CORE_TOOLS.size).toBeLessThanOrEqual(32);
    for (const name of CORE_TOOLS) {
      expect(name, `工具名应保持 snake_case 或 Agent`).toMatch(/^(Agent|[a-z][a-z0-9_]*)$/);
    }
    // 读-改-验闭环的最小必需集
    for (const required of ['read_file', 'search_replace', 'bash', 'get_problems', 'todo_write']) {
      expect(CORE_TOOLS.has(required), `${required} 是闭环必需工具`).toBe(true);
    }
  });

  it('模式专属工具的模式边界：switch_mode 仅 agent/debug；create_plan 仅 plan；ask 不放行交互工具', () => {
    expect(isToolAllowedInMode(stubTool('switch_mode'), 'agent', 'core')).toBe(true);
    expect(isToolAllowedInMode(stubTool('switch_mode'), 'debug', 'core')).toBe(true);
    expect(isToolAllowedInMode(stubTool('switch_mode'), 'plan', 'core')).toBe(false);
    expect(isToolAllowedInMode(stubTool('switch_mode'), 'ask', 'core')).toBe(false);

    // create_plan 是 workspace_write，靠 PLAN_EXTRA 白名单才能在只读的 plan 模式放行
    expect(isToolAllowedInMode(stubTool('create_plan', 'workspace_write'), 'plan', 'core')).toBe(true);
    expect(isToolAllowedInMode(stubTool('create_plan', 'workspace_write'), 'ask', 'core')).toBe(false);
    expect(isToolAllowedInMode(stubTool('create_plan', 'workspace_write'), 'agent', 'core')).toBe(false);

    const interactive = stubTool('ask_user_question', 'read_only', true);
    expect(isToolAllowedInMode(interactive, 'agent', 'core')).toBe(true);
    expect(isToolAllowedInMode(interactive, 'plan', 'core')).toBe(true);
    expect(isToolAllowedInMode(interactive, 'ask', 'core')).toBe(false);
  });
});
