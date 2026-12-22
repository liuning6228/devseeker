/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 任务级 git worktree 隔离（v3.8.1）。
 *
 * 每个任务在独立 worktree 中执行，Bash/脚本/编辑器写入互不干扰；
 * 完成后导出 patch 并应用到主工作区。这是从“协作型租约”走向强隔离的基础。
 *
 * 已知边界：
 * - 基线优先用 `git stash create` 纳入已跟踪的未提交修改；未跟踪源码会复制并固化进基线。
 * - patch 应用冲突时不自动合并，调用方保留 worktree 交由 Leader 处理。
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  stat,
  writeFile,
  unlink,
  rm,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEP_EXCLUDES = [
  ':(exclude)node_modules',
  ':(exclude).venv',
  ':(exclude)venv',
] as const;

const SAFE_FILE_MODES = new Set(['100644', '100755', '000000']);

/** 未跟踪文件复制时跳过的敏感文件名/后缀。 */
const SENSITIVE_UNTRACKED = /(^|\/)(\.env(\..*)?|\.npmrc|\.pypirc|\.netrc|credentials|secrets?|id_rsa|id_ed25519)(\/|$)|\.(pem|key|p12|pfx|jks|keystore)$/i;

export interface WorktreeHandle {
  readonly taskId: string;
  readonly mainRoot: string;
  readonly path: string;
  readonly baseRef: string;
}

export interface WorktreeFileChange {
  readonly path: string;
  readonly status: string;
  readonly oldMode: string;
  readonly newMode: string;
}

export interface WorktreePatch {
  readonly patch: string;
  readonly changed: boolean;
  readonly files: readonly WorktreeFileChange[];
}

export class WorktreeError extends Error {
  constructor(
    message: string,
    readonly code: 'not_git' | 'create_failed' | 'apply_failed' | 'cleanup_failed' | 'unsafe_patch',
  ) {
    super(message);
    this.name = 'WorktreeError';
  }
}

export class GitWorktreeManager {
  constructor(
    private readonly mainRoot: string,
    private readonly worktreesRoot: string = join(tmpdir(), 'devseeker-worktrees'),
  ) {}

  async isGitRepository(): Promise<boolean> {
    try {
      const out = await this.git(['rev-parse', '--is-inside-work-tree'], this.mainRoot);
      return out.trim() === 'true';
    } catch {
      return false;
    }
  }

  async create(taskId: string): Promise<WorktreeHandle> {
    if (!(await this.isGitRepository())) {
      throw new WorktreeError(`${this.mainRoot} 不是 git 工作区`, 'not_git');
    }
    const baseRef = await this.snapshotBase();
    const repoKey = createHash('sha1').update(this.mainRoot).digest('hex').slice(0, 12);
    const repoDir = join(this.worktreesRoot, repoKey);
    const worktreePath = join(repoDir, worktreeName(taskId));
    await mkdir(repoDir, { recursive: true, mode: 0o700 });
    await chmod(repoDir, 0o700).catch(() => undefined);
    await this.cleanupStale();
    if (existsSync(worktreePath)) {
      // 上次崩溃留下的同名目录/失效 worktree：先清理，避免 add 失败。
      await this.discardWorktree(worktreePath);
    }
    await this.git(['worktree', 'prune'], this.mainRoot).catch(() => undefined);

    let added = false;
    try {
      await this.git(['worktree', 'add', '--detach', worktreePath, baseRef], this.mainRoot);
      added = true;
      await chmod(worktreePath, 0o700).catch(() => undefined);

      // 依赖目录通常被 gitignore，不会出现在 worktree；软链让测试/构建可运行。
      for (const name of ['node_modules', '.venv', 'venv']) {
        await this.linkSharedDir(worktreePath, name);
      }
      // stash create 不含未跟踪文件；复制未跟踪源码并固化进基线提交。
      const copied = await this.copyUntrackedFiles(worktreePath);
      let effectiveBase = baseRef;
      if (copied > 0) {
        await this.git(['add', '-A', '--', ...DEP_EXCLUDES], worktreePath);
        await this.git(
          [
            '-c', 'user.email=devseeker@local',
            '-c', 'user.name=DevSeeker',
            'commit', '--no-verify', '-m', 'devseeker worktree base',
          ],
          worktreePath,
        );
        effectiveBase = (await this.git(['rev-parse', 'HEAD'], worktreePath)).trim();
      }
      return { taskId, mainRoot: this.mainRoot, path: worktreePath, baseRef: effectiveBase };
    } catch (e) {
      if (added) await this.discardWorktree(worktreePath);
      if (e instanceof WorktreeError) throw e;
      throw new WorktreeError(`创建 worktree 失败：${errorText(e)}`, 'create_failed');
    }
  }

