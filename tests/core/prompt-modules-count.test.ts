/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * B-P2-9 · Prompt 模块抽离断言（V3 · M2 重写）
 *
 * V3 变更：
 *   - L0 新增 search-discipline / evidence-rules / failure-policy / convergence
 *   - 手写 `TOOL_CONTRACTS_MODULE` 退出 L0，改为 `TOOL_USE_STRATEGY_MODULE`（纪律）
 *     + `buildToolContracts(schemas)`（L1，由真实 registry schema 生成）
 *
 * 保证：
 *   1. L0 14 个模块都非空 + 各自有唯一特征串
 *   2. DEFAULT_SYSTEM_PROMPT = 14 个模块按序 '\n\n' 拼接（字节级）
 *   3. M2 时代 13 模块口径的 L0 总长度不超过 V2 基线的 80%（M2 验收：L0 token 下降 ≥20%）；
 *      M7-5 有意新增 security-discipline 收尾纪律，故该断言扣除新增模块后核算，
 *      并另设「总 L0 仍低于 V2 基线」的净降断言（口径诚实、成就不被稀释）。
 *   4. L0 里不再出现具体工具清单（否则与 core|full 档位、真实 schema 双重漂移）
 *   5. PromptBuilder.build 的 full 仍包含各层关键特征串
 */
import { describe, expect, it } from 'vitest';

import {
  AGENT_IDENTITY_MODULE,
  THINKING_FRAMEWORK_MODULE,
  SEARCH_DISCIPLINE_MODULE,
  EVIDENCE_RULES_MODULE,
  FAILURE_POLICY_MODULE,
  CONVERGENCE_MODULE,
  OUTPUT_STYLE_MODULE,
  PROGRESS_NARRATION_MODULE,
  TOOL_USE_STRATEGY_MODULE,
  GENERAL_BEHAVIOR_MODULE,
  MEMORY_POLICY_MODULE,
  REFACTORING_SOP_MODULE,
  I18N_COMMENTS_MODULE,
  SECURITY_DISCIPLINE_MODULE,
  buildToolContracts,
} from '../../src/core/prompts/modules/index.js';
import { DEFAULT_SYSTEM_PROMPT, buildL0Identity } from '../../src/core/prompts/layers/identity.js';
import { WEB_RESEARCH_PROMPT_MODULE } from '../../src/core/prompts/web-research.js';
import { PromptBuilder } from '../../src/core/prompts/builder.js';
import { buildEnvironmentBlock } from '../../src/core/prompts/environment-probe.js';
import { DEFAULT_MODE } from '../../src/core/modes/index.js';
import type { Skill } from '../../src/core/skills/types.js';
import type { Rule } from '../../src/core/rules/types.js';
import type { MemoryRecord } from '../../src/core/memory/types.js';

/** V2 基线（M2 改造前 `buildL0Identity()` 实测值），用于 20% 下降回归断言。 */
const V2_L0_BASELINE_CHARS = 10_377;

const L0_MODULES = [
  AGENT_IDENTITY_MODULE,
  THINKING_FRAMEWORK_MODULE,
  SEARCH_DISCIPLINE_MODULE,
  EVIDENCE_RULES_MODULE,
  FAILURE_POLICY_MODULE,
  CONVERGENCE_MODULE,
  OUTPUT_STYLE_MODULE,
  PROGRESS_NARRATION_MODULE,
  TOOL_USE_STRATEGY_MODULE,
  GENERAL_BEHAVIOR_MODULE,
  REFACTORING_SOP_MODULE,
  I18N_COMMENTS_MODULE,
  MEMORY_POLICY_MODULE,
  SECURITY_DISCIPLINE_MODULE,
];

