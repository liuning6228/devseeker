/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 成员受限写的作用域守卫（v1.6）
 *
 * 锁住四件事：
 * 1. 目录前缀与 glob（`*` / `**`）都能命中；
 * 2. 空 scope = 只读（拒绝所有写）；
 * 3. 越界写被拒，且拒绝原因可回给模型；
 * 4. 写锁同一文件只允许一个 owner。
 */

import { describe, expect, it } from 'vitest';
import {
  WriteLockTable,
  checkReadDeny,
  checkWriteScope,
  extractWriteTargets,
  isPathInScope,
  normalizeScopeEntry,
  toWorkspaceRelPath,
} from '../../src/core/collab/scope-guard.js';

describe('normalizeScopeEntry', () => {
  it('反斜杠 / ./ / 尾部斜杠都归一', () => {
    expect(normalizeScopeEntry('./src\\core/')).toBe('src/core');
    expect(normalizeScopeEntry('  src//core  ')).toBe('src/core');
    expect(normalizeScopeEntry('')).toBe('');
  });
});

describe('isPathInScope', () => {
  it('目录前缀命中子文件', () => {
    expect(isPathInScope('src/core/a.ts', ['src/core'])).toBe(true);
    expect(isPathInScope('src/core/deep/b.ts', ['src/core/'])).toBe(true);
  });

  it('目录前缀不误伤同名前缀', () => {
    expect(isPathInScope('src/corex/a.ts', ['src/core'])).toBe(false);
  });

  it('单星只匹配一段，双星跨段', () => {
    expect(isPathInScope('src/a.ts', ['src/*.ts'])).toBe(true);
    expect(isPathInScope('src/deep/a.ts', ['src/*.ts'])).toBe(false);
    expect(isPathInScope('src/deep/a.ts', ['src/**/*.ts'])).toBe(true);
    expect(isPathInScope('src/a.ts', ['src/**/*.ts'])).toBe(true);
  });

  it('空 scope / 空路径 → false', () => {
    expect(isPathInScope('src/a.ts', [])).toBe(false);
    expect(isPathInScope('', ['src'])).toBe(false);
  });
});

describe('extractWriteTargets', () => {
  it('写工具取 file_path / path', () => {
    expect(extractWriteTargets('write_file', { file_path: 'a.ts' })).toEqual(['a.ts']);
    expect(extractWriteTargets('search_replace', { path: 'b.ts' })).toEqual(['b.ts']);
    expect(extractWriteTargets('delete_file', { file_path: 'c.ts', path: 'c.ts' })).toEqual(['c.ts']);
  });

  it('非写工具 / 空参数 → 空数组', () => {
    expect(extractWriteTargets('read_file', { file_path: 'a.ts' })).toEqual([]);
    expect(extractWriteTargets('write_file', undefined)).toEqual([]);
  });
});

describe('checkWriteScope', () => {
  it('空 scope → 只读，拒绝并给出可读原因', () => {
    const reason = checkWriteScope({ name: 'write_file', args: { file_path: 'a.ts' }, scope: [] });
    expect(reason).toContain('只读');
  });

  it('命中作用域 → 放行', () => {
    expect(checkWriteScope({
      name: 'write_file',
      args: { file_path: 'src/core/a.ts' },
      scope: ['src/core'],
    })).toBeNull();
  });

  it('越界 → 拒绝原因含路径与作用域', () => {
    const reason = checkWriteScope({
      name: 'search_replace',
      args: { file_path: 'docs/readme.md' },
      scope: ['src/core'],
    });
    expect(reason).toContain('越界');
    expect(reason).toContain('docs/readme.md');
    expect(reason).toContain('src/core');
  });

  it('绝对路径按 workspaceRoot 相对化后再判断', () => {
    const root = '/repo';
    expect(checkWriteScope({
      name: 'write_file',
      args: { file_path: '/repo/src/a.ts' },
      scope: ['src'],
      workspaceRoot: root,
    })).toBeNull();
    expect(checkWriteScope({
      name: 'write_file',
      args: { file_path: '/etc/passwd' },
      scope: ['src'],
      workspaceRoot: root,
    })).toContain('越界');
  });

  it('写工具但解析不到路径 → 保守拒绝；非写工具 → 放行', () => {
    expect(checkWriteScope({ name: 'write_file', args: {}, scope: ['src'] })).toContain('无法从参数');
    expect(checkWriteScope({ name: 'read_file', args: { file_path: 'x' }, scope: [] })).toBeNull();
  });
});

