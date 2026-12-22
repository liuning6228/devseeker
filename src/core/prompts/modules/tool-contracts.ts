/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Prompt Module: `tool_use_strategy`（L0） + `buildToolContracts()`（L1）
 *
 * V3 · M2 重构：
 * 旧实现是**手写的全量工具契约清单**放在 L0，与 `ToolRegistry` 的真实
 * schema 构成「双份真相」——新增 `todo_write` 时曾漏改，导致 Tasks 面板
 * 长期无数据；反过来，工具档位 `core` 隐藏了部分工具，手写清单仍会把
 * 它们写进 prompt，模型于是反复调用一个本轮不存在的工具。
 *
 * 现拆成两半：
 *   1. `TOOL_USE_STRATEGY_MODULE`（L0）：与工具集无关的使用纪律，永不变，
 *      保住 Prompt Cache 前缀。
 *   2. `buildToolContracts(schemas)`（L1）：由真实 registry schema 生成，
 *      随 mode / 工具档位变化，天然不会漂移。
 */

export const TOOL_USE_STRATEGY_MODULE = [
  '# Tool Use',
  '',
  "Tools come from this request's `tools` schema — the single source of truth; never assume a tool exists from prompt/memory.",
  '',
  '- `search_replace`: small edits; `write_file`: new/full rewrites; `apply_patch`: multi-file Add/Update/Delete; `append_file`: long writes.',
  '- Prefer `apply_patch` for multi-file changes with small contextual hunks.',
  '- Never write `read_file` line prefixes (`  N→`) to disk.',
].join('\n');

/** `buildToolContracts` 接受的最小 schema 形状（结构兼容 provider `ToolSchema`）。 */
export interface ToolContractInput {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

/** 描述截断长度：契约清单只需够辨认，长描述由 tools schema 承载。 */
const MAX_DESCRIPTION_CHARS = 140;
/** 可选参数最多列出的个数，避免签名行过长。 */
const MAX_OPTIONAL_PARAMS = 3;

function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_DESCRIPTION_CHARS) return flat;
  const cut = flat.slice(0, MAX_DESCRIPTION_CHARS);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  if (stop > 60) return cut.slice(0, stop + 1);
  return `${cut.trimEnd()}…`;
}

function renderSignature(tool: ToolContractInput): string {
  const params = tool.parameters ?? {};
  const required = Array.isArray(params.required) ? (params.required as unknown[]) : [];
  const props = (params.properties ?? {}) as Record<string, unknown>;
  const requiredNames = required.filter((n): n is string => typeof n === 'string');
  const optionalNames = Object.keys(props)
    .filter((k) => !requiredNames.includes(k))
    .slice(0, MAX_OPTIONAL_PARAMS)
    .map((k) => `${k}?`);
  return `(${[...requiredNames, ...optionalNames].join(', ')})`;
}

/**
 * 由真实 registry schema 生成 L1 工具契约清单。
 *
 * - 空列表返回空串（调用方 `join('\n\n')` 时自动忽略）
 * - 输出按传入顺序排列；调用方负责稳定排序（registry 注册顺序即稳定）
 * - 生成结果只含 name / 必填参数 / 首句描述，token 成本 ≈ 每工具 30 字符
 */
export function buildToolContracts(tools: readonly ToolContractInput[]): string {
  if (tools.length === 0) return '';
  const lines = tools.map((tool) => {
    const desc = tool.description ? ` — ${firstSentence(tool.description)}` : '';
    return `- \`${tool.name}${renderSignature(tool)}\`${desc}`;
  });
  return [
    `# Tool Contracts (${tools.length} tools, generated from the live registry)`,
    '',
    'Call only the tools listed below; arguments must match the declared schema.',
    '',
    ...lines,
  ].join('\n');
}
