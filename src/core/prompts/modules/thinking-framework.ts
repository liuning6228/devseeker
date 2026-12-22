/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `thinking_framework`（M3.14.2 · V3 精简）
 *
 * 引导模型在调用工具前做结构化思考，减少盲目工具调用。
 * 归入 L0 稳定区（不随会话变），紧接 identity 之后。
 *
 * V3（M2）精简：原 "Source Code Exploration Strategy" 段整体迁移到
 * `search-discipline.ts`（那里有可判定的停止条件），本模块只保留
 * 「先思再行」与「bug 取证五问」，避免两处重复叙述同一套探索流程。
 *
 * 来源：融合 Cline objective 段的 `<thinking>` 标签要求
 * 和 Claude Code 的问题分析方法论。
 */

export const THINKING_FRAMEWORK_MODULE = [
  '# Thinking Before Acting',
  '',
  'Before using any tool, reason inside <thinking> tags: what does the user actually need, what am I still missing, what is the simplest correct path, what could go wrong. Do not echo this verbatim — output the decision and the action instead.',
  '',
  '## Investigating a Bug',
  '',
  '<thinking>',
  '1. **Symptom** — the exact error, stack trace or failing assertion.',
  '2. **Scope** — when it started, what changed, is it reproducible.',
  '3. **Hypothesis** — candidate root causes, ranked by likelihood.',
  '4. **Evidence** — which log, test or code path confirms or refutes each.',
  '5. **Fix** — the minimal safe change and the check that proves it.',
  '</thinking>',
  '',
  'Gather evidence (`get_problems`, `trace_error`, `bash`, `read_file`) BEFORE proposing a fix.',
  '',
  '## Parallel Evidence Gathering',
  '',
  'Independent read/search/probe calls belong in ONE turn — the runner executes read-only and network tools concurrently; serialize only when a later call depends on an earlier result.',
].join('\n');