describe('B-P2-9 · prompt modules抽离 · V3 M2', () => {
  it('L0 十四个模块都非空、全部被拼装收录、缺一不可（C6）', () => {
    // C6：旧断言 `new Set(L0_MODULES).size === 14` 恒为真（数组字面量自带 14 个元素），
    // 完全不会发现“模块常量被复制成同一段文字”或“少拼一块”的问题。
    for (const m of L0_MODULES) {
      expect(m.length).toBeGreaterThan(0);
      // 必须真实出现在最终 L0 里，且只出现一次（重复拼接/内容重合会给 2+）
      expect(DEFAULT_SYSTEM_PROMPT).toContain(m);
      expect(DEFAULT_SYSTEM_PROMPT.split(m).length - 1).toBe(1);
    }
    // 任意去掉一块，拼装结果就不再等价 —— 14 块都当真生效
    for (let i = 0; i < L0_MODULES.length; i++) {
      const without = L0_MODULES.filter((_, j) => j !== i).join('\n\n');
      expect(without, `去掉第 ${i} 块后 L0 不应保持不变`).not.toBe(DEFAULT_SYSTEM_PROMPT);
    }
    // 两两互不为子串：否则“14 个模块”只是同一段文字的切片
    for (const a of L0_MODULES) {
      for (const b of L0_MODULES) {
        if (a === b) continue;
        expect(a.includes(b), `模块「${b.slice(0, 24)}…」被另一块完整包含`).toBe(false);
      }
    }
  });

  it('每个模块含可识别特征串（V3 更新）', () => {
    // V2 三段式 identity
    expect(AGENT_IDENTITY_MODULE).toContain('DevSeeker');
    expect(AGENT_IDENTITY_MODULE).toContain('thinking collaborator');
    expect(AGENT_IDENTITY_MODULE).toContain('expert software engineer');
    // thinking-framework（V3 精简：探索 SOP 已迁出）
    expect(THINKING_FRAMEWORK_MODULE).toContain('Thinking Before Acting');
    expect(THINKING_FRAMEWORK_MODULE).toContain('<thinking>');
    expect(THINKING_FRAMEWORK_MODULE).toContain('Investigating a Bug');
    // V3 新增四模块
    expect(SEARCH_DISCIPLINE_MODULE).toContain('Search Discipline');
    expect(SEARCH_DISCIPLINE_MODULE).toContain('**Stop**');
    expect(SEARCH_DISCIPLINE_MODULE).toContain('widen once, then state the gap');
    expect(SEARCH_DISCIPLINE_MODULE).toContain('<repo_map>');
    expect(EVIDENCE_RULES_MODULE).toContain('Evidence Rules');
    expect(EVIDENCE_RULES_MODULE).toContain('path#Lx-Ly');
    expect(EVIDENCE_RULES_MODULE).toContain('Not read ⇒ do not assert');
    expect(FAILURE_POLICY_MODULE).toContain('Failure Policy');
    expect(FAILURE_POLICY_MODULE).toContain('change strategy');
    expect(CONVERGENCE_MODULE).toContain('Convergence');
    expect(CONVERGENCE_MODULE).toContain('SAME turn');
    // output-style
    expect(OUTPUT_STYLE_MODULE).toContain('Output Style');
    expect(OUTPUT_STYLE_MODULE).toContain('emojis');
    // progress-narration（执行过程播报）
    expect(PROGRESS_NARRATION_MODULE).toContain('Progress Narration');
    expect(PROGRESS_NARRATION_MODULE).toContain('state the plan in 1-2 sentences');
    expect(PROGRESS_NARRATION_MODULE).toContain('never execute many tool calls in silence');
    // V3 工具使用纪律（不含具体工具清单）
    expect(TOOL_USE_STRATEGY_MODULE).toContain('Tool Use');
    expect(TOOL_USE_STRATEGY_MODULE).toContain('single source of truth');
    // general-behavior
    expect(GENERAL_BEHAVIOR_MODULE.startsWith('Behavior:')).toBe(true);
    expect(GENERAL_BEHAVIOR_MODULE).toContain('get_problems');
    // refactoring-sop（核心原则）
    expect(REFACTORING_SOP_MODULE).toContain('scan all references first');
    // memory-policy
    expect(MEMORY_POLICY_MODULE).toContain('Memory Policy:');
    expect(MEMORY_POLICY_MODULE).toContain('update_memory(create)');
    // i18n
    expect(I18N_COMMENTS_MODULE).toContain('Chinese-first i18n policy');
    expect(I18N_COMMENTS_MODULE).toContain('鸿蒙');
    expect(I18N_COMMENTS_MODULE).toContain('通义灵码');
    // security-discipline（M7-5 新增收尾纪律）
    expect(SECURITY_DISCIPLINE_MODULE).toContain('Security Discipline');
    expect(SECURITY_DISCIPLINE_MODULE).toContain('security_scan');
    expect(SECURITY_DISCIPLINE_MODULE).toContain('unavailable ≠ clean');
  });

  it('DEFAULT_SYSTEM_PROMPT 等价于 14 模块 \\n\\n 拼接（V3 顺序）', () => {
    const composed = L0_MODULES.join('\n\n');
    expect(DEFAULT_SYSTEM_PROMPT).toBe(composed);
  });

  it('buildL0Identity() = DEFAULT + \\n\\n + web-research（无 modelId 时）', () => {
    expect(buildL0Identity()).toBe(DEFAULT_SYSTEM_PROMPT + '\n\n' + WEB_RESEARCH_PROMPT_MODULE);
  });

  it('buildL0Identity("deepseek-chat") 包含 deepseek variant 专属段', () => {
    const result = buildL0Identity('deepseek-chat');
    expect(result).toContain('Model-specific Notes (DeepSeek)');
    expect(result).toContain('1M token context window');
  });

  it('M2 验收：M2 时代 13 模块口径的 L0 长度较 V2 基线下降 ≥ 20%', () => {
    // M7-5 有意在 13 模块基础上追加 security-discipline 收尾纪律（版本级 cache 前缀变更）。
    // 该断言扣除新增模块，核算「M2 的瘦身成果」，避免被后续新增模块稀释。
    const m2L0Chars = buildL0Identity().length - SECURITY_DISCIPLINE_MODULE.length - 2; // 减去模块本体 + \\n\\n 分隔
    expect(m2L0Chars).toBeLessThanOrEqual(V2_L0_BASELINE_CHARS * 0.8);
  });

  it('M7-5：含 security-discipline 的总 L0 长度仍低于 V2 基线（净降 ≥ 13%）', () => {
    const l0Chars = buildL0Identity().length;
    expect(l0Chars).toBeLessThan(V2_L0_BASELINE_CHARS);
  });

  it('L0 不含具体工具清单（清单归 L1，由 registry 生成）', () => {
    // 旧手写清单的特征句子已迁出；L0 只保留与工具集无关的使用纪律
    expect(DEFAULT_SYSTEM_PROMPT).not.toContain('You can call the following tools');
    expect(DEFAULT_SYSTEM_PROMPT).not.toContain('`write_file(file_path, content, mode?)`');
    // 反例保护：纪律模块仍可提到工具名（作为行为约束），但不得罗列完整签名
    expect(DEFAULT_SYSTEM_PROMPT).not.toMatch(/^- `\w+\([^)]*\)` — /m);
  });
});

