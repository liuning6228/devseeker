/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11 · MCP 生命周期管理器（从 Panel 拆出）：
 * - 读取 `<workspaceRoot>/.devseeker/mcp.json`
 * - 启动 McpRegistry（stdio / sse / http），把工具注册进主 ToolRegistry
 * - 支持热重载：旧 registry stop + 注销旧工具 → 重新加载/注册
 * - 未信任工作区拒绝启动（防止工作区配置拉起任意本地命令）
 */

import * as path from 'node:path';
import type { ToolRegistry } from '../tools/registry.js';
import type { ITool } from '../tools/types.js';
import type { McpServerConfig } from './config.js';
import { loadMcpConfigFile } from './config.js';
import type { McpServerStatus } from './registry.js';
import { McpRegistry } from './registry.js';
import { ErrorCodes } from '../errors/index.js';

export interface McpRegistryLike {
  start(configs: McpServerConfig[]): Promise<void>;
  stop(): Promise<void>;
  listTools(): ITool[];
  getStatuses(): McpServerStatus[];
}

export interface McpManagerOptions {
  workspaceRoot: string;
  /** 可覆盖配置路径（默认 `<workspaceRoot>/.devseeker/mcp.json`） */
  configPath?: string;
  /** false 或返回 false 表示未信任工作区 → 拒绝加载（默认 true） */
  isTrusted?: boolean | (() => boolean);
  /** 测试注入：配置加载器 */
  loadConfigFile?: typeof loadMcpConfigFile;
  /** 测试注入：registry 工厂 */
  createRegistry?: () => McpRegistryLike;
  /** 日志旁路（可选） */
  onWarning?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface McpReloadResult {
  servers: number;
  tools: number;
  statuses: McpServerStatus[];
  skippedReason?: 'untrusted-workspace' | 'missing-config' | 'load-error';
}

export class McpManager {
  private registry?: McpRegistryLike;
  private registeredToolNames: string[] = [];
  private generation = 0;

  constructor(private readonly opts: McpManagerOptions) {}

  get configPath(): string {
    return this.opts.configPath ?? path.join(this.opts.workspaceRoot, '.devseeker', 'mcp.json');
  }

  getStatuses(): McpServerStatus[] {
    return this.registry?.getStatuses() ?? [];
  }

  /** 热重载：停止旧服务 → 注销旧工具 → 读取配置 → 启动新服务并注册工具 */
  async reload(toolRegistry: ToolRegistry): Promise<McpReloadResult> {
    const gen = ++this.generation;
    await this.teardown(toolRegistry);

    const trusted = typeof this.opts.isTrusted === 'function'
      ? this.opts.isTrusted()
      : this.opts.isTrusted !== false;
    if (!trusted) {
      this.opts.onWarning?.('untrusted workspace: skip .devseeker/mcp.json', {
        configPath: this.configPath,
      });
      return { servers: 0, tools: 0, statuses: [], skippedReason: 'untrusted-workspace' };
    }

    const loader = this.opts.loadConfigFile ?? loadMcpConfigFile;
    const loaded = await loader(this.configPath, { workspaceRoot: this.opts.workspaceRoot });
    if (gen !== this.generation) return { servers: 0, tools: 0, statuses: [] };
    if (loaded.errorCode) {
      if (loaded.errorCode !== ErrorCodes.CONFIG_FILE_MISSING) {
        this.opts.onWarning?.('MCP config load failed; mcp disabled', {
          code: loaded.errorCode,
          message: loaded.errorMessage,
        });
      }
      return {
        servers: 0,
        tools: 0,
        statuses: [],
        skippedReason: loaded.errorCode === ErrorCodes.CONFIG_FILE_MISSING ? 'missing-config' : 'load-error',
      };
    }
    for (const warning of loaded.config.warnings) {
      this.opts.onWarning?.(warning, { source: 'mcp-config' });
    }
    if (loaded.config.servers.length === 0) {
      return { servers: 0, tools: 0, statuses: [] };
    }
    const registry = (this.opts.createRegistry ??
      (() => new McpRegistry({
        // 晚到/重连后的工具必须在 start() 之外再同步进主 ToolRegistry
        onToolsChanged: (tools) => this.replaceTools(toolRegistry, tools, gen),
      })))();
    await registry.start(loaded.config.servers);
    if (gen !== this.generation) {
      await registry.stop().catch(() => undefined);
      return { servers: 0, tools: 0, statuses: [] };
    }
    this.registry = registry;
    const tools = registry.listTools();
    this.replaceTools(toolRegistry, tools, gen);
    if (gen !== this.generation) {
      // 期间被新的 reload/stop 取代：由新代际独占注册状态
      return { servers: 0, tools: 0, statuses: [] };
    }
    return {
      servers: loaded.config.servers.length,
      tools: tools.length,
      statuses: registry.getStatuses(),
    };
  }

  /** 停止服务并注销已注册工具 */
  async stop(toolRegistry?: ToolRegistry): Promise<void> {
    this.generation++;
    await this.teardown(toolRegistry);
  }

  private async teardown(toolRegistry?: ToolRegistry): Promise<void> {
    const old = this.registry;
    this.registry = undefined;
    if (old) {
      try {
        await old.stop();
      } catch {
        /* ignore stop errors */
      }
    }
    if (toolRegistry) {
      for (const name of this.registeredToolNames) {
        toolRegistry.unregister(name);
      }
    }
    this.registeredToolNames = [];
  }

  /** 用 registry 当前完整工具列表替换已注册的 MCP 工具（代际守卫防止旧连接回写） */
  private replaceTools(
    toolRegistry: ToolRegistry,
    tools: readonly ITool[],
    gen: number,
  ): void {
    if (gen !== this.generation) return;
    for (const name of this.registeredToolNames) {
      toolRegistry.unregister(name);
    }
    this.registeredToolNames = [];
    for (const tool of tools) {
      toolRegistry.register(tool);
      this.registeredToolNames.push(tool.name);
    }
  }
}
