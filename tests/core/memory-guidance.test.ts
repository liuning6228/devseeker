/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Memory 引导工具名对齐单测（M4-A4 · D3）
 *
 * 断言：引导只引用真实存在且落在 CORE_TOOLS 的工具（search_memory / update_memory），
 * 不再出现不存在的 memory_search，且引用的工具名在 core 档位过滤后仍可调用。
 */

import { describe, it, expect } from 'vitest';
import {
  MEMORY_GUIDANCE_BLOCK,
  buildMemorySystemBlock,
} from '../../src/core/prompts/modules/memory-guidance.js';
import { CORE_TOOLS } from '../../src/core/modes/index.js';

describe('memory-guidance · 工具名对齐（D3）', () => {
  it('读用 search_memory、写用 update_memory', () => {
    expect(MEMORY_GUIDANCE_BLOCK).toContain('search_memory');
    expect(MEMORY_GUIDANCE_BLOCK).toContain('update_memory');
  });

  it('不再出现不存在的 memory_search', () => {
    expect(MEMORY_GUIDANCE_BLOCK).not.toContain('memory_search');
  });

  it('存储路径与实际 JSONL 口径一致（`.devseeker/memories.jsonl`）', () => {
    expect(MEMORY_GUIDANCE_BLOCK).toContain('`.devseeker/memories.jsonl`');
    expect(MEMORY_GUIDANCE_BLOCK).not.toContain('stored as markdown files');
  });

  it('引用的工具名均落在 CORE_TOOLS（core 档位可调用）', () => {
    // 抽取所有 `tool_name` / `tool_name(arg)` 形式的反引号标识符，
    // 排除含路径分隔符的内容（如 `.devseeker/memories/`）。
    const refs = new Set<string>();
    const re = /`([a-z][a-z0-9_]+)(?:\([^)]*\))?`/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(MEMORY_GUIDANCE_BLOCK)) !== null) {
      refs.add(m[1]);
    }
    expect(refs.size).toBeGreaterThan(0);
    for (const tool of refs) {
      expect(CORE_TOOLS.has(tool), `引导引用的 ${tool} 不在 CORE_TOOLS`).toBe(true);
    }
    // 关键读写工具必须被命中
    expect(refs.has('search_memory')).toBe(true);
    expect(refs.has('update_memory')).toBe(true);
  });

  it('buildMemorySystemBlock 拼装冻结快照 + 引导；空快照返回空串', () => {
    expect(buildMemorySystemBlock('')).toBe('');
    const block = buildMemorySystemBlock('## Frozen');
    expect(block).toContain('## Frozen');
    expect(block).toContain('search_memory');
  });
});
