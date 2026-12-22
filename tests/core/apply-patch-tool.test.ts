/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { ApplyPatchTool } from '../../src/core/tools/apply_patch.js';
import { extractEditTargets, EDIT_TOOL_NAMES } from '../../src/core/tools/edit-tools.js';
import { parseApplyPatch, extractPatchPaths } from '../../src/core/tools/patch-format.js';
import { extractWriteTargets, checkWriteScope } from '../../src/core/collab/scope-guard.js';
import { CheckpointCoordinator } from '../../src/core/checkpoints/coordinator.js';
import { CheckpointStore } from '../../src/core/checkpoints/store.js';
import { initLogger } from '../../src/infra/logger.js';
import type { ToolContext } from '../../src/core/tools/types.js';

let root: string;

beforeEach(async () => {
  initLogger({ logDir: join(tmpdir(), 'dualmind-test-logs'), level: 'error', dev: false });
  root = await mkdtemp(join(tmpdir(), 'apply-patch-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

function ctx(): ToolContext {
  return {
    workspaceRoot: root,
    signal: new AbortController().signal,
    taskId: 't1',
    toolCallId: 'c1',
  };
}

function makePatch(lines: string[]): string {
  return lines.join('\n');
}

describe('patch-format / apply_patch', () => {
  it('解析 Add / Update 多 hunk / Delete 并提取路径', () => {
    const patch = makePatch([
      '*** Begin Patch',
      '*** Add File: src/new.ts',
      '+export const x = 1;',
      '+export const y = 2;',
      '*** Update File: src/a.ts',
      '@@ first',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '@@ second',
      ' const c = 4;',
      '-const d = 5;',
      '+const d = 6;',
      '*** Delete File: src/old.ts',
      '*** End Patch',
    ]);
    const parsed = parseApplyPatch(patch);
    expect(parsed.operations.map((o) => o.kind)).toEqual(['add', 'update', 'delete']);
    expect(extractPatchPaths(patch)).toEqual(['src/new.ts', 'src/a.ts', 'src/old.ts']);
    expect(extractEditTargets('apply_patch', { patch })).toEqual(['src/new.ts', 'src/a.ts', 'src/old.ts']);
    expect(EDIT_TOOL_NAMES.has('apply_patch')).toBe(true);
  });

  it('格式错误时抛错；extractPatchPaths 仍能按文件头提取路径', () => {
    expect(() => parseApplyPatch('not a patch')).toThrow();
    const malformed = '*** Begin Patch\n*** Update File: src/x.ts\nbad line\n*** End Patch';
    expect(() => parseApplyPatch(malformed)).toThrow();
    expect(extractPatchPaths(malformed)).toEqual(['src/x.ts']);
  });

  it('工具执行：多文件更新/新增/删除并返回 display', async () => {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/a.ts'), 'const a = 1;\nconst b = 2;\nconst c = 4;\nconst d = 5;\n', 'utf-8');
    await writeFile(join(root, 'src/old.ts'), 'old\n', 'utf-8');

    const patch = makePatch([
      '*** Begin Patch',
      '*** Add File: src/new.ts',
      '+export const x = 1;',
      '*** Update File: src/a.ts',
      '@@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      ' const c = 4;',
      '-const d = 5;',
      '+const d = 6;',
      '*** Delete File: src/old.ts',
      '*** End Patch',
    ]);

    const tool = new ApplyPatchTool();
    const result = await tool.execute({ patch }, ctx());
    expect(result.ok).toBe(true);
    expect(result.display?.['editedFiles']).toEqual(['src/new.ts', 'src/a.ts', 'src/old.ts']);
    expect(result.display?.['removedFiles']).toEqual(['src/old.ts']);
    expect(await fs.readFile(join(root, 'src/new.ts'), 'utf-8')).toBe('export const x = 1;\n');
    expect(await fs.readFile(join(root, 'src/a.ts'), 'utf-8'))
      .toBe('const a = 1;\nconst b = 3;\nconst c = 4;\nconst d = 6;\n');
    await expect(fs.stat(join(root, 'src/old.ts'))).rejects.toThrow();
  });

  it('hunk 不匹配 / 越界路径 / Add 已存在：失败且不改动任何文件', async () => {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/a.ts'), 'original\n', 'utf-8');

    const tool = new ApplyPatchTool();
    const mismatch = makePatch([
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-not found',
      '+changed',
      '*** End Patch',
    ]);
    const r1 = await tool.execute({ patch: mismatch }, ctx());
    expect(r1.ok).toBe(false);
    expect(await fs.readFile(join(root, 'src/a.ts'), 'utf-8')).toBe('original\n');

    const escape = makePatch([
      '*** Begin Patch',
      '*** Add File: ../evil.ts',
      '+bad',
      '*** End Patch',
    ]);
    const r2 = await tool.execute({ patch: escape }, ctx());
    expect(r2.ok).toBe(false);

    const exists = makePatch([
      '*** Begin Patch',
      '*** Add File: src/a.ts',
      '+dup',
      '*** End Patch',
    ]);
    const r3 = await tool.execute({ patch: exists }, ctx());
    expect(r3.ok).toBe(false);
    expect(await fs.readFile(join(root, 'src/a.ts'), 'utf-8')).toBe('original\n');

    // 不同写法指向同一物理文件（src/a.ts 与 src//a.ts）→ 拒绝，避免重复应用
    const dupAlias = makePatch([
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-original',
      '+first',
      '*** Update File: src//a.ts',
      '@@',
      '-original',
      '+second',
      '*** End Patch',
    ]);
    const r4 = await tool.execute({ patch: dupAlias }, ctx());
    expect(r4.ok).toBe(false);
    expect(await fs.readFile(join(root, 'src/a.ts'), 'utf-8')).toBe('original\n');
  });

  it('scope guard 校验 apply_patch 的所有目标文件', () => {
    const patch = makePatch([
      '*** Begin Patch',
      '*** Update File: src/ok.ts',
      '@@',
      '-a',
      '+b',
      '*** Update File: lib/outside.ts',
      '@@',
      '-a',
      '+b',
      '*** End Patch',
    ]);
    expect(extractWriteTargets('apply_patch', { patch })).toEqual(['src/ok.ts', 'lib/outside.ts']);
    const denied = checkWriteScope({
      name: 'apply_patch',
      args: { patch },
      scope: ['src'],
    });
    expect(denied).toContain('lib/outside.ts');
  });

  it('checkpoint 写前快照覆盖多文件（turn 级 + step 级）', async () => {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/a.ts'), 'A0', 'utf-8');
    await writeFile(join(root, 'src/b.ts'), 'B0', 'utf-8');
    const patch = makePatch([
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-A0',
      '+A1',
      '*** Update File: src/b.ts',
      '@@',
      '-B0',
      '+B1',
      '*** End Patch',
    ]);
    const store = new CheckpointStore({ workspaceRoot: root });
    const coord = new CheckpointCoordinator({ store, workspaceRoot: root });
    coord.beginTurn();
    coord.onToolExec('apply_patch', { patch });
    const cp = await coord.createStepCheckpoint({
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hi' }],
      toolName: 'apply_patch',
      toolArgs: { patch },
    });
    expect(cp).toBeDefined();
    expect(cp!.fileCount).toBe(2);
    expect(cp!.fileSnapshots.map((f) => f.relPath).sort()).toEqual(['src/a.ts', 'src/b.ts']);
    const finalized = await coord.finalizeTurn({ sessionId: 's1', messages: [{ role: 'user', content: 'hi' }] });
    expect(finalized).toBeDefined();
    expect(finalized!.fileCount).toBe(2);
  });

  it.skipIf(process.platform === 'win32')(
    '拒绝通过符号链接目录 + 新建多级子目录写到工作区外',
    async () => {
      const outside = await mkdtemp(join(tmpdir(), 'apply-patch-outside-'));
      try {
        await symlink(outside, join(root, 'link'));
        const patch = makePatch([
          '*** Begin Patch',
          '*** Add File: link/newdir/escape.ts',
          '+export const escaped = true;',
          '*** End Patch',
        ]);
        const res = await new ApplyPatchTool().execute({ patch }, ctx());
        expect(res.ok).toBe(false);
        expect(res.errorCode).toBe('TOOL.PATH.INVALID');
        await expect(fs.access(join(outside, 'newdir', 'escape.ts'))).rejects.toThrow();
      } finally {
        await rm(outside, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});
