/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * AGENTS.md 自动发现单测（M4-A2 · D2）
 *
 * 覆盖：
 *   - 根 AGENTS.md → 自动加载为 always_on 的 agents 规则
 *   - getAgentsMdForFile → 沿祖先链取最近 AGENTS.md（monorepo 就近）
 *   - 无嵌套 AGENTS.md → 空数组
 *   - workspace 规则优先级高于 AGENTS.md（同名时 workspace 胜）
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { RuleLoader } from '../../src/core/rules/index.js';

async function writeFile(absPath: string, content: string): Promise<void> {
  await fs.mkdir(join(absPath, '..'), { recursive: true });
  await fs.writeFile(absPath, content, 'utf8');
}

describe('RuleLoader · AGENTS.md 自动发现（D2）', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(join(os.tmpdir(), 'devseeker-agents-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function makeLoader(): RuleLoader {
    // globalRulesDir='' 关闭真实 ~/.devseeker/rules 干扰
    return new RuleLoader({ workspaceRoot: root, globalRulesDir: '' });
  }

  it('根 AGENTS.md → 加载为 always_on 的 agents 规则', async () => {
    await writeFile(join(root, 'AGENTS.md'), '# Team Conventions\n\nUse tabs.');
    const loader = makeLoader();
    await loader.load();

    const alwaysOn = loader.getAlwaysOn();
    const agents = alwaysOn.find((r) => r.source === 'agents');
    expect(agents).toBeDefined();
    expect(agents!.name).toBe('agents-md:AGENTS.md');
    expect(agents!.kind).toBe('always_on');
    expect(agents!.content).toContain('Use tabs.');
  });

  it('getAgentsMdForFile → 取最近祖先目录的 AGENTS.md', async () => {
    await writeFile(join(root, 'AGENTS.md'), 'root rules');
    await writeFile(join(root, 'pkg', 'AGENTS.md'), 'pkg rules');
    const loader = makeLoader();
    await loader.load();

    const forDeep = await loader.getAgentsMdForFile('pkg/app/file.ts');
    expect(forDeep).toHaveLength(1);
    expect(forDeep[0]!.name).toBe('agents-md:pkg/AGENTS.md');
    expect(forDeep[0]!.source).toBe('agents');
    expect(forDeep[0]!.content).toBe('pkg rules');
  });

  it('getAgentsMdForFile → 无嵌套 AGENTS.md 返回空数组', async () => {
    await writeFile(join(root, 'AGENTS.md'), 'root rules');
    const loader = makeLoader();
    await loader.load();

    expect(await loader.getAgentsMdForFile('src/deep/file.ts')).toEqual([]);
  });

  it('workspace 规则优先级高于同名 AGENTS.md（.devseeker/rules 覆盖）', async () => {
    await writeFile(join(root, 'AGENTS.md'), 'agents body');
    // 显式命名为与根 AGENTS.md 派生的同一 name，验证 SOURCE_RANK: workspace > agents
    await writeFile(
      join(root, '.devseeker', 'rules', 'override.md'),
      '---\nname: agents-md:AGENTS.md\n---\nworkspace body',
    );
    const loader = makeLoader();
    await loader.load();

    const rule = loader.list().find((r) => r.name === 'agents-md:AGENTS.md');
    expect(rule).toBeDefined();
    expect(rule!.source).toBe('workspace');
    expect(rule!.content).toBe('workspace body');
  });
});
