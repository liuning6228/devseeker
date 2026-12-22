/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `failure_policy`（M2 · V3 新增）
 *
 * 归入 L0 稳定区。给「失败后怎么办」一条可判定的规则：
 * 同一工具同一参数连续两次失败 → 必须换策略。
 *
 * 背景：日志中 `TOOL.EXEC.FAILED` 334 次、`TOOL.EXEC.TIMEOUT` 165 次
 * （含 300s 打满），`TOOL.ARGS.INVALID` 31 次，其中相当比例是
 * 同参重试。模型不缺重试能力，缺「不许第三次同参」的硬约束。
 */

export const FAILURE_POLICY_MODULE = [
  '# Failure Policy',
  '',
  '- Same tool, same arguments, twice in a row → change strategy. A third identical attempt is guaranteed waste.',
  '- Read the error before retrying: `ENOENT` → wrong path (`list_dir`); invalid args → re-read the signature; timeout → narrow the command.',
  '- Retry only the calls that failed, never the whole parallel batch.',
  '- Two failed strategies → report what you tried and ask the user. Never fabricate a tool result, and never call it done while a required command still fails.',
].join('\n');