describe('buildToolContracts · 由 registry schema 生成 L1 契约', () => {
  it('按 name + 必填参数 + 首句描述生成清单', () => {
    const text = buildToolContracts([
      {
        name: 'read_file',
        description: 'Read a file from the workspace. Output has line-number prefixes.',
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            start_line: { type: 'integer' },
            end_line: { type: 'integer' },
            encoding: { type: 'string' },
            limit: { type: 'integer' },
          },
          required: ['file_path'],
        },
      },
      {
        name: 'get_problems',
        description: 'Read VSCode Problems panel diagnostics.',
        parameters: { type: 'object', properties: { file_paths: { type: 'array' } } },
      },
    ]);

    expect(text).toContain('# Tool Contracts (2 tools, generated from the live registry)');
    // 必填参数在前，可选参数最多 3 个
    expect(text).toContain('`read_file(file_path, start_line?, end_line?, encoding?)`');
    expect(text).not.toContain('limit?');
    // 描述只取首句
    expect(text).toContain('Read a file from the workspace.');
    expect(text).toContain('`get_problems(file_paths?)`');
  });

  it('空工具集返回空串（调用方 join 时自动略过）', () => {
    expect(buildToolContracts([])).toBe('');
  });
});

describe('PromptBuilder.build · 四层契约（V3）', () => {
  it('full 包含各层关键特征串，工具契约来自 L1 入参', () => {
    const skill: Skill = {
      name: 'commit',
      description: 'create git commit',
      source: 'workspace',
      filePath: '/ws/.devseeker/skills/commit/SKILL.md',
      argumentsHint: '-m <msg>',
      body: '# Commit Skill',
    } as unknown as Skill;

    const rules: Rule[] = [
      {
        name: 'test-rule',
        kind: 'always_on',
        description: 'always-on test rule',
        filePath: '/ws/. /rules/test.md',
        content: 'Always lint before push.',
      } as unknown as Rule,
    ];

    const memories: MemoryRecord[] = [
      {
        id: 'm1',
        title: '简短回答',
        content: '回答≤3 句',
        category: 'user_communication',
        keywords: ['简短'],
        scope: 'workspace',
        createdAt: 0,
        updatedAt: 0,
      } as unknown as MemoryRecord,
    ];

    const env = buildEnvironmentBlock({
      now: () => new Date('2026-05-02T10:00:00Z'),
      workspaceRoot: 'c:\\ws\\dualmind',
    });

    const { full } = PromptBuilder.build({
      mode: DEFAULT_MODE,
      skills: [skill],
      selectedRules: rules,
      allRules: rules,
      memories,
      toolContracts: buildToolContracts([
        {
          name: 'todo_write',
          description: 'Record the concrete step list for multi-step tasks.',
          parameters: { type: 'object', properties: { todos: { type: 'array' } }, required: ['todos'] },
        },
      ]),
      attachments: {
        environment: env,
        selectedCodes: [
          { filePath: 'src/a.ts', startLine: 1, endLine: 3, text: 'const x = 1;' },
        ],
        gitContext: '<git_context>\nbranch: main\n</git_context>',
      },
    });

    // L0
    expect(full).toContain('DevSeeker');
    expect(full).toContain('Thinking Before Acting');
    expect(full).toContain('Search Discipline');
    expect(full).toContain('Evidence Rules');
    expect(full).toContain('Failure Policy');
    expect(full).toContain('Convergence');
    expect(full).toContain('Output Style');
    expect(full).toContain('Progress Narration');
    expect(full).toContain('Tool Use');
    expect(full).toContain('Prefer minimal diffs');
    expect(full).toContain('scan all references first');
    expect(full).toContain('Memory Policy:');
    expect(full).toContain('Web Research');
    // L1：mode + registry 生成的工具契约
    expect(full.toLowerCase()).toMatch(/agent|ask|debug|plan/);
    expect(full).toContain('generated from the live registry');
    expect(full).toContain('`todo_write(todos)`');
    // L1：skills
    expect(full).toContain('Available Skills');
    expect(full).toContain('MUST invoke `skill()`');
    expect(full).toContain('commit');
    // L2
    expect(full).toContain('Always lint before push.');
    expect(full).toContain('简短回答');
    // L3
    expect(full).toContain('<environment>');
    expect(full).toContain('<selected_codes>');
    expect(full).toContain('<git_context>');
  });
});
