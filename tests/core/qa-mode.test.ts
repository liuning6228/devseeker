/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  explainQaBlock,
  filterQaTools,
  isQaAllowed,
  isQaBlockedWriteTool,
  QA_ALLOWED_TOOLS,
  shouldBlockInQaMode,
} from '../../src/core/collab/qa-mode.js';

describe('问答模式白名单（FR-1.1）', () => {
  it('读文件与搜索允许', () => {
    for (const t of ['read_file', 'search_codebase', 'grep_code', 'get_repo_map']) {
      expect(isQaAllowed(t), t).toBe(true);
    }
  });

  it('LSP 查询允许', () => {
    for (const t of ['document_symbol', 'workspace_symbol', 'goto_definition', 'find_references', 'hover']) {
      expect(isQaAllowed(t), t).toBe(true);
    }
  });

  it('网络搜索允许（FR-1.1 R2）', () => {
    expect(isQaAllowed('search_web')).toBe(true);
    expect(isQaAllowed('fetch_content')).toBe(true);
  });

  it('写工具一律拒绝', () => {
    for (const t of ['write_file', 'append_file', 'search_replace', 'delete_file']) {
      expect(isQaAllowed(t), t).toBe(false);
      expect(shouldBlockInQaMode(t), t).toBe(true);
    }
  });

  it('终端执行拒绝', () => {
    expect(shouldBlockInQaMode('bash')).toBe(true);
  });

  it('子代理派生拒绝', () => {
    expect(shouldBlockInQaMode('agent')).toBe(true);
    expect(shouldBlockInQaMode('create_agent')).toBe(true);
  });

  it('P3 的已知缺口已补上：group_create / group_send 在 qa 下被拦', () => {
    expect(shouldBlockInQaMode('group_create')).toBe(true);
    expect(shouldBlockInQaMode('group_send')).toBe(true);
    expect(shouldBlockInQaMode('send_message')).toBe(true);
  });

  it('大小写与空白不敏感', () => {
    expect(isQaAllowed('READ_FILE')).toBe(true);
    expect(isQaAllowed('  read_file  ')).toBe(true);
    expect(shouldBlockInQaMode('Bash')).toBe(true);
  });

  it('未列出的工具默认拒绝（白名单语义）', () => {
    expect(shouldBlockInQaMode('some_future_tool')).toBe(true);
    expect(shouldBlockInQaMode('')).toBe(true);
  });

  it('白名单内没有重复项', () => {
    expect(new Set(QA_ALLOWED_TOOLS).size).toBe(QA_ALLOWED_TOOLS.length);
  });

  it('白名单全为小写', () => {
    for (const t of QA_ALLOWED_TOOLS) expect(t).toBe(t.toLowerCase());
  });
});

describe('filterQaTools', () => {
  it('保持原顺序，只留允许项', () => {
    const tools = [
      { name: 'read_file' },
      { name: 'write_file' },
      { name: 'search_web' },
      { name: 'bash' },
    ];
    expect(filterQaTools(tools).map((t) => t.name)).toEqual(['read_file', 'search_web']);
  });

  it('空输入返回空数组', () => {
    expect(filterQaTools([])).toEqual([]);
  });
});

describe('explainQaBlock（可解释的拒绝）', () => {
  it('允许的工具返回 null', () => {
    expect(explainQaBlock('read_file')).toBeNull();
  });

  it('写工具引导到专家模式', () => {
    const msg = explainQaBlock('write_file');
    expect(msg).toContain('专家模式');
    expect(msg).toContain('不修改工作区文件');
  });

  it('终端引导到专家模式', () => {
    expect(explainQaBlock('bash')).toContain('专家模式');
  });

  it('派生工具引导到团队模式', () => {
    const msg = explainQaBlock('create_agent');
    expect(msg).toContain('团队模式');
  });

  it('未知工具给通用拒绝', () => {
    expect(explainQaBlock('unknown_tool')).toContain('unknown_tool');
  });

  it('isQaBlockedWriteTool 只认写工具', () => {
    expect(isQaBlockedWriteTool('search_replace')).toBe(true);
    expect(isQaBlockedWriteTool('bash')).toBe(false);
    expect(isQaBlockedWriteTool('read_file')).toBe(false);
  });
});
