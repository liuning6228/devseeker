/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-11 · TaskLoop 编辑后钩子（从 loop.ts 拆出）：
 * - 编辑后 LSP 诊断注入
 * - 编辑上下文构建（符号/同级导出）
 * - 编辑后 import/require 符号引用验证
 */

import type { ToolCall } from '../../providers/types.js';
import type { TaskLoopConfig } from './loop-config.js';
import type { MessageHistory } from './history.js';
import { EDIT_TOOL_NAMES, extractEditTargets } from '../tools/edit-tools.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('task.edit-hooks');

/**
 * §8.13 · 编辑后 LSP Diagnostics 自动拉取 + **注入**。
 * search_replace / write_file 成功后等待 200ms 让 LSP 增量编译，然后拉取诊断
 * 并追加到最后一条 tool result 的 content 末尾。
 */
export async function injectPostEditDiagnostics(
  rawCalls: readonly ToolCall[],
  workspaceRoot: string | undefined,
  history: MessageHistory,
): Promise<void> {
  if (!workspaceRoot) return;
  // 检查是否有编辑工具（EDIT_TOOL_NAMES 为单一事实源，含 append_file / delete_file）
  const editCalls = rawCalls.filter(c => EDIT_TOOL_NAMES.has(c.name));
  if (editCalls.length === 0) return;

  // 仅限 VSCode extension host 环境，import * as vscode 时做 dynamic import 保护
  let diagnosticsModule: typeof import('../lsp/vscode-bridge.js') | undefined;
  try {
    diagnosticsModule = await import('../lsp/vscode-bridge.js');
  } catch {
    return; // 非 VSCode 环境（测试），跳过
  }

  // 等待 LSP 完成增量解析
  await new Promise(r => setTimeout(r, 200));

  const allParts: string[] = [];
  for (const call of editCalls) {
    // 解析编辑目标路径（含多文件 apply_patch）
    let targets: string[] = [];
    try {
      const parsed = JSON.parse(call.argsRaw) as Record<string, unknown>;
      targets = extractEditTargets(call.name, parsed);
    } catch {
      continue;
    }
    for (const rawTarget of targets) {
      const fp = rawTarget;
      const { isAbsolute, resolve } = await import('node:path');
      const filePath = isAbsolute(fp) ? fp : resolve(workspaceRoot, fp);
      const diags = diagnosticsModule.getDiagnosticsForFile(filePath);
      const formatted = diagnosticsModule.formatDiagnostics(diags);
      if (formatted) allParts.push(formatted);
    }
  }

  // 将诊断信息追加到最后一条 tool result 末尾
  if (allParts.length > 0) {
    const appendix = allParts.join('\n');
    history.appendToLastToolResult(appendix);
    log.info(
      { diagnosticsCount: allParts.length },
      '[Diagnostics] injected LSP diagnostics after edit',
    );
  }
}

// ─────────── §8.15.1 · 编辑上下文注入 ───────────

/**
 * 为本轮工具调用构建编辑上下文 XML。
 * 扫描 rawCalls 中的编辑工具（search_replace / write_file），
 * 提取目标文件路径，调用 retrieveEditContext 获取符号/导出信息。
 *
 * @returns XML 字符串，或 null（无编辑工具/无可注入内容）
 */
