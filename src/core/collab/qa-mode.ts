/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 问答模式工具集（FR-1.1）—— **严格白名单**，不是黑名单。
 *
 * ## 为什么必须用白名单
 *
 * P3 的 `isDelegateBlockedFor` 是**黑名单**思路：只拦 `DELEGATE_BLOCKED_TOOLS`
 * 里的工具。它带来一个已知缺口——`group_create` / `group_send` 不在黑名单里，
 * 在 qa 模式下会被放行。
 *
 * 问答模式的定位是「只读 + 网络搜索」，**任何未明确允许的工具都不该能用**。
 * 所以这里反过来：列全允许的，其余一律拦。
 *
 * ## 边界
 *
 * - 允许：读文件 / 搜代码 / LSP 查询 / 读 git / 搜索网页 / 读记忆
 * - 拒绝：所有写工具、终端执行、子代理派生、todo、skill、switch_mode
 *
 * 本文件不 import vscode，纯数据 + 纯函数。
 */

/**
 * 问答模式允许的工具名（全小写）。
 *
 * 每一项都对应 `src/core/tools/` 下真实存在的工具文件：
 * `read_file` / `search_codebase` / `grep_code` / `get_repo_map` /
 * `document_symbol` / `workspace_symbol` / `goto_definition` /
 * `find_references` / `hover` / `type_definition` / `goto_implementation` /
 * `call_hierarchy` / `get_problems` / `git` / `fetch_rules` /
 * `get_terminal_output` / `search_knowledge` / `search_memory` /
 * `search_web` / `fetch_content`
 */
export const QA_ALLOWED_TOOLS: readonly string[] = [
  // ── 读文件与搜索 ──
  'read_file',
  'search_codebase',
  'grep_code',
  'get_repo_map',
  // ── LSP 查询 ──
  'document_symbol',
  'workspace_symbol',
  'goto_definition',
  'find_references',
  'hover',
  'type_definition',
  'goto_implementation',
  'call_hierarchy',
  // ── 诊断与版本控制（只读） ──
  'get_problems',
  'git',
  'get_terminal_output',
  // ── 规则与记忆（只读） ──
  'fetch_rules',
  'search_knowledge',
  'search_memory',
  // ── 网络（FR-1.1 R2：问答模式支持联网搜索） ──
  'search_web',
  'fetch_content',
];

/** 预计算的集合，避免每次过滤都线性扫描 */
const QA_ALLOWED_SET: ReadonlySet<string> = new Set(QA_ALLOWED_TOOLS);

/** 该工具在问答模式下是否允许 */
export function isQaAllowed(toolName: string): boolean {
  return QA_ALLOWED_SET.has(toolName.trim().toLowerCase());
}

/**
 * 该工具在问答模式下是否应被拦截。
 *
 * 语义上是 `!isQaAllowed()`，单独导出是为了让调用点读起来像"守卫"。
 */
export function shouldBlockInQaMode(toolName: string): boolean {
  return !isQaAllowed(toolName);
}

/** 从工具列表中过滤出问答模式可用的（保持原顺序） */
export function filterQaTools<T extends { name: string }>(tools: readonly T[]): T[] {
  return tools.filter((t) => isQaAllowed(t.name));
}

/**
 * 写工具清单（用于给出**可解释的拒绝理由**）。
 *
 * 用户在问答模式里要求改代码时，不该只说"工具不可用"，而应该说
 * "问答模式不改文件，切到专家模式就能动手"。
 */
export const QA_WRITE_TOOLS: readonly string[] = [
  'write_file',
  'append_file',
  'search_replace',
  'delete_file',
  'streaming_file_writer',
];

/** 被拦的是不是"写工具"（决定提示文案） */
export function isQaBlockedWriteTool(toolName: string): boolean {
  return QA_WRITE_TOOLS.includes(toolName.trim().toLowerCase());
}

/**
 * 生成拒绝理由（按工具类别给不同引导）。
 *
 * @returns `null` = 该工具允许，无需理由
 */
export function explainQaBlock(toolName: string): string | null {
  const name = toolName.trim().toLowerCase();
  if (isQaAllowed(name)) return null;

  if (isQaBlockedWriteTool(name)) {
    return '问答模式不修改工作区文件。需要用底部模式下拉切到「专家模式」即可动手，本对话会保留。';
  }
  if (name === 'bash' || name === 'vscode_terminal' || name === 'terminal_pool') {
    return '问答模式不执行命令。切到「专家模式」可执行终端命令。';
  }
  if (name === 'agent' || name === 'create_agent') {
    return '问答模式不创建子智能体。切到「团队模式」可组建团队。';
  }
  return `问答模式下不可用工具「${toolName}」。`;
}
