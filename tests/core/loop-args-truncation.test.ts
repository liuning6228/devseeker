/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * truncateArgsRawForHistory 单测
 *
 * 背景（2026-09-29 实证）：write_file/append_file 的大 content 在会话历史中
 * 被整体移除，并用 _truncated 标记替代。旧实现用 `_truncated: true`，
 * 导致 LLM 把 {"file_path":"...","_truncated":true} 误读为「成功模板」
 * （因紧随其后的工具结果显示成功），进而生成无 content 的调用 → TOOL.ARGS.INVALID。
 *
 * 覆盖：
 * 1. 大 content 被移除，_truncated 为自解释字符串（不得为 true）
 * 2. 小参数原样返回（字节级恒等）
 * 3. bash command 截断保留前段参考 + 提示禁止照抄
 * 4. 非法 JSON 原样返回
 */

import { describe, it, expect } from 'vitest';
import { truncateArgsRawForHistory } from '../../src/core/task/loop.js';

describe('truncateArgsRawForHistory', () => {
  it('removes large write_file content and leaves self-explanatory string marker', () => {
    const content = 'A'.repeat(12_000);
    const raw = JSON.stringify({ file_path: 'docs/a.md', content });
    const out = truncateArgsRawForHistory(raw, 'write_file');
    const parsed = JSON.parse(out) as Record<string, unknown>;

    expect(parsed.file_path).toBe('docs/a.md');
    expect(parsed.content).toBeUndefined();
    // 关键回归点：不能用 boolean true（会被 LLM 误读为参数模板）
    expect(parsed._truncated).not.toBe(true);
    expect(typeof parsed._truncated).toBe('string');
    expect(parsed._truncated).toContain('完整 content');
    expect(parsed._truncated).toContain('禁止复制');
  });

  it('leaves small args untouched (byte-identical)', () => {
    const raw = JSON.stringify({ file_path: 'a.ts', content: 'small' });
    expect(truncateArgsRawForHistory(raw, 'write_file')).toBe(raw);
  });

  it('truncates large bash command with reference note and anti-copy hint', () => {
    const command = 'echo ' + 'x'.repeat(11_000);
    const raw = JSON.stringify({ command });
    const out = truncateArgsRawForHistory(raw, 'bash');
    const parsed = JSON.parse(out) as Record<string, unknown>;

    expect(String(parsed.command)).toContain('[截断，原始');
    expect(typeof parsed._truncated).toBe('string');
    expect(parsed._truncated).toContain('禁止');
  });

  it('returns invalid JSON as-is', () => {
    // 未闭合的 JSON（超过 10KB 阈值，确保进入 parse 失败路径）
    const raw = '{"file_path": "a.md", "content": "' + 'x'.repeat(20_000);
    expect(truncateArgsRawForHistory(raw, 'write_file')).toBe(raw);
  });
});
