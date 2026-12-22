/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Memory 行为引导（Phase 5 Phase B Step 7）
 *
 * 在 `<memory_overview>` 块后追加引导文案。
 * 显式声明"实时写入的内容调用 search_memory 查看"。
 *
 * M4-A4 · 工具名对齐（D3 修复）：引导必须指向真实注册且落在 CORE_TOOLS 的工具
 * （读 `search_memory` / 写 `update_memory`），与 L0 `memory-policy` 一致；
 * 此前误写为不存在的 `memory_search`，且指向 core 档位下不可见的 `memory`。
 *
 * DESIGN-1.md §4.3 · ROADMAP.md 方案三 Phase B Step 7
 */

/** 每次注入的引导文案块 */
export const MEMORY_GUIDANCE_BLOCK = [
  '',
  '## Memory Usage Guide',
  '',
  'You have a persistent memory system. The overview above is a **frozen snapshot** taken when this session started.',
  '',
  '- To **read** real-time entries written in this session: call `search_memory`.',
  '- To **write** (add/replace/remove): call `update_memory`.',
  '- Memory is stored as JSONL under `.devseeker/memories.jsonl` (workspace) and `~/.devseeker/memories.jsonl` (global).',
  '- Call `search_memory` before writing to avoid duplicates.',
  '- A `<memory_tree>` block (if present) lists memory skeletons relevant to the',
  '  current task; call `search_memory(fetch)` with the exact title to load details.',
  '',
].join('\n');

/**
 * 构建完整的 memory system prompt 块（冻结快照 + 行为引导）。
 * 注入到 system prompt 的 L2（workspace context）之后。
 */
export function buildMemorySystemBlock(frozenBlock: string): string {
  if (!frozenBlock) return '';
  return `${frozenBlock}\n${MEMORY_GUIDANCE_BLOCK}`;
}
