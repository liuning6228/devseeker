/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitWorktreeManager, WorktreeError } from '../../src/core/collab/worktree-manager.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('GitWorktreeManager', () => {
  let dir: string;
  let repo: string;
  let manager: GitWorktreeManager;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'devseeker-worktree-'));
    repo = join(dir, 'repo');
    mkdirSync(repo);
    await git(repo, 'init');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, 'a.txt'), 'base\n', 'utf8');
    await git(repo, 'add', 'a.txt');
    await git(repo, 'commit', '-m', 'init');
    manager = new GitWorktreeManager(repo, join(dir, 'worktrees'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('从含未提交修改的基线创建 worktree，并回放 patch 到主工作区', async () => {
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'a.txt'), 'base + local\n', 'utf8');
    writeFileSync(join(repo, 'untracked.txt'), 'untracked\n', 'utf8');
    writeFileSync(join(repo, 'untracked-keep.txt'), 'keep\n', 'utf8');
    const handle = await manager.create('task-1');
    expect(readFileSync(join(handle.path, 'a.txt'), 'utf8')).toBe('base + local\n');
    expect(readFileSync(join(handle.path, 'untracked.txt'), 'utf8')).toBe('untracked\n');

    writeFileSync(join(handle.path, 'a.txt'), 'base + local + task\n', 'utf8');
    writeFileSync(join(handle.path, 'b.txt'), 'new file\n', 'utf8');
    writeFileSync(join(handle.path, 'untracked.txt'), 'untracked + task\n', 'utf8');
    const patch = await manager.collectPatch(handle);
    expect(patch.changed).toBe(true);
    expect(patch.patch).not.toContain('node_modules');
    expect(patch.patch).not.toContain('untracked-keep.txt');
    expect(patch.patch).toContain('untracked.txt');
    await manager.applyPatch(handle, patch.patch);

    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('base + local + task\n');
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('new file\n');
    expect(readFileSync(join(repo, 'untracked.txt'), 'utf8')).toBe('untracked + task\n');
    expect(readFileSync(join(repo, 'untracked-keep.txt'), 'utf8')).toBe('keep\n');
    await manager.remove(handle);
  });

  it('拒绝包含符号链接的 patch', async () => {
    const handle = await manager.create('task-link');
    symlinkSync('/etc/passwd', join(handle.path, 'leak'));
    await expect(manager.collectPatch(handle)).rejects.toMatchObject({ code: 'unsafe_patch' });
    await manager.remove(handle);
  });

  it('非 git 目录拒绝创建', async () => {
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    const plainManager = new GitWorktreeManager(plain, join(dir, 'wt-plain'));
    await expect(plainManager.create('t')).rejects.toBeInstanceOf(WorktreeError);
  });
});
