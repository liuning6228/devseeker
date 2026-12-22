/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-4 · 多根工作区入口（治 C5）白盒测试
 *
 * 全部走注入的 roots/folders，不依赖真实 vscode 宿主；路径用 node:path 构造保证跨平台。
 */

import { describe, it, expect } from 'vitest';
import { isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import {
  getWorkspaceRoots,
  getPrimaryRootPath,
  primaryRoot,
  isInsideRoot,
  isInsideAnyRoot,
  getRootForPath,
  toRootRelative,
  parseRootRelative,
  type WorkspaceRoot,
} from '../../src/core/workspace/roots.js';

const p = (...segs: string[]): string => resolvePath(join(...segs));

const mkRoots = (...names: string[]): WorkspaceRoot[] =>
  names.map((n) => ({ name: n.split(/[\\/]/).pop() as string, fsPath: resolvePath(n) }));

describe('roots.ts · getWorkspaceRoots / primary（M7-4）', () => {
  it('注入 folders 时映射为 {name, fsPath}，[0] 为主根', () => {
    const folders = [
      { name: 'alpha', uri: { fsPath: '/ws/alpha' } },
      { name: 'beta', uri: { fsPath: '/ws/beta' } },
    ];
    const roots = getWorkspaceRoots(folders);
    expect(roots).toEqual([
      { name: 'alpha', fsPath: '/ws/alpha' },
      { name: 'beta', fsPath: '/ws/beta' },
    ]);
    expect(primaryRoot(roots)?.name).toBe('alpha');
    expect(getPrimaryRootPath(folders)).toBe('/ws/alpha');
  });

  it('无 folder 时主根为 undefined（非工作区窗口）', () => {
    expect(getPrimaryRootPath([])).toBeUndefined();
    expect(primaryRoot([])).toBeUndefined();
  });
});

describe('roots.ts · isInsideRoot / isInsideAnyRoot（M7-4）', () => {
  const root = p('ws', 'alpha');
  it('根内文件与根自身都算命中', () => {
    expect(isInsideRoot(p('ws', 'alpha', 'src', 'a.ts'), root)).toBe(true);
    expect(isInsideRoot(root, root)).toBe(true);
  });

  it('兄弟同名前缀目录不误命中（/ws/alpha 不命中 /ws/alphas）', () => {
    expect(isInsideRoot(p('ws', 'alphas', 'x.ts'), root)).toBe(false);
  });

  it('根外路径判外部', () => {
    expect(isInsideRoot(p('elsewhere', 'x.ts'), root)).toBe(false);
  });

  it('isInsideAnyRoot 覆盖多根：任一命中即内部', () => {
    const roots = mkRoots(p('ws', 'alpha'), p('ws', 'beta'));
    expect(isInsideAnyRoot(p('ws', 'beta', 'y.ts'), roots)).toBe(true);
    expect(isInsideAnyRoot(p('ws', 'gamma', 'z.ts'), roots)).toBe(false);
  });

  it('尾部分隔符与根路径等价的归一：/ws/alpha/ 与 /ws/alpha 视为同根', () => {
    const withSlash = resolvePath(p('ws', 'alpha') + sep);
    expect(isInsideRoot(p('ws', 'alpha', 'a.ts'), withSlash)).toBe(true);
  });
});

describe('roots.ts · getRootForPath（M7-4 嵌套根取最深）', () => {
  it('父子根嵌套时子根优先', () => {
    const roots: WorkspaceRoot[] = [
      { name: 'monorepo', fsPath: p('ws', 'mono') },
      { name: 'app', fsPath: p('ws', 'mono', 'packages', 'app') },
    ];
    const hit = getRootForPath(p('ws', 'mono', 'packages', 'app', 'src', 'x.ts'), roots);
    expect(hit?.name).toBe('app');
  });

  it('仅父根覆盖的文件归父根；不在任何根内返回 undefined', () => {
    const roots: WorkspaceRoot[] = [
      { name: 'monorepo', fsPath: p('ws', 'mono') },
      { name: 'app', fsPath: p('ws', 'mono', 'packages', 'app') },
    ];
    expect(getRootForPath(p('ws', 'mono', 'README.md'), roots)?.name).toBe('monorepo');
    expect(getRootForPath(p('tmp', 'x.ts'), roots)).toBeUndefined();
  });
});

describe('roots.ts · toRootRelative / parseRootRelative（M7-4 跨根记法）', () => {
  const roots = mkRoots(p('ws', 'alpha'), p('ws', 'beta'));

  it('根内绝对路径 → root:<name>/<rel>（rel 用正斜杠）', () => {
    const token = toRootRelative(p('ws', 'beta', 'src', 'a.ts'), roots);
    expect(token).toBe('root:beta/src/a.ts');
    // 不应残留反斜杠
    expect(token).not.toContain('\\');
  });

  it('根路径自身 → root:<name>（无尾斜杠）', () => {
    expect(toRootRelative(p('ws', 'alpha'), roots)).toBe('root:alpha');
  });

  it('根外路径无法标注，返回 undefined', () => {
    expect(toRootRelative(p('elsewhere', 'x.ts'), roots)).toBeUndefined();
  });

  it('记法回解析为绝对路径，且 round-trip 稳定', () => {
    const abs = p('ws', 'beta', 'src', 'a.ts');
    const token = toRootRelative(abs, roots) as string;
    const back = parseRootRelative(token, roots);
    expect(back).toBeDefined();
    // 归一化后应相等（大小写按平台）
    expect(resolvePath(back as string)).toBe(resolvePath(abs));
  });

  it('未知根名 / 非 root: 前缀 / 纯根记法各自口径正确', () => {
    expect(parseRootRelative('root:gamma/x.ts', roots)).toBeUndefined();
    expect(parseRootRelative('ws/beta/x.ts', roots)).toBeUndefined();
    const base = parseRootRelative('root:alpha', roots);
    expect(base && isAbsolute(base)).toBe(true);
  });
});
