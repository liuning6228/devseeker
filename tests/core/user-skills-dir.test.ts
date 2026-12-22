/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 回归 · 用户级 skill 目录解析 / 注入 / create_skill 落盘一致性
 */

import { describe, it, expect, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  resolveGlobalSkillsDir,
  isSkillFilePath,
  SkillLoader,
} from '../../src/core/skills/index.js';
import { CreateSkillTool } from '../../src/core/tools/create_skill.js';
import type { ToolContext } from '../../src/core/tools/types.js';

let cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  cleanup = [];
});

function ctx(): ToolContext {
  return {
    signal: new AbortController().signal,
    workspaceRoot: undefined,
    taskId: 't1',
    toolCallId: 'c1',
  } as ToolContext;
}

describe('用户级 skill 目录解析', () => {
  it('空白回落默认目录，支持 ~ / 相对路径 / 绝对路径归一化', () => {
    const home = '/tmp/fake-home';
    expect(resolveGlobalSkillsDir('', home)).toBe(path.resolve(home, '.devseeker', 'skills'));
    expect(resolveGlobalSkillsDir('   ', home)).toBe(path.resolve(home, '.devseeker', 'skills'));
    expect(resolveGlobalSkillsDir('~/my-skills', home)).toBe(path.resolve(home, 'my-skills'));
    expect(resolveGlobalSkillsDir('~\\my-skills', home)).toBe(path.resolve(home, 'my-skills'));
    expect(resolveGlobalSkillsDir('rel/skills', home)).toBe(path.resolve(home, 'rel/skills'));
    expect(resolveGlobalSkillsDir('/opt/skills', home)).toBe(path.resolve('/opt/skills'));
  });

  it('~ 配置路径解析后：create_skill 落盘、isSkillFilePath 命中、SkillLoader 注入一致', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-user-skills-home-'));
    cleanup.push(home);
    const configuredRaw = '~/custom-skills';
    const resolved = resolveGlobalSkillsDir(configuredRaw, home);
    expect(resolved).toBe(path.join(path.resolve(home), 'custom-skills'));

    const tool = new CreateSkillTool({
      getWorkspaceRoot: () => undefined,
      getGlobalSkillsRoot: () => resolveGlobalSkillsDir(configuredRaw, home),
      getDefaultScope: () => 'global',
    });
    const r = await tool.execute(
      { name: 'user-flow', description: 'user-level flow', instructions: 'do user workflow' },
      ctx(),
    );
    expect(r.ok).toBe(true);
    const file = path.join(resolved, 'user-flow', 'SKILL.md');
    await expect(fs.stat(file)).resolves.toBeTruthy();
    expect(isSkillFilePath(file, { globalSkillsDir: resolved })).toBe(true);

    // 模拟 system prompt 注入时的 SkillLoader 读取
    const loader = new SkillLoader({
      workspaceRoot: undefined,
      globalSkillsDir: resolved,
    });
    const { skills } = await loader.load();
    const injected = skills.find((s) => s.name === 'user-flow');
    expect(injected).toBeDefined();
    expect(injected!.description).toBe('user-level flow');
    expect(injected!.content).toContain('do user workflow');
    expect(injected!.filePath).toBe(file);
  });
});
