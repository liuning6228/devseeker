/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11 · Headless Agent Runtime。
 *
 * 把「工具注册 + TaskLoop 装配 + 单任务执行」从 VSCode Panel 中抽成可复用边界：
 * - CLI / evals / CI 共用同一 runtime；
 * - 不依赖 vscode（工具集使用 HeadlessBashTool 而非 VSCodeTerminalManager）。
 */

import type { IProvider } from '../../providers/base.js';
import type { Message } from '../../providers/types.js';
import type { TaskEvent } from '../task/events.js';
import {
  TaskLoop,
  type TaskLoopConfig,
} from '../task/loop.js';
import { ToolRegistry } from '../tools/registry.js';
import { ReadFileTool } from '../tools/read_file.js';
import { WriteFileTool } from '../tools/write_file.js';
import { AppendFileTool } from '../tools/append_file.js';
import { DeleteFileTool } from '../tools/delete_file.js';
import { SearchReplaceTool } from '../tools/search_replace.js';
import { ApplyPatchTool } from '../tools/apply_patch.js';
import { ListDirTool } from '../tools/list_dir.js';
import { GrepCodeTool } from '../tools/grep_code.js';
import { HeadlessBashTool } from '../tools/headless-bash.js';

export const DEFAULT_HEADLESS_SYSTEM_PROMPT =
  'You are DevSeeker, a careful software engineer. Read files before editing; run verification before claiming completion.';

export interface HeadlessToolRegistryOptions {
  includeBash?: boolean;
  includeGrep?: boolean;
}

/** 构建不依赖 VSCode 的 headless 工具集 */
export function createHeadlessToolRegistry(opts: HeadlessToolRegistryOptions = {}): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(new ReadFileTool());
  registry.register(new WriteFileTool());
  registry.register(new AppendFileTool());
  registry.register(new DeleteFileTool());
  registry.register(new SearchReplaceTool());
  registry.register(new ApplyPatchTool());
  registry.register(new ListDirTool());
  if (opts.includeGrep !== false) registry.register(new GrepCodeTool());
  if (opts.includeBash !== false) registry.register(new HeadlessBashTool());
  return registry;
}

export interface HeadlessAgentRuntimeOptions {
  provider: IProvider;
  workspaceRoot: string;
  systemPrompt?: string;
  maxTurns?: number;
  toolRegistry?: ToolRegistry;
  onEvent?: (event: TaskEvent) => void;
  verification?: TaskLoopConfig['verification'];
  review?: TaskLoopConfig['review'];
  codebaseIndex?: TaskLoopConfig['codebaseIndex'];
  editContext?: TaskLoopConfig['editContext'];
  requestLimits?: TaskLoopConfig['requestLimits'];
  contextManager?: TaskLoopConfig['contextManager'];
  sampling?: TaskLoopConfig['sampling'];
  thinking?: TaskLoopConfig['thinking'];
  reasoningEffort?: TaskLoopConfig['reasoningEffort'];
  modelOverride?: TaskLoopConfig['modelOverride'];
}

export interface HeadlessRunResult {
  ok: boolean;
  finalAssistantText: string;
  toolCallCount: number;
  errorCode?: string;
  errorMessage?: string;
}

export class HeadlessAgentRuntime {
  readonly loop: TaskLoop;
  private toolCallsInRun = 0;

  constructor(opts: HeadlessAgentRuntimeOptions) {
    const cfg: TaskLoopConfig = {
      provider: opts.provider,
      toolRegistry: opts.toolRegistry ?? createHeadlessToolRegistry(),
      systemPrompt: opts.systemPrompt ?? DEFAULT_HEADLESS_SYSTEM_PROMPT,
      workspaceRoot: opts.workspaceRoot,
      maxTurns: opts.maxTurns ?? 50,
      onEvent: (event: TaskEvent) => {
        if (event.type === 'tool_exec_start') this.toolCallsInRun++;
        opts.onEvent?.(event);
      },
      ...(opts.verification ? { verification: opts.verification } : {}),
      ...(opts.review ? { review: opts.review } : {}),
      ...(opts.codebaseIndex ? { codebaseIndex: opts.codebaseIndex } : {}),
      ...(opts.editContext ? { editContext: opts.editContext } : {}),
      ...(opts.requestLimits ? { requestLimits: opts.requestLimits } : {}),
      ...(opts.contextManager ? { contextManager: opts.contextManager } : {}),
      ...(opts.sampling ? { sampling: opts.sampling } : {}),
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts.modelOverride ? { modelOverride: opts.modelOverride } : {}),
    };
    this.loop = new TaskLoop(cfg);
  }

  /** 执行一轮用户任务（可多次调用，共享同一 loop 会话历史） */
  async run(prompt: string, images?: readonly string[]): Promise<HeadlessRunResult> {
    this.toolCallsInRun = 0;
    const result = await this.loop.send(prompt, images);
    const history = this.loop.getHistorySnapshot();
    return {
      ok: result.ok,
      finalAssistantText: lastAssistantText(history),
      toolCallCount: this.toolCallsInRun,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
    };
  }

  abort(): void {
    this.loop.abort();
  }

  getHistorySnapshot(): Message[] {
    return this.loop.getHistorySnapshot();
  }
}


function lastAssistantText(history: readonly Message[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.role !== 'assistant') continue;
    if (typeof m.content === 'string' && m.content.trim()) return m.content;
  }
  return '';
}
