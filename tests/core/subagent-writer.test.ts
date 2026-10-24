/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M3-H · 可写子代理（Implement）边界单测
 *
 * 覆盖：
 *   - `writer` toolset 确实包含编辑类工具
 *   - `isDelegateBlockedFor` 只对 Implement 放行编辑工具，其余类型与
 *     派生 / 主会话状态工具对所有类型仍硬禁
 *   - 内置定义：Implement 存在、超时 600s、白名单不含派生/交互工具
 *   - 只读类型的白名单未因本次改动放松
 */

import { describe, it, expect } from 'vitest';
import {
  TOOLSETS,
  WRITER_SUBAGENT_TYPES,
  isWriterSubagentType,
  ALL_BUILTIN_SUBAGENT_TYPES,
} from '../../src/core/subagent/types.js';
import { isDelegateBlockedFor } from '../../src/core/subagent/toolset-resolver.js';
import {
  getSubagentDefinition,
  createBuiltinSubagentRegistry,
  IMPLEMENT_DEFINITION,
} from '../../src/core/subagent/definitions.js';

describe('writer toolset', () => {
  it('包含全部编辑类工具与只读检索工具', () => {
    const tools = new Set(TOOLSETS.writer);
    expect(tools.has('search_replace')).toBe(true);
    expect(tools.has('write_file')).toBe(true);
    expect(tools.has('append_file')).toBe(true);
    expect(tools.has('delete_file')).toBe(true);
    expect(tools.has('read_file')).toBe(true);
    expect(tools.has('lsp')).toBe(true);
  });

  it('不含派生工具与主会话状态工具', () => {
    const tools = new Set(TOOLSETS.writer);
    expect(tools.has('Agent')).toBe(false);
    expect(tools.has('todo_write')).toBe(false);
  });
});

describe('isDelegateBlockedFor · 按类型放行写工具', () => {
  it('Implement 可取回编辑工具（大小写不敏感）', () => {
    expect(isDelegateBlockedFor('Implement', 'write_file')).toBe(false);
    expect(isDelegateBlockedFor('implement', 'search_replace')).toBe(false);
    expect(isDelegateBlockedFor(' IMPLEMENT ', 'delete_file')).toBe(false);
  });

  it('其余类型仍硬禁编辑工具', () => {
    for (const type of ['Verify', 'Debug', 'Research', 'Browser', 'Guide', 'explore', 'custom-agent']) {
      expect(isDelegateBlockedFor(type, 'write_file'), `${type} should be blocked`).toBe(true);
      expect(isDelegateBlockedFor(type, 'search_replace'), `${type} should be blocked`).toBe(true);
    }
  });

  it('派生 / 交互 / 主会话状态工具对所有类型（含 Implement）仍硬禁', () => {
    for (const name of ['Agent', 'create_agent', 'send_message', 'ask_user_question', 'skill', 'todo_write', 'switch_mode']) {
      expect(isDelegateBlockedFor('Implement', name), `${name} should stay blocked`).toBe(true);
    }
  });

  it('只读工具对所有类型都放行（黑名单语义未变）', () => {
    expect(isDelegateBlockedFor('Verify', 'read_file')).toBe(false);
    expect(isDelegateBlockedFor('Implement', 'read_file')).toBe(false);
  });
});

describe('Implement 内置定义', () => {
  it('已注册且大小写不敏感解析', () => {
    expect(getSubagentDefinition('Implement')).toBe(IMPLEMENT_DEFINITION);
    expect(getSubagentDefinition('implement')).toBe(IMPLEMENT_DEFINITION);
    expect(ALL_BUILTIN_SUBAGENT_TYPES).toContain('Implement');
    expect(WRITER_SUBAGENT_TYPES).toContain('Implement');
    expect(isWriterSubagentType('Implement')).toBe(true);
    expect(isWriterSubagentType('Verify')).toBe(false);
  });

  it('超时 600s（长任务不被 120s 默认值杀死）', () => {
    expect(IMPLEMENT_DEFINITION.timeoutMs).toBe(600_000);
    expect(IMPLEMENT_DEFINITION.maxTurns).toBeGreaterThanOrEqual(20);
  });

  it('白名单含写工具但不含派生/交互工具', () => {
    const tools = IMPLEMENT_DEFINITION.allowedTools;
    expect(tools.has('write_file')).toBe(true);
    expect(tools.has('search_replace')).toBe(true);
    expect(tools.has('Agent')).toBe(false);
    expect(tools.has('ask_user_question')).toBe(false);
    expect(tools.has('todo_write')).toBe(false);
  });

  it('registry.list() 含 Implement', () => {
    const types = createBuiltinSubagentRegistry().list().map((d) => d.type);
    expect(types).toContain('Implement');
  });

  it('只读类型的白名单未被放松', () => {
    for (const type of ['Browser', 'Research', 'Guide', 'Verify', 'Vision']) {
      const def = getSubagentDefinition(type);
      expect(def, type).toBeDefined();
      expect(def!.allowedTools.has('write_file'), `${type} must not get write_file`).toBe(false);
      expect(def!.allowedTools.has('search_replace'), `${type} must not get search_replace`).toBe(false);
    }
  });
});
