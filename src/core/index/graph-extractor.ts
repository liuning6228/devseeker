/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * GraphExtractor —— 基于 tree-sitter 的符号/调用关系提取器（P2）
 *
 * 复用 ast-chunker.ts 已加载的 tree-sitter WASM 基础设施，
 * 从源码 AST 中提取：
 *   - 符号定义（函数/类/方法/接口）
 *   - 调用关系（每个符号内部调用了哪些其他符号）
 *   - import 语句（用于跨文件解析）
 *
 * 支持语言：TypeScript/JavaScript、Python、Java、Go、Rust
 * 不支持的语言 → 返回空结果（静默降级）
 */

import {
  ensureWasmModule,
  getParser,
  extToLangId,
  type SyntaxNode,
} from './ast-chunker.js';
import { posix } from 'node:path';
import { getLogger } from '../../infra/logger.js';
import type {
  SymbolKind,
  ExtractedSymbol,
  ExtractedCall,
  ExtractedImport,
  FileExtractionResult,
} from './graph-index.js';

const log = getLogger('index.graph-extractor');

// ─────────── 语言特定配置 ───────────

/** 每种语言的「定义节点类型 → SymbolKind 映射」 */
const DEFINITION_NODES: Record<string, Record<string, SymbolKind>> = {
  ts: {
    function_declaration: 'function',
    method_definition: 'method',
    class_declaration: 'class',
    interface_declaration: 'interface',
    variable_declarator: 'function',
  },
  tsx: {
    function_declaration: 'function',
    method_definition: 'method',
    class_declaration: 'class',
    interface_declaration: 'interface',
    variable_declarator: 'function',
  },
  js: {
    function_declaration: 'function',
    method_definition: 'method',
    class_declaration: 'class',
    variable_declarator: 'function',
  },
  jsx: {
    function_declaration: 'function',
    method_definition: 'method',
    class_declaration: 'class',
    variable_declarator: 'function',
  },
  py: {
    function_definition: 'function',
    class_definition: 'class',
  },
  java: {
    method_declaration: 'method',
    class_declaration: 'class',
    interface_declaration: 'interface',
  },
  go: {
    function_declaration: 'function',
    method_declaration: 'method',
  },
  rs: {
    function_item: 'function',
    struct_item: 'class',
    impl_item: 'class',
    trait_item: 'interface',
  },
};

/** 每种语言的「调用表达式节点类型」 */
const CALL_NODE_TYPES: Record<string, string[]> = {
  ts:  ['call_expression', 'new_expression'],
  tsx: ['call_expression', 'new_expression', 'jsx_self_closing_element', 'jsx_opening_element'],
  js:  ['call_expression', 'new_expression'],
  jsx: ['call_expression', 'new_expression'],
  py:  ['call'],
  java: ['method_invocation'],
  go:  ['call_expression'],
  rs:  ['call_expression', 'macro_invocation'],
};

/** 每种语言的「import 节点类型」 */
const IMPORT_NODE_TYPES: Record<string, string[]> = {
  ts:  ['import_statement', 'export_statement'],
  tsx: ['import_statement', 'export_statement'],
  js:  ['import_statement', 'export_statement'],
  jsx: ['import_statement', 'export_statement'],
  py:  ['import_statement', 'import_from_statement'],
  java: ['import_declaration'],
  go:  ['import_spec'],
  rs:  ['use_declaration'],
};

// ─────────── 文件扩展名 → 语言 ID ───────────

function getLangId(filePath: string): string | undefined {
  return extToLangId(filePath);
}

/** 可选依赖：把 import specifier 解析成工作区相对文件（由 graph-sync 用真实文件系统提供） */
export interface GraphExtractOptions {
  resolveImport?: (fromFile: string, specifier: string) => string | undefined;
}

