/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 优化验收（确定性目标基线）
 *
 * 对应 docs/plans/agent-capability-optimization-plan-2026-12-20.md 的 “0. 目标与度量”
 * 与 WP-01～WP-12 的可离线验证验收项。
 *
 * 每个 it 标题以 `[WP-xx]` 开头，供 scripts/verify-optimization.mjs 解析并汇总为
 * WP 验收矩阵；只放确定性、无真实模型调用的断言。真实模型成功率、首次编辑成功率、
 * token/轮次降幅属于外部评测口径，见 docs/EVAL.md。
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EVAL_TASKS } from '../../evals/tasks.js';
import { CORE_TOOLS, TEAM_SCHEDULE_TOOLS, isToolAllowedInMode } from '../../src/core/modes/index.js';
import { buildEditContextForTurn } from '../../src/core/task/edit-hooks.js';
import { evaluateTestIntegrity } from '../../src/core/verification/test-integrity.js';
import { PROMPT_BUILDER_VERSION, PromptBuilder } from '../../src/core/prompts/builder.js';
import { selectVariant } from '../../src/core/prompts/variants/index.js';
import {
  applyParsedPatch,
  parseApplyPatch,
} from '../../src/core/tools/patch-format.js';
import { EDIT_TOOL_NAMES, extractEditTargets } from '../../src/core/tools/edit-tools.js';
import {
  createSymbolQueryExpander,
  extractQueryIdentifiers,
} from '../../src/core/index/fusion-searcher.js';
import { TaskLedger } from '../../src/core/task/task-ledger.js';
import { buildAutoReviewPrompt, formatAutoReviewMessage } from '../../src/core/task/auto-review.js';
import { MemoryStore } from '../../src/core/memory/store.js';
import { sortRecordsByDecay } from '../../src/core/memory/snapshot.js';
import { searchMemories } from '../../src/core/memory/search.js';
import type { MemoryRecord } from '../../src/core/memory/types.js';
import {
  OsSandboxUnavailableError,
  buildOsSandboxSpawn,
  buildOsSandboxSpawnForOptions,
  resolveOsSandboxBackend,
} from '../../src/core/tools/os-sandbox.js';
import {
  SseTransport,
  StreamableHttpTransport,
  parseMcpConfig,
} from '../../src/core/mcp/index.js';
import {
  HeadlessAgentRuntime,
  createHeadlessToolRegistry,
} from '../../src/core/runtime/headless-runtime.js';
import { resolveWriteTargets } from '../../src/core/tools/write-targets.js';
import {
  resolveGroupConcurrency,
  truncateArgsRawForHistory,
} from '../../src/core/task/loop.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function fakeTool(
  name: string,
  safetyLevel: 'read_only' | 'workspace_write' | 'external' = 'workspace_write',
  interactive = false,
): {
  name: string;
  safetyLevel: 'read_only' | 'workspace_write' | 'external';
  interactive?: boolean;
} {
  return { name, safetyLevel, ...(interactive ? { interactive: true } : {}) };
}

const TEST_BASELINE = [
  "describe('calc', () => {",
  "  it('adds', () => { expect(add(1, 2)).toBe(3); });",
  "  it('subtracts', () => { expect(sub(3, 1)).toBe(2); });",
  '});',
].join('\n');

function memoryRecord(over: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: over.id ?? 'm',
    title: over.title ?? 'title',
    content: over.content ?? 'content',
    category: over.category ?? 'expert_experience',
    keywords: over.keywords ?? ['k'],
    scope: over.scope ?? 'workspace',
    createdAt: over.createdAt ?? 1,
    updatedAt: over.updatedAt ?? 1,
    ...over,
  };
}

