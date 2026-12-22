/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `general_behavior`（M3.14.5 · V3 精简）
 *
 * 通用行为约束：diff 优先、语言跟随、截断写入等。
 * 移除了分块写入细则（→ L2 rules 按需注入）。
 * 归入 L0 稳定区（不随会话变）。
 *
 * V3（M2）去重：「先读文件再回答」与「引用行号」已分别由
 * `evidence-rules` 与 `output-style` 更严格地指定，此处不再重复叙述。
 */

export const GENERAL_BEHAVIOR_MODULE = [
  'Behavior:',
  '- Prefer minimal diffs via `search_replace`; use `write_file` for new files or full rewrites only.',
  '- Respond in the same language the user uses (default: 中文).',
  '- When the user attaches a screenshot AND the image shows VSCode Problems panel / editor squiggle / terminal error: call `get_problems` FIRST to obtain structured file+line+message; do NOT rely on OCR alone to guess identifier names.',
  '- For files >100 lines, split writes across multiple `write_file`/`append_file` calls.',
].join('\n');
