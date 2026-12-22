/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  migrateMemoryFile,
  migrateTextFiles,
  normalizeStaleWorkspacePaths,
} from '../../scripts/lib/workspace-path-migrate.mjs';

let tmpRoot: string;
let workspaceRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'devseeker-migrate-'));
  workspaceRoot = path.join(tmpRoot, 'DraftPort');
  await fs.mkdir(path.join(workspaceRoot, '.devseeker'), { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('工作区路径迁移脚本库', () => {
  it('只改写不存在且 basename 匹配的旧根路径', () => {
    const text = 'a /home/liuning/workplace/DraftPort/src/x.ts '
      + 'b /home/liuning/workspace/OtherProject/src/y.ts';
    const out = normalizeStaleWorkspacePaths(text, workspaceRoot);
    expect(out).toContain(`${workspaceRoot}/src/x.ts`);
    expect(out).toContain('/home/liuning/workspace/OtherProject/src/y.ts');
  });

  it('迁移 memories.jsonl 并生成备份', async () => {
    const file = path.join(workspaceRoot, '.devseeker', 'memories.jsonl');
    const lines = [
      JSON.stringify({
        id: 'm1',
        title: '断点 /home/liuning/workplace/DraftPort',
        content: '继续 /media/liuning/work/workplace/DraftPort/src',
        keywords: ['/home/liuning/workplace/DraftPort'],
      }),
      JSON.stringify({ id: 'm2', title: '无关', content: 'hello', keywords: [] }),
    ];
    await fs.writeFile(file, lines.join('\n'), 'utf8');

    const result = migrateMemoryFile(file, workspaceRoot, { stamp: 'test' });
    expect(result.scanned).toBe(2);
    expect(result.changed).toBe(1);
    expect(result.backup).toBe(`${file}.bak-test`);
    await expect(fs.access(result.backup!)).resolves.toBeUndefined();

    const updated = await fs.readFile(file, 'utf8');
    expect(updated).toContain(workspaceRoot);
    expect(updated).not.toContain('/home/liuning/workplace/DraftPort');
    expect(updated).not.toContain('/media/liuning/work/workplace/DraftPort');
  });

  it('dry-run 不写盘', async () => {
    const file = path.join(workspaceRoot, '.devseeker', 'memories.jsonl');
    const original = JSON.stringify({
      id: 'm1',
      title: '断点',
      content: '/home/liuning/workplace/DraftPort/src',
      keywords: [],
    });
    await fs.writeFile(file, original, 'utf8');

    const result = migrateMemoryFile(file, workspaceRoot, { dryRun: true });
    expect(result.changed).toBe(1);
    expect(result.backup).toBeUndefined();
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('迁移 specs 文本文件', async () => {
    const specDir = path.join(workspaceRoot, '.devseeker', 'specs');
    await fs.mkdir(specDir, { recursive: true });
    const spec = path.join(specDir, 'plan.md');
    await fs.writeFile(spec, `工作区：/home/liuning/workplace/DraftPort/docs`, 'utf8');

    const results = migrateTextFiles([spec], workspaceRoot, { stamp: 'test' });
    expect(results[0].changed).toBe(true);
    expect(results[0].backup).toBe(`${spec}.bak-test`);
    expect(await fs.readFile(spec, 'utf8')).toContain(`${workspaceRoot}/docs`);
  });
});
