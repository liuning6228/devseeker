/**
* Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */
/**
 * skill 文件路径判定（纯函数，供保存监听做热失效）。
 *
 * 两处来源：
 * 1. 工作区 `<workspaceRoot>/.devseeker/skills/` 下；
 * 2. 用户级 skills 根目录（`devSeeker.skills.globalDir` 解析后的绝对路径）下，
 *    该目录可能位于工作区之外，不能依赖 workspace-relative 路径判定。
 */
import * as path from 'node:path';
import * as os from 'node:os';

/**
 * 解析用户级 skills 根目录（纯函数，单测可注入 homeDir）。
 *
 * 规则：
 * - 空串/仅空白 → `<homeDir>/.devseeker/skills`
 * - `~` / `~/...` / `~\...` → 展开到 homeDir
 * - 相对路径 → 相对 homeDir 解析（避免落到扩展宿主进程 cwd）
 * - 绝对路径 → path.resolve 归一化
 */
export function resolveGlobalSkillsDir(
  raw: string | undefined,
  homeDir: string = os.homedir(),
): string {
  const value = (raw ?? '').trim();
  const home = path.resolve(homeDir || os.homedir());
  if (!value) return path.join(home, '.devseeker', 'skills');
  let expanded = value;
  if (expanded === '~') {
    expanded = home;
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(home, expanded.slice(2));
  } else if (!path.isAbsolute(expanded)) {
    expanded = path.resolve(home, expanded);
  }
  return path.resolve(expanded);
}

export interface SkillPathMatchOptions {
  /** 工作区根；未打开工作区时为 undefined */
  workspaceRoot?: string;
  /** 用户级 skills 根目录；未启用时为 undefined */
  globalSkillsDir?: string;
}

/** 是否为 skill 定义文件（`.md` / `.mdx`）且落在工作区或用户级 skills 目录内。 */
export function isSkillFilePath(fsPath: string, opts: SkillPathMatchOptions): boolean {
  if (!fsPath || !/\.mdx?$/i.test(fsPath)) return false;
  const target = path.resolve(fsPath);
  const isUnder = (root: string): boolean => {
    const rel = path.relative(path.resolve(root), target);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  if (opts.workspaceRoot && isUnder(path.join(opts.workspaceRoot, '.devseeker', 'skills'))) {
    return true;
  }
  return !!opts.globalSkillsDir && isUnder(opts.globalSkillsDir);
}
