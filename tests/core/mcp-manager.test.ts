/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import { McpManager, type McpRegistryLike } from '../../src/core/mcp/mcp-manager.js';
import type { McpConfigLoadResult, McpServerConfig } from '../../src/core/mcp/config.js';
import type { McpServerStatus } from '../../src/core/mcp/registry.js';
import type { ITool } from '../../src/core/tools/types.js';
import { ToolRegistry } from '../../src/core/tools/registry.js';

function fakeTool(name: string): ITool<Record<string, unknown>, { ok: boolean; content: string }> {
  return {
    name,
    description: 'fake',
    parameters: { type: 'object', properties: {} },
    safetyLevel: 'external',
    async execute() { return { ok: true, content: 'ok' }; },
  };
}

function fakeRegistry(servers: string[]): McpRegistryLike & { stopped: boolean; startedWith: McpServerConfig[] } {
  const state = {
    stopped: false,
    startedWith: [] as McpServerConfig[],
    async start(configs: McpServerConfig[]) {
      state.startedWith = configs;
    },
    async stop() {
      state.stopped = true;
    },
    listTools() {
      return servers.map((n) => fakeTool(n));
    },
    getStatuses(): McpServerStatus[] {
      return servers.map((name) => ({ name, state: 'ready' as const, toolCount: 1, failureCount: 0 }));
    },
  };
  return state;
}

function okConfig(servers: McpServerConfig[]): McpConfigLoadResult {
  return { config: { servers, warnings: [] } };
}

describe('WP-11 · McpManager', () => {
  it('未信任工作区跳过加载且不启动 registry', async () => {
    const registry = new ToolRegistry();
    let called = false;
    const mgr = new McpManager({
      workspaceRoot: '/ws',
      isTrusted: () => false,
      loadConfigFile: async () => { called = true; return okConfig([]); },
    });
    const res = await mgr.reload(registry);
    expect(res.skippedReason).toBe('untrusted-workspace');
    expect(called).toBe(false);
    expect(registry.list()).toHaveLength(0);
  });

  it('reload 注册 MCP 工具，再次 reload 注销旧工具并替换，stop 清理全部', async () => {
    const registry = new ToolRegistry();
    let generation = 0;
    const created: Array<ReturnType<typeof fakeRegistry>> = [];
    const mgr = new McpManager({
      workspaceRoot: '/ws',
      isTrusted: true,
      loadConfigFile: async () => {
        generation++;
        return okConfig([{
          name: `srv${generation}`,
          transport: 'http',
          url: `http://127.0.0.1:${generation}/mcp`,
        }]);
      },
      createRegistry: () => {
        const r = fakeRegistry(generation === 1 ? ['s1.read', 's1.write'] : ['s2.read']);
        created.push(r);
        return r;
      },
    });

    const r1 = await mgr.reload(registry);
    expect(r1).toMatchObject({ servers: 1, tools: 2 });
    expect(registry.has('s1.read')).toBe(true);
    expect(registry.has('s1.write')).toBe(true);
    expect(mgr.getStatuses()[0]?.state).toBe('ready');

    const r2 = await mgr.reload(registry);
    expect(created[0]!.stopped).toBe(true);
    expect(registry.has('s1.read')).toBe(false);
    expect(registry.has('s1.write')).toBe(false);
    expect(registry.has('s2.read')).toBe(true);
    expect(r2.tools).toBe(1);

    await mgr.stop(registry);
    expect(created[1]!.stopped).toBe(true);
    expect(registry.has('s2.read')).toBe(false);
    expect(mgr.getStatuses()).toEqual([]);
  });

  it('配置缺失静默跳过（missing-config）', async () => {
    const registry = new ToolRegistry();
    const mgr = new McpManager({
      workspaceRoot: '/ws',
      isTrusted: true,
      loadConfigFile: async () => ({
        config: { servers: [], warnings: [] },
        errorCode: 'CONFIG.LOAD.FILE_MISSING',
        errorMessage: 'missing',
      }),
    });
    const res = await mgr.reload(registry);
    expect(res.skippedReason).toBe('missing-config');
    expect(registry.list()).toHaveLength(0);
  });
});