const TS_JS_LANGS = new Set(['ts', 'tsx', 'js', 'jsx']);
const TS_FAMILY_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const JS_TO_TS_EXT: Readonly<Record<string, string>> = {
  '.js': '.ts',
  '.jsx': '.tsx',
  '.mjs': '.mts',
  '.cjs': '.cts',
};
const FUNCTION_VALUE_TYPES = new Set([
  'arrow_function',
  'function_expression',
  'function',
  'generator_function',
]);

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** 点分/限定名取最后一段（obj.method / pkg.Func / self.foo / a::b） */
function lastSegment(raw: string): string {
  const text = raw.trim();
  const m = /(?:^|[.#:])([A-Za-z_$][\w$]*)$/.exec(text);
  return m?.[1] ?? text;
}

/** `const f = () => {}` / `const f = function () {}` 才算函数符号；普通变量声明不算 */
function isFunctionValueVariableDeclarator(node: SyntaxNode): boolean {
  return node.type === 'variable_declarator'
    && node.children.some((child) => FUNCTION_VALUE_TYPES.has(child.type));
}

/** 是否为「独立拥有自己调用集合」的嵌套定义节点（collectCalls 遇到时跳过，避免类吞方法调用） */
function isOwnedDefinitionNode(node: SyntaxNode, defTypes: Record<string, SymbolKind>): boolean {
  if (!defTypes[node.type]) return false;
  if (node.type === 'variable_declarator') return isFunctionValueVariableDeclarator(node);
  return true;
}

// ─────────── 名称提取 ───────────

/** 从定义节点中提取符号名称 */
function extractSymbolName(node: SyntaxNode): string | undefined {
  const nameTypes = new Set([
    'identifier',
    'property_identifier',
    'type_identifier',
    'field_identifier',
    'name',
  ]);
  for (const child of node.children) {
    if (nameTypes.has(child.type)) return child.text;
  }
  return undefined;
}

/** 从调用表达式中提取被调用函数名 */
function extractCalleeName(node: SyntaxNode, langId: string): string | undefined {
  // TypeScript/JavaScript: call_expression 的 function 子节点
  if (langId === 'ts' || langId === 'tsx' || langId === 'js' || langId === 'jsx') {
    for (const child of node.children) {
      if (child.type === 'identifier') return child.text;
      if (child.type === 'member_expression') {
        // a.b() → 取 b
        return extractMemberName(child);
      }
    }
  }

  // Python: call 的 function 子节点
  if (langId === 'py') {
    for (const child of node.children) {
      if (child.type === 'identifier') return child.text;
      if (child.type === 'attribute') return lastSegment(child.text);
    }
  }

  // Java: method_invocation
  if (langId === 'java') {
    // obj.foo() 的 children 里 receiver 在前、方法名在后，且 method_invocation
    // 的 name 字段就是最后一个 identifier；从后往前找，避免把 receiver 当方法名。
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i]!;
      if (child.type === 'identifier') return child.text;
    }
  }

  // Go: call_expression 的 function 子节点
  if (langId === 'go') {
    for (const child of node.children) {
      if (child.type === 'identifier') return child.text;
      if (child.type === 'selector_expression') return lastSegment(child.text);
    }
  }

  // Rust: call_expression
  if (langId === 'rs') {
    for (const child of node.children) {
      if (child.type === 'identifier') return child.text;
      if (child.type === 'field_expression' || child.type === 'scoped_identifier') {
        return lastSegment(child.text);
      }
    }
  }

  // 通用 fallback：取第一个 identifier 类型子节点
  for (const child of node.children) {
    if (child.type === 'identifier') return child.text;
  }

  return undefined;
}

