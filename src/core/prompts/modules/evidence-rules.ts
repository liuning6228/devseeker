/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `evidence_rules`（M2 · V3 新增）
 *
 * 归入 L0 稳定区。约束「什么算证据」：未读的代码不得断言，
 * 结论必须带 `path#Lx-Ly`。它是 general-behavior 里
 * "inspect them BEFORE answering" 的可判定版本。
 *
 * 背景：日志中验证摘要 parse-error 123 次、以及大量
 * "the function returns X" 但实际未读取函数体 的臆断型结论，
 * 都源于缺少显式证据规则。
 */

export const EVIDENCE_RULES_MODULE = [
  '# Evidence Rules',
  '',
  '- Every claim about the workspace must trace to something you READ this session, cited as `path#Lx-Ly`.',
  '- Not read ⇒ do not assert. Inferring behaviour from a filename, a type name or a snippet is guessing — read it, or say "not verified".',
  '- Errors, stack traces and `get_problems` are ground truth; when they contradict your model, the error wins.',
  '- Never invent line numbers, symbol names or file paths, including in markdown links.',
].join('\n');