describe('优化目标验收（确定性）', () => {
  it('[WP-01] 真实模型评测入口与任务夹具契约', () => {
    expect(EVAL_TASKS.length).toBeGreaterThanOrEqual(20);
    expect(EVAL_TASKS.length).toBeLessThanOrEqual(30);
    const ids = EVAL_TASKS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    const categories = new Set(EVAL_TASKS.map((t) => t.category));
    for (const cat of ['bugfix', 'refactor', 'feature', 'test', 'understand']) {
      expect((categories as Set<string>).has(cat), cat).toBe(true);
    }
    for (const task of EVAL_TASKS) {
      expect(task.prompt.trim().length, task.id).toBeGreaterThan(0);
      expect(task.verifyCommand.trim().length, task.id).toBeGreaterThan(0);
      expect(task.successCriteria?.trim().length ?? 0, task.id).toBeGreaterThan(0);
      expect(Object.keys(task.files).length, task.id).toBeGreaterThan(0);
      // 理解类不能靠恒真命令通过：必须有回答内容断言
      if (task.category === 'understand') {
        expect(
          (task.verifyOutputContains?.length ?? 0) + (task.verifyOutputRegex?.length ?? 0),
          task.id,
        ).toBeGreaterThan(0);
      }
    }
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.['eval:real']).toBeTruthy();
    expect(existsSync(join(REPO_ROOT, 'vitest.eval.config.ts'))).toBe(true);
  });

  it('[WP-02] 默认 core 工具面 ≤28 且团队/plan 专属工具不泄漏', () => {
    expect(CORE_TOOLS.size).toBeLessThanOrEqual(28);
    expect(TEAM_SCHEDULE_TOOLS.size).toBe(18);
    for (const name of TEAM_SCHEDULE_TOOLS) {
      expect(CORE_TOOLS.has(name), name).toBe(false);
    }

    const teamTool = fakeTool('assign_task');
    expect(isToolAllowedInMode(teamTool, 'agent', 'core')).toBe(false);
    expect(isToolAllowedInMode(teamTool, 'agent', 'full')).toBe(false);
    expect(
      isToolAllowedInMode(teamTool, 'agent', 'core', { collabEnabled: true, collabMode: 'qa' }),
    ).toBe(false);
    expect(
      isToolAllowedInMode(teamTool, 'agent', 'core', { collabEnabled: true, collabMode: 'team' }),
    ).toBe(true);
    expect(
      isToolAllowedInMode(teamTool, 'ask', 'core', { collabEnabled: true, collabMode: 'team' }),
    ).toBe(false);

    const planTool = fakeTool('create_plan');
    expect(isToolAllowedInMode(planTool, 'plan', 'core')).toBe(true);
    expect(isToolAllowedInMode(planTool, 'agent', 'core')).toBe(false);
    expect(isToolAllowedInMode(planTool, 'debug', 'full')).toBe(false);

    // 非 MCP 的 external 工具（browser_* 别名等）不得因 safetyLevel 被 core 豁免
    const externalTool = fakeTool('filesystem.read_file', 'external');
    expect(isToolAllowedInMode(externalTool, 'agent', 'core')).toBe(false);
    expect(isToolAllowedInMode(externalTool, 'plan', 'core')).toBe(false);
    expect(isToolAllowedInMode(externalTool, 'ask', 'core')).toBe(false);
    const mcpTool = { ...fakeTool('filesystem.read_file', 'external'), isMcp: true };
    expect(isToolAllowedInMode(mcpTool, 'agent', 'core')).toBe(true);
    expect(isToolAllowedInMode(mcpTool, 'plan', 'core')).toBe(false);
    expect(isToolAllowedInMode(mcpTool, 'ask', 'core')).toBe(false);

    // 默认 core 下大仓库理解工具可见；browser_* 别名不进入默认工具面
    expect(CORE_TOOLS.has('get_repo_map')).toBe(true);
    expect(CORE_TOOLS.has('search_knowledge')).toBe(true);
    for (const alias of [
      'browser_navigate', 'browser_evaluate', 'browser_screenshot', 'browser_console',
      'browser_click', 'browser_type', 'browser_wait_for',
    ]) {
      expect(
        isToolAllowedInMode(fakeTool(alias, 'external'), 'agent', 'core'),
        alias,
      ).toBe(false);
    }

    const askTool = fakeTool('ask_user_question', 'external', true);
    expect(isToolAllowedInMode(askTool, 'plan', 'core')).toBe(true);
    expect(isToolAllowedInMode(askTool, 'ask', 'core')).toBe(false);
  });

  it('[WP-03] 编辑上下文生产 Hook 可生成并注入 <edit_context>', async () => {
    const root = await mkdtemp(join(tmpdir(), 'devseeker-accept-ectx-'));
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(
        join(root, 'src', 'a.ts'),
        'export function alpha(x: number): number {\n  return x + 1;\n}\n',
        'utf-8',
      );
      await writeFile(join(root, 'src', 'b.ts'), 'export const BETA = 1;\n', 'utf-8');

      const rawCall = {
        id: 'c1',
        name: 'search_replace',
        argsRaw: JSON.stringify({ file_path: 'src/a.ts' }),
      };
      const xml = await buildEditContextForTurn([rawCall], root, undefined, {
        graph: {
          findSymbolsByFile: (fp) =>
            fp === 'src/a.ts'
              ? [{ name: 'alpha', kind: 'function', filePath: fp, startLine: 1 }]
              : [],
        },
      });
      expect(xml).toBeTruthy();
      expect(xml).toContain('<edit_context file="src/a.ts">');
      expect(xml).toContain('alpha');
      expect(xml).toContain('<nearby_exports>');
      expect(xml).toContain('BETA');

      const unavailable = await buildEditContextForTurn([rawCall], root, undefined, {});
      expect(unavailable).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('[WP-04] 测试完整性检查拦截删除/跳过/削弱并放行正常新增', () => {
    expect(
      evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: TEST_BASELINE, current: null })
        .map((v) => v.kind),
    ).toEqual(['deleted']);

    const skipped = TEST_BASELINE.replace("it('adds'", "it.skip('adds'");
    expect(
      evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: TEST_BASELINE, current: skipped })
        .map((v) => v.kind),
    ).toContain('skip-added');

    const weakened = TEST_BASELINE.replace(' expect(sub(3, 1)).toBe(2);', '');
    expect(
      evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: TEST_BASELINE, current: weakened })
        .map((v) => v.kind),
    ).toContain('assertion-count-reduced');

    const more = `${TEST_BASELINE}\nit('mul', () => { expect(mul(2, 3)).toBe(6); });`;
    expect(
      evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: TEST_BASELINE, current: more }),
    ).toEqual([]);
  });

  it('[WP-05] Prompt variant 覆盖多模型并保持版本可追溯', () => {
    expect(selectVariant('deepseek-v4-pro').id).toBe('deepseek');
    expect(selectVariant('claude-sonnet-4-6').id).toBe('anthropic');
    expect(selectVariant('gpt-4o').id).toBe('openai');
    expect(selectVariant('custom-model', 'anthropic').id).toBe('anthropic');

    expect(PROMPT_BUILDER_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const prompt = PromptBuilder.build({
      mode: 'agent',
      skills: [],
      selectedRules: [],
      allRules: [],
      memories: [],
      modelId: 'claude-sonnet-4-6',
      providerType: 'anthropic',
    });
    expect(prompt.L0).toContain('Model-specific Notes (Claude)');
  });

  it('[WP-06] apply_patch 支持多文件解析/内存求值与统一目标提取', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/new.ts',
      '+export const x = 1;',
      '*** Update File: src/a.ts',
      '@@',
      '-const a = 1;',
      '+const a = 2;',
      '*** Delete File: src/old.ts',
      '*** End Patch',
    ].join('\n');
    const parsed = parseApplyPatch(patch);
    expect(parsed.operations.map((o) => o.kind)).toEqual(['add', 'update', 'delete']);
    expect(extractEditTargets('apply_patch', { patch })).toEqual([
      'src/new.ts',
      'src/a.ts',
      'src/old.ts',
    ]);
    expect(EDIT_TOOL_NAMES.has('apply_patch')).toBe(true);

    const before = new Map<string, string>([
      ['src/a.ts', 'const a = 1;\n'],
      ['src/old.ts', 'old\n'],
    ]);
    const changes = applyParsedPatch(parsed, (p) => before.get(p) ?? null);
    expect(changes.map((c) => [c.path, c.kind])).toEqual([
      ['src/new.ts', 'add'],
      ['src/a.ts', 'update'],
      ['src/old.ts', 'delete'],
    ]);
    expect(changes[1]!.after).toBe('const a = 2;\n');
  });

  it('[WP-07] 检索查询扩展生效且召回夹具 ≥100 条真实路径', () => {
    expect(extractQueryIdentifiers('修复 read_file 的截断逻辑')).toContain('read_file');
    const expand = createSymbolQueryExpander();
    expect(expand('修复 read_file 的截断逻辑')).toEqual(['read_file']);
    expect(expand('修复文件读取问题')).toEqual([]);

    const fixture = JSON.parse(
      readFileSync(join(REPO_ROOT, 'bench', 'recall', 'queries.json'), 'utf8'),
    ) as {
      k: number;
      queries: Array<{ id: string; query: string; relevantPaths: string[] }>;
    };
    expect(fixture.k).toBe(10);
    expect(fixture.queries.length).toBeGreaterThanOrEqual(100);
    const missing: string[] = [];
    for (const q of fixture.queries) {
      for (const p of q.relevantPaths) {
        if (!existsSync(join(REPO_ROOT, p))) missing.push(`${q.id} → ${p}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('[WP-08] 任务台账结构化状态与自动 Review 合约', () => {
    const ledger = new TaskLedger('/ws');
    ledger.setObjective('重构登录模块');
    ledger.setConstraintsFromInput('必须保持 API 兼容，不要修改测试文件');
    ledger.addEvidence('src/a.ts', 10, 30);
    ledger.addAssumption('旧接口仍被外部调用');
    ledger.addDecision('先加适配层再迁移');
    ledger.addOpenQuestion('是否需要迁移历史数据？');
    const rendered = ledger.render();
    expect(rendered).toContain('<task_state');
    expect(rendered).toContain('constraints:');
    expect(rendered).toContain('evidence: src/a.ts#L10-L30');
    expect(rendered).toContain('assumptions:');
    expect(rendered).toContain('decisions:');
    expect(rendered).toContain('open_questions:');
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(1000);

    const prompt = buildAutoReviewPrompt({
      taskGoal: '重构登录模块',
      changedFiles: ['src/a.ts', 'src/b.ts'],
    });
    expect(prompt).toContain('src/a.ts, src/b.ts');
    expect(prompt).toContain('Blocking');
    expect(formatAutoReviewMessage('结论：LGTM')).toContain('<auto_review>');
  });

  it('[WP-09] 记忆去重合并/命中衰减/被取代过滤', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'devseeker-accept-mem-ws-'));
    const global = await mkdtemp(join(tmpdir(), 'devseeker-accept-mem-gl-'));
    try {
      const store = new MemoryStore({ workspaceRoot: ws, globalRoot: global });
      const first = await store.create({
        title: '流式解析坑',
        content: 'reasoning_content 可能为空',
        category: 'common_pitfalls_experience',
        keywords: ['stream', 'reasoning'],
        source: 'user',
      });
      const merged = await store.create({
        title: ' 流式解析坑 ',
        content: 'reasoning_content 可能为空，需要补空串',
        category: 'common_pitfalls_experience',
        keywords: ['stream', 'extra'],
        source: 'extraction',
      });
      expect(merged.id).toBe(first.id);
      expect(await store.list()).toHaveLength(1);

      await store.recordHits([first.id], 1000);
      const reloaded = new MemoryStore({ workspaceRoot: ws, globalRoot: global });
      expect((await reloaded.getById(first.id))?.hitCount).toBe(1);
    } finally {
      await rm(ws, { recursive: true, force: true }).catch(() => undefined);
      await rm(global, { recursive: true, force: true }).catch(() => undefined);
    }

    const base = 1_700_000_000_000;
    const fresh = memoryRecord({ id: 'fresh', updatedAt: base, confidence: 1 });
    const old = memoryRecord({ id: 'old', updatedAt: base - 90 * 86_400_000, confidence: 0.2 });
    const dead = memoryRecord({ id: 'dead', updatedAt: base, supersededBy: 'fresh' });
    expect(sortRecordsByDecay([old, dead, fresh], base).map((r) => r.id)).toEqual(['fresh', 'old']);

    const result = searchMemories(
      [
        memoryRecord({ id: 'live', title: '缓存策略', content: '使用 LRU' }),
        memoryRecord({ id: 'gone', title: '缓存策略', content: '使用 FIFO', supersededBy: 'live' }),
      ],
      { depth: 'shallow', query: '缓存策略' },
    );
    if (result.kind !== 'hits') throw new Error('expected hits');
    expect(result.hits.map((h) => h.record.id)).toEqual(['live']);
  });

  it('[WP-10] OS 沙箱默认禁网/enforce 失败关闭，MCP 支持 SSE 与 HTTP transport', () => {
    expect(resolveOsSandboxBackend({ mode: 'off', commandExists: () => true }, 'linux')).toBe('none');
    expect(
      resolveOsSandboxBackend({ mode: 'auto', commandExists: (c) => c === 'bwrap' }, 'linux'),
    ).toBe('bwrap');

    const spec = buildOsSandboxSpawn({
      backend: 'bwrap',
      shell: '/bin/sh',
      shellArgs: ['-c', 'echo hi'],
      cwd: '/ws',
      workspaceRoot: '/ws',
    });
    expect(spec.args).toEqual(
      expect.arrayContaining(['--ro-bind', '/', '/', '--bind', '/ws', '/ws', '--unshare-net']),
    );
    const net = buildOsSandboxSpawn({
      backend: 'bwrap',
      shell: '/bin/sh',
      shellArgs: ['-c', 'curl x'],
      cwd: '/ws',
      workspaceRoot: '/ws',
      allowNetwork: true,
    });
    expect(net.args).not.toContain('--unshare-net');

    expect(() =>
      buildOsSandboxSpawnForOptions({
        options: { mode: 'enforce', commandExists: () => false },
        shell: '/bin/sh',
        shellArgs: ['-c', 'echo hi'],
        cwd: '/ws',
        workspaceRoot: '/ws',
        platformOverride: 'linux',
      }),
    ).toThrow(OsSandboxUnavailableError);

    expect(typeof SseTransport).toBe('function');
    expect(typeof StreamableHttpTransport).toBe('function');
    const parsed = parseMcpConfig({
      mcpServers: {
        remoteSse: { transport: 'sse', url: 'https://example.test/sse' },
        remoteHttp: { transport: 'http', url: 'https://example.test/mcp' },
      },
    });
    expect(parsed.config.servers.map((s) => `${s.name}:${s.transport}`)).toEqual([
      'remoteSse:sse',
      'remoteHttp:http',
    ]);
  });

  it('[WP-11] Headless Runtime 工具面与 Entry 可用', () => {
    expect(typeof HeadlessAgentRuntime).toBe('function');
    const registry = createHeadlessToolRegistry();
    for (const name of ['read_file', 'write_file', 'search_replace', 'apply_patch', 'bash']) {
      expect(registry.has(name), name).toBe(true);
    }
  });

  it('[WP-12] loop/panel 拆分保持兼容导出与多目标写入解析', () => {
    expect(resolveGroupConcurrency([{ name: 'Agent' }], 8, 4)).toBe(8);
    const truncated = truncateArgsRawForHistory(
      JSON.stringify({ command: 'x'.repeat(12000) }),
      'bash',
    );
    const parsed = JSON.parse(truncated) as Record<string, unknown>;
    expect(typeof parsed['_truncated']).toBe('string');

    const patch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-a',
      '+b',
      '*** Delete File: src/b.ts',
      '*** End Patch',
    ].join('\n');
    const targets = resolveWriteTargets('apply_patch', { patch }, '/ws');
    expect(targets.map((t) => t.relPath)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(targets[0]!.absPath).toBe(join('/ws', 'src/a.ts'));
    expect(resolveWriteTargets('write_file', { file_path: '../x' }, '/ws')).toEqual([]);
  });
});