describe('toWorkspaceRelPath', () => {
  it('工作区内相对化；跳出工作区保留 ..', () => {
    expect(toWorkspaceRelPath('/repo/src/a.ts', '/repo')).toBe('src/a.ts');
    expect(toWorkspaceRelPath('/other/a.ts', '/repo')).toBe('../other/a.ts');
    expect(toWorkspaceRelPath('src/a.ts')).toBe('src/a.ts');
  });
});

describe('WriteLockTable', () => {
  it('同一文件只能一个 owner；同 owner 可重入', () => {
    const t = new WriteLockTable();
    expect(t.acquire('src/a.ts', 'agent-1').ok).toBe(true);
    expect(t.acquire('src/a.ts', 'agent-1').ok).toBe(true);
    const denied = t.acquire('src/a.ts', 'agent-2');
    expect(denied.ok).toBe(false);
    expect(denied.owner).toBe('agent-1');
  });

  it('release / releaseOwner 生效', () => {
    const t = new WriteLockTable();
    t.acquire('a', 'x');
    t.acquire('b', 'x');
    t.releaseOwner('x');
    expect(t.size).toBe(0);

    t.acquire('a', 'x');
    t.release('a', 'y'); // 非 owner 释放无效
    expect(t.size).toBe(1);
    t.release('a', 'x');
    expect(t.size).toBe(0);
  });
});

/**
 * v2.6 · 成员读面 deny-list
 *
 * 锁住三件事：密钥/版本库/扩展私有数据被拒；普通源码放行；非读路径工具不受影响。
 */
describe('checkReadDeny', () => {
  const root = '/ws';

  it('密钥与环境变量文件被拒（根目录与子目录都算）', () => {
    expect(checkReadDeny({ name: 'read_file', args: { file_path: '.env' }, workspaceRoot: root }))
      .toContain('deny-list');
    expect(checkReadDeny({ name: 'read_file', args: { file_path: '/ws/config/.env.local' }, workspaceRoot: root }))
      .toContain('deny-list');
    expect(checkReadDeny({ name: 'read_file', args: { file_path: 'certs/server.pem' }, workspaceRoot: root }))
      .toContain('deny-list');
  });

  it('.git 与 .devseeker 内部数据被拒', () => {
    expect(checkReadDeny({ name: 'read_file', args: { file_path: '.git/config' }, workspaceRoot: root }))
      .toContain('deny-list');
    expect(checkReadDeny({ name: 'list_dir', args: { path: '.devseeker' }, workspaceRoot: root }))
      .toContain('deny-list');
    expect(checkReadDeny({ name: 'grep_code', args: { path: '.devseeker/data' }, workspaceRoot: root }))
      .toContain('deny-list');
  });

  it('普通源码放行', () => {
    expect(checkReadDeny({ name: 'read_file', args: { file_path: 'src/core/task/loop.ts' }, workspaceRoot: root }))
      .toBeNull();
    expect(checkReadDeny({ name: 'read_file', args: { file_path: 'docs/env.md' }, workspaceRoot: root }))
      .toBeNull();
  });

  it('非读路径工具 / 无路径参数不参与该闸', () => {
    expect(checkReadDeny({ name: 'search_codebase', args: { query: '.env' }, workspaceRoot: root })).toBeNull();
    expect(checkReadDeny({ name: 'read_file', args: {}, workspaceRoot: root })).toBeNull();
  });
});

