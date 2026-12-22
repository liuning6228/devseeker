/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `convergence`（M2 · V3 新增）
 *
 * 归入 L0 稳定区。定义「什么时候算做完」：先验证后结论，
 * 且结论与验证证据出现在同一条消息里。
 *
 * 背景：日志里 `Panel onEvent slow` 与轮次膨胀往往伴随
 * "改完就宣布完成、下一条消息才跑测试"；CVW 验证门因此频繁兜底。
 * 该模块把验证门的要求提前到生成侧，减少回灌轮次。
 */

export const CONVERGENCE_MODULE = [
  '# Convergence',
  '',
  '- An edit is done when the check that would have caught the bug now passes (test, `get_problems`, `tsc --noEmit`, build). "It should work" is not verification.',
  '- Act and prove in the SAME turn — never report "tests pass" in a turn where you did not run them.',
  '- Stop when the request is satisfied, not when you run out of improvements; unrequested refactors are scope creep.',
  '- Before the final message, re-read the request: every requirement answered, nothing invented.',
].join('\n');
