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
  normalizeMemoryRecordPaths,
  normalizeStaleWorkspacePaths,
} from '../../src/core/memory/path-normalize.js';

let tmpRoot: string;
let workspaceRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'devseeker-path-'));
  workspaceRoot = path.join(tmpRoot, 'DraftPort');
  await fs.mkdir(workspaceRoot, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('工作区路径归一化', () => {
  it('只替换 basename 相同且不存在的旧路径', () => {
    const text = [
      '目标：/home/liuning/workplace/DraftPort/docs',
      '/media/liuning/work/workplace/DraftPort/src/a.ts',
      `${workspaceRoot}/src/b.ts`,
      '/home/liuning/workspace/OtherProject/src/c.ts',
    ].join('\n');

    const normalized = normalizeStaleWorkspacePaths(text, workspaceRoot);
    expect(normalized).toContain(`${workspaceRoot}/docs`);
    expect(normalized).toContain(`${workspaceRoot}/src/a.ts`);
    expect(normalized).toContain(`${workspaceRoot}/src/b.ts`);
    expect(normalized).toContain('/home/liuning/workspace/OtherProject/src/c.ts');
    expect(normalized).not.toContain('/home/liuning/workplace/DraftPort');
    expect(normalized).not.toContain('/media/liuning/work/workplace/DraftPort');
  });

  it('不修改不存在于路径位置的同名文本', () => {
    const text = '项目名是 DraftPort，不是 /DraftPort 这一串普通文本以外的路径。';
    expect(normalizeStaleWorkspacePaths(text, workspaceRoot)).toBe(text);
  });

  it('归一化记忆记录的标题、正文与关键词', () => {
    const record = {
      title: '断点 /home/liuning/workplace/DraftPort',
      content: '继续处理 /home/liuning/workplace/DraftPort/src',
      keywords: ['/home/liuning/workplace/DraftPort', 'workflow'],
    };
    const normalized = normalizeMemoryRecordPaths(record, workspaceRoot);
    expect(normalized.title).toContain(workspaceRoot);
    expect(normalized.content).toContain(workspaceRoot);
    expect(normalized.keywords?.[0]).toBe(workspaceRoot);
    expect(normalized.keywords?.[1]).toBe('workflow');
  });
});