/** 是否为 member/qualified 调用（obj.foo / self.run / pkg.Func） */
function isMemberCall(node: SyntaxNode, langId: string): boolean {
  if (langId === 'ts' || langId === 'tsx' || langId === 'js' || langId === 'jsx') {
    return node.children.some((c) => c.type === 'member_expression');
  }
  if (langId === 'py') {
    return node.children.some((c) => c.type === 'attribute');
  }
  if (langId === 'go') {
    return node.children.some((c) => c.type === 'selector_expression');
  }
  if (langId === 'rs') {
    return node.children.some(
      (c) => c.type === 'field_expression' || c.type === 'scoped_identifier',
    );
  }
  if (langId === 'java') {
    return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\s*\(/.test(node.text);
  }
  const head = node.text.split('(')[0] ?? '';
  return head.includes('.');
}

/** 从 member_expression (a.b.c) 中提取最后一段名称 */
function extractMemberName(node: SyntaxNode): string | undefined {
  // member_expression 结构：object . property
  // 取最后的 property_identifier
  for (let i = node.children.length - 1; i >= 0; i--) {
    const child = node.children[i];
    if (child.type === 'property_identifier' || child.type === 'identifier') {
      return child.text;
    }
  }
  return undefined;
}

// ─────────── AST 遍历 ───────────

/** 收集所有匹配指定类型的节点 */
function collectNodes(node: SyntaxNode, types: string[], result: SyntaxNode[]): void {
  if (types.includes(node.type)) {
    result.push(node);
  }
  for (const child of node.children) {
    collectNodes(child, types, result);
  }
}

/**
 * 在指定节点范围内收集调用表达式。
 *
 * - 调用表达式匹配后继续递归：`foo(bar())` / `items.map(foo)` 需要同时拿到内外层调用；
 * - 遇到嵌套定义节点（方法、内部函数、函数值变量声明）时整棵子树跳过，
 *   使调用归属最近的定义，而不是被外层 class/函数吞掉。
 */
function collectCalls(
  node: SyntaxNode,
  callTypes: string[],
  result: SyntaxNode[],
  defTypes: Record<string, SymbolKind>,
): void {
  if (callTypes.includes(node.type)) {
    result.push(node);
  }
  for (const child of node.children) {
    if (isOwnedDefinitionNode(child, defTypes)) continue;
    collectCalls(child, callTypes, result, defTypes);
  }
}

// ─────────── Import 解析 ───────────

/**
 * 相对 specifier → 工作区相对路径。
 *
 * 优先使用注入的 resolver（graph-sync 用真实文件系统探测 .js→.ts / index 文件候选）；
 * 没有 resolver 时退化为纯路径归一：TS/JS 源文件把 .js 等 specifier 映射为对应的 TS
 * 扩展名候选，其余保持原路径（至少保证目录前缀可被 findRelatedModules 匹配）。
 */
function resolveRelativeTarget(
  fromFile: string,
  specifier: string,
  langId: string,
  opts: GraphExtractOptions,
): string | undefined {
  const from = toPosixPath(fromFile);
  const spec = toPosixPath(specifier.trim());
  if (!spec.startsWith('.')) return undefined;

  const resolved = opts.resolveImport?.(from, spec);
  if (resolved) {
    const r = toPosixPath(resolved).replace(/^\.\//, '');
    if (r && r !== '..' && !r.startsWith('../') && !posix.isAbsolute(r)) return r;
  }

  let target = posix.normalize(posix.join(posix.dirname(from), spec));
  if (!target || target === '..' || target.startsWith('../') || posix.isAbsolute(target)) {
    return undefined;
  }
  target = target.replace(/^\.\//, '');

  if (langId === 'py') {
    if (!posix.extname(target)) target += '.py';
    return target;
  }

  if (TS_JS_LANGS.has(langId)) {
    const fromExt = posix.extname(from).toLowerCase();
    const targetExt = posix.extname(target).toLowerCase();
    if (TS_FAMILY_EXTS.has(fromExt) && JS_TO_TS_EXT[targetExt]) {
      target = target.slice(0, -targetExt.length) + JS_TO_TS_EXT[targetExt];
    }
  }
  return target;
}

/** 解析 Python `from .x import y` / `from . import x` 的模块名 import */
function extractPythonImport(
  node: SyntaxNode,
  filePath: string,
  opts: GraphExtractOptions,
): ExtractedImport | undefined {
  if (node.type !== 'import_from_statement') return undefined;
  const text = node.text.trim();
  const m = /^from\s+(\.+)?\s*([A-Za-z_][\w.]*)?\s+import\s+([\s\S]+)$/.exec(text);
  if (!m) return undefined;

  const dots = m[1]?.length ?? 0;
  const modulePart = (m[2] ?? '').replace(/\.+$/g, '');
  const symbols: string[] = [];
  const cleaned = (m[3] ?? '').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const rawPart of cleaned.split(',')) {
    const part = rawPart.trim().split(/\s+as\s+/)[0]?.trim() ?? '';
    if (/^[A-Za-z_]\w*$/.test(part)) symbols.push(part);
  }

  // 绝对包名 best-effort：只在注入真实 resolver 且候选文件存在时接受，
  // 不对 `import os` 之类的标准库/第三方包制造幻影边。
  if (dots === 0) {
    if (!opts.resolveImport) return undefined;
    const modulePath = modulePart ? modulePart.replace(/\./g, '/') : '';
    const candidates: string[] = [];
    if (modulePath) {
      candidates.push(
        `${modulePath}.py`,
        `${modulePath}/__init__.py`,
        `src/${modulePath}.py`,
        `src/${modulePath}/__init__.py`,
      );
    } else if (symbols[0]) {
      candidates.push(`${symbols[0]}.py`, `src/${symbols[0]}.py`);
    }
    for (const candidate of candidates) {
      const rel = posix.relative(posix.dirname(filePath), candidate);
      const spec = rel.startsWith('.') ? rel : `./${rel}`;
      const resolved = opts.resolveImport(filePath, spec);
      if (resolved) {
        return { targetFile: resolved.replace(/^\.\//, ''), symbols };
      }
    }
    return undefined;
  }

  // Python 相对 import 的点数：1 个点 = 当前目录，2 个点 = 父目录…
  const relPrefix = `${'../'.repeat(Math.max(0, dots - 1))}./`;
  const subPath = modulePart
    ? modulePart.replace(/\./g, '/')
    : symbols[0];
  if (!subPath) return undefined;

  const targetFile = resolveRelativeTarget(filePath, `${relPrefix}/${subPath}`, 'py', opts);
  if (!targetFile) return undefined;
  return { targetFile, symbols };
}

/** 从 import / re-export 节点中提取目标文件和符号 */
function extractImport(
  node: SyntaxNode,
  langId: string,
  filePath: string,
  opts: GraphExtractOptions,
): ExtractedImport | undefined {
  if (langId === 'py') return extractPythonImport(node, filePath, opts);

  // export_statement 只有 `export [type] {..} / * [as ns] from './x'` 才产生依赖；
  // 避免把 `export const url = './x'` 或导出字符串里的 from 误判成 import。
  if (node.type === 'export_statement'
    && !/^export\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s*(?:as\s+[A-Za-z_$][\w$]*\s*)?from\s+['"]/.test(node.text)) {
    return undefined;
  }

  // 简化处理：提取 import 语句中的所有字符串/标识符
  // 跨文件解析需要模块系统支持，这里只做 best-effort
  const text = node.text;

  // 提取引号中的路径
  const pathMatch = text.match(/['"]([^'"]+)['"]/);
  if (!pathMatch) return undefined;

  const rawTarget = pathMatch[1]!;
  // Java/Go 的绝对包路径、node_modules 包等非相对路径跳过（graph_imports 存工作区相对路径）。
  if (!rawTarget.startsWith('.')) return undefined;
  const targetFile = resolveRelativeTarget(filePath, rawTarget, langId, opts);
  if (!targetFile) return undefined;

  // 提取导入的符号名（简化：取所有 identifier 类型子节点）
  const symbols: string[] = [];
  for (const child of node.children) {
    if (child.type === 'identifier' || child.type === 'property_identifier') {
      symbols.push(child.text);
    }
    // import { a, b, c } from '...'
    if (child.type === 'named_imports' || child.type === 'import_specifiers') {
      for (const spec of child.children) {
        if (spec.type === 'import_specifier' || spec.type === 'identifier') {
          const name = extractSymbolName(spec);
          if (name) symbols.push(name);
        }
      }
    }
  }

  return { targetFile, symbols };
}

// ─────────── 主提取函数 ───────────

/**
 * 从源码中提取符号定义、调用关系和 import 信息
 *
 * @param filePath 文件相对路径（用于确定语言）
 * @param content  文件内容
 * @param opts     可选 import 解析器（graph-sync 用真实文件系统提供）
 * @returns 提取结果；不支持的语言或解析失败时返回空结果
 */
export async function extractGraphData(
  filePath: string,
  content: string,
  opts: GraphExtractOptions = {},
): Promise<FileExtractionResult> {
  const langId = getLangId(filePath);
  if (!langId) {
    return { filePath, symbols: [], imports: [] };
  }

  const defTypes = DEFINITION_NODES[langId];
  const callTypes = CALL_NODE_TYPES[langId];
  const importTypes = IMPORT_NODE_TYPES[langId];

  if (!defTypes || !callTypes) {
    return { filePath, symbols: [], imports: [] };
  }

  // 初始化 WASM
  await ensureWasmModule();
  const parser = await getParser(langId);
  if (!parser) {
    return { filePath, symbols: [], imports: [] };
  }

  try {
    const tree = parser.parse(content);
    const root = tree.rootNode;

    // 1. 提取定义节点
    const defNodes: SyntaxNode[] = [];
    collectNodes(root, Object.keys(defTypes), defNodes);

    // 2. 对每个定义节点，提取符号 + 内部调用
    const symbols: ExtractedSymbol[] = [];
    for (const defNode of defNodes) {
      // variable_declarator 仅当初始化值是函数/箭头时才成为符号（普通 const 不算）
      if (defNode.type === 'variable_declarator' && !isFunctionValueVariableDeclarator(defNode)) {
        continue;
      }
      const name = extractSymbolName(defNode);
      if (!name) continue;

      const kind = defTypes[defNode.type];
      if (!kind) continue;

      // 在该定义节点内部收集调用
      const callNodes: SyntaxNode[] = [];
      collectCalls(defNode, callTypes, callNodes, defTypes);

      const calls: ExtractedCall[] = [];
      const seen = new Set<string>();
      for (const callNode of callNodes) {
        const calleeName = extractCalleeName(callNode, langId);
        if (!calleeName) continue;
        // 去重：同一符号在同一函数内多次调用只记一次
        const key = `${calleeName}:${callNode.startPosition.row + 1}`;
        if (seen.has(key)) continue;
        seen.add(key);

        calls.push({
          calleeName,
          callLine: callNode.startPosition.row + 1, // 1-based
          member: isMemberCall(callNode, langId),
        });
      }

      symbols.push({
        name,
        kind,
        startLine: defNode.startPosition.row + 1,
        endLine: defNode.endPosition.row + 1,
        calls,
      });
    }

    // 3. 提取 import 语句
    const imports: ExtractedImport[] = [];
    if (importTypes) {
      const importNodes: SyntaxNode[] = [];
      collectNodes(root, importTypes, importNodes);

      for (const importNode of importNodes) {
        const imp = extractImport(importNode, langId, filePath, opts);
        if (imp) imports.push(imp);
      }
    }

    return { filePath, symbols, imports };
  } catch (e) {
    log.warn({ filePath, err: (e as Error).message }, 'graph extraction failed');
    return { filePath, symbols: [], imports: [] };
  }
}

/**
 * 批量提取多个文件的图数据
 */
export async function extractGraphDataBatch(
  files: Array<{ filePath: string; content: string }>,
  opts: GraphExtractOptions = {},
): Promise<FileExtractionResult[]> {
  const results: FileExtractionResult[] = [];
  for (const file of files) {
    const result = await extractGraphData(file.filePath, file.content, opts);
    results.push(result);
  }
  return results;
}