  /** 在 worktree 内暂存全部改动并导出为可应用到主工作区的 patch。 */
  async collectPatch(handle: WorktreeHandle): Promise<WorktreePatch> {
    // 依赖目录是软链共享的，绝不能进入 patch，否则会覆盖主工作区目录。
    await this.git(['add', '-A', '--', ...DEP_EXCLUDES], handle.path);
    const raw = await this.git(
      ['diff', '--cached', '--raw', '--no-renames', handle.baseRef, '--', ...DEP_EXCLUDES],
      handle.path,
    );
    const files = parseRawChanges(raw);
    const unsafe = files.find((f) => !SAFE_FILE_MODES.has(f.oldMode) || !SAFE_FILE_MODES.has(f.newMode));
    if (unsafe) {
      throw new WorktreeError(
        `worktree 变更包含符号链接/子模块，已拒绝应用：${unsafe.path}`,
        'unsafe_patch',
      );
    }
    const patch = await this.git(
      ['diff', '--cached', '--binary', handle.baseRef, '--', ...DEP_EXCLUDES],
      handle.path,
    );
    return { patch, changed: patch.trim().length > 0, files };
  }

  /** 把 worktree patch 应用到主工作区；冲突时抛错，不自动合并。 */
  async applyPatch(handle: WorktreeHandle, patch: string): Promise<void> {
    if (!patch.trim()) return;
    const patchPath = join(tmpdir(), `devseeker-worktree-${randomUUID()}.patch`);
    await writeFile(patchPath, patch, { encoding: 'utf8', mode: 0o600 });
    try {
      await this.git(
        ['apply', '--binary', '--whitespace=nowarn', patchPath],
        this.mainRoot,
      );
    } catch (e) {
      throw new WorktreeError(
        `应用 worktree 改动失败（可能与其他任务冲突），worktree 保留在 ${handle.path}：${errorText(e)}`,
        'apply_failed',
      );
    } finally {
      await unlink(patchPath).catch(() => undefined);
    }
  }

  async remove(handle: WorktreeHandle): Promise<void> {
    try {
      await this.git(['worktree', 'remove', '--force', handle.path], this.mainRoot);
    } catch (e) {
      throw new WorktreeError(`清理 worktree 失败：${errorText(e)}`, 'cleanup_failed');
    }
  }

  /** 清理崩溃/异常退出留下的旧 worktree 目录（默认 7 天）。 */
  async cleanupStale(maxAgeMs = 7 * 24 * 60 * 60_000): Promise<number> {
    const repoKey = createHash('sha1').update(this.mainRoot).digest('hex').slice(0, 12);
    const repoDir = join(this.worktreesRoot, repoKey);
    let removed = 0;
    const entries = await readdir(repoDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const target = join(repoDir, entry.name);
      try {
        const info = await stat(target);
        if (Date.now() - info.mtimeMs < maxAgeMs) continue;
        await this.discardWorktree(target);
        removed += 1;
      } catch {
        /* 单个目录清理失败不影响创建 */
      }
    }
    return removed;
  }

  private async discardWorktree(worktreePath: string): Promise<void> {
    try {
      await this.git(['worktree', 'remove', '--force', worktreePath], this.mainRoot);
    } catch {
      await rm(worktreePath, { recursive: true, force: true });
    }
  }

  private async copyUntrackedFiles(worktreePath: string): Promise<number> {
    let output = '';
    try {
      output = await this.git(['ls-files', '--others', '--exclude-standard', '-z'], this.mainRoot);
    } catch {
      return 0;
    }
    let copied = 0;
    for (const rel of output.split('\u0000').filter(Boolean)) {
      if (!isSafeRelativePath(rel) || SENSITIVE_UNTRACKED.test(rel)) continue;
      const source = join(this.mainRoot, rel);
      const target = join(worktreePath, rel);
      try {
        // 只复制普通文件，避免把软链目标或特殊文件内容带进 worktree。
        const stat = await lstat(source);
        if (!stat.isFile()) continue;
        await mkdir(dirname(target), { recursive: true });
        await copyFile(source, target);
        copied += 1;
      } catch {
        // 单个未跟踪文件复制失败不阻断 worktree 创建。
      }
    }
    return copied;
  }

  private async linkSharedDir(worktreePath: string, name: string): Promise<void> {
    const source = join(this.mainRoot, name);
    const target = join(worktreePath, name);
    if (!existsSync(source) || existsSync(target)) return;
    try {
      await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // 软链失败不阻断任务；成员仍可改源码，只是测试/构建可能缺依赖。
    }
  }

  private async snapshotBase(): Promise<string> {
    try {
      const stash = (await this.git(['stash', 'create'], this.mainRoot)).trim();
      if (stash) return stash;
    } catch {
      // stash create 在干净工作区可能返回空；继续用 HEAD。
    }
    return (await this.git(['rev-parse', 'HEAD'], this.mainRoot)).trim();
  }

  private async git(args: string[], cwd: string): Promise<string> {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 128 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  }
}

function parseRawChanges(raw: string): WorktreeFileChange[] {
  const changes: WorktreeFileChange[] = [];
  for (const line of raw.split('\n')) {
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\t(.+)$/.exec(line);
    if (!match) continue;
    const [, oldMode, newMode, status, path] = match;
    changes.push({ oldMode: oldMode!, newMode: newMode!, status: status!, path: path! });
  }
  return changes;
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).some((part) => part === '..');
}

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80) || 'task';
}

function worktreeName(taskId: string): string {
  const hash = createHash('sha1').update(taskId).digest('hex').slice(0, 8);
  return `${safeSegment(taskId)}-${hash}`;
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as { stderr?: unknown; message?: unknown };
    if (typeof e.stderr === 'string' && e.stderr.trim()) return e.stderr.trim();
    if (typeof e.message === 'string') return e.message;
  }
  return String(error);
}