export async function buildEditContextForTurn(
  rawCalls: readonly ToolCall[],
  workspaceRoot: string | undefined,
  codebaseIndex: TaskLoopConfig['codebaseIndex'],
  editContext?: TaskLoopConfig['editContext'],
): Promise<string | null> {
  if (!workspaceRoot) return null;
  if (!codebaseIndex && !editContext?.graph?.findSymbolsByFile && !editContext?.getDocumentSymbols) {
    return null;
  }

  // 收集编辑工具的目标文件路径
  const targetFiles = new Set<string>();
  for (const call of rawCalls) {
    // delete_file 无需检索编辑上下文（目标文件将被删除）
    if (!EDIT_TOOL_NAMES.has(call.name) || call.name === 'delete_file') continue;
    try {
      const parsed = JSON.parse(call.argsRaw) as Record<string, unknown>;
      for (const fp of extractEditTargets(call.name, parsed)) targetFiles.add(fp);
    } catch {
      continue;
    }
  }
  if (targetFiles.size === 0) return null;

  const { retrieveEditContext, formatEditContext } = await import(
    '../index/edit-context-retriever.js'
  );

  const allContexts: string[] = [];
  const TEXT_TOKENS = 2000;
  let usedTokens = 0;
  let omitted = 0;
  for (const fp of targetFiles) {
    try {
      const ctx = await retrieveEditContext(fp, workspaceRoot, codebaseIndex, {
        ...(editContext?.graph ? { graph: editContext.graph } : {}),
        ...(editContext?.getDocumentSymbols ? { getDocumentSymbols: editContext.getDocumentSymbols } : {}),
      });
      if (!ctx) continue;
      const block = formatEditContext(ctx);
      const tokens = Math.ceil(block.length / 4);
      if (allContexts.length > 0 && usedTokens + tokens > TEXT_TOKENS) {
        omitted++;
        continue;
      }
      allContexts.push(block);
      usedTokens += tokens;
    } catch {
      continue; // 检索失败不阻塞编辑
    }
  }
  if (omitted > 0) {
    allContexts.push(`<edit_context_note>另有 ${omitted} 个编辑目标因上下文预算省略；可按需 read_file 查看。</edit_context_note>`);
  }
  return allContexts.length > 0 ? allContexts.join('\n') : null;
}

// ─────────── §8.15.2 · 编辑后符号验证 ───────────

/**
 * 编辑后符号验证注入。
 * 对成功执行的 search_replace / write_file，检查 import/require 的符号
 * 是否在目标模块中有导出，将验证警告追加到最后一条 tool result 末尾。
 */
export async function injectPostEditVerification(
  rawCalls: readonly ToolCall[],
  workspaceRoot: string,
  codebaseIndex: Exclude<TaskLoopConfig['codebaseIndex'], undefined>,
  history: MessageHistory,
): Promise<void> {
  // delete_file 不参与引用验证（目标文件已不存在，verifyReferences 无意义）
  const editCalls = rawCalls.filter(c => EDIT_TOOL_NAMES.has(c.name) && c.name !== 'delete_file');
  if (editCalls.length === 0) return;

  const { verifyReferences, formatReferenceIssues } = await import(
    '../index/codebase-index.js'
  );

  // 只验证成功编辑工具的目标文件（含多文件 apply_patch）
  const verifiedFiles = new Set<string>();
  const allIssues: string[] = [];

  for (const call of editCalls) {
    let targets: string[] = [];
    try {
      const parsed = JSON.parse(call.argsRaw) as Record<string, unknown>;
      targets = extractEditTargets(call.name, parsed);
    } catch {
      continue;
    }
    for (const fp of targets) {
      const { isAbsolute, relative, resolve } = await import('node:path');
      const filePath = isAbsolute(fp) ? resolve(fp) : resolve(workspaceRoot, fp);
      // 避免同一个文件多次验证（可能有多个编辑工具修改同一文件）
      const relPath = relative(workspaceRoot, filePath).replace(/\\/g, '/');
      if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) continue;
      if (verifiedFiles.has(relPath)) continue;
      verifiedFiles.add(relPath);

      try {
        const issues = await verifyReferences(relPath, workspaceRoot, codebaseIndex);
        if (issues.length > 0) {
          const formatted = formatReferenceIssues(issues);
          if (formatted) allIssues.push(formatted);
        }
      } catch {
        continue; // 验证失败不阻塞编辑流程（如文件被 apply_patch 删除）
      }
    }
  }

  if (allIssues.length > 0) {
    const appendix = allIssues.join('\n');
    history.appendToLastToolResult(appendix);
    log.info(
      { verifiedFiles: verifiedFiles.size, issues: allIssues.length },
      '[Edit Verification] injected reference verification after edit',
    );
  }
}
