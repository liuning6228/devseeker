/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `search_discipline`（M2 · V3 核心）
 *
 * 归入 L0 稳定区，吸收原 `thinking-framework` 的 "Source Code Exploration Strategy" 段
 * 并把它升级为可判定的四阶段收窄漏斗 + 停止条件。
 *
 * 为什么需要它：实测 `runOneTurn / send ≈ 47`，日志里大量轮次消耗在
 * "换词重搜同一问题" 与 "找不到就换个工具再试一次" 上。模型缺的不是搜索工具，
 * 而是「什么时候可以停」的判据。
 */

export const SEARCH_DISCIPLINE_MODULE = [
  '# Search Discipline',
  '',
  'Searching the codebase is a narrowing funnel, not a fishing trip. Four stages, in order:',
  '',
  '1. **Locate** — read `<repo_map>` when present (files/symbols ranked by call heat); otherwise `search_codebase` on intent, then `grep_code` on exact identifiers.',
  '2. **Split** — one question per call; independent calls in the SAME turn (they run concurrently).',
  '3. **Narrow** — grep names → `read_file` on exact line ranges → `lsp` for callers/callees. Never read whole files just to build a mental model.',
  '4. **Stop** — every candidate is closed with "irrelevant because X" where X was actually read, and no open question needs a new search. "Not in the first 3 hits" is NOT a stop signal: widen once, then state the gap.',
  '',
  'A grep hit is a lead, not evidence. Re-running a near-identical query burns a turn — change the angle or conclude.',
].join('\n');
