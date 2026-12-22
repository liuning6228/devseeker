/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * EditContextRetriever —— 编辑前自动检索上下文（§8.15.1）
 *
 * 职责：
 * - 在编辑工具执行前，为目标文件收集符号声明与同级目录的导出列表
 * - 符号来源优先级：注入的 LSP 文档符号 → GraphIndex 按文件查询 → 读取目标文件正则兜底
 * - 注入到最后一条 tool 结果的尾部（M7-0 缓存纪律），帮助 LLM 写出正确的引用。
 *   动态内容绝不进 system —— system 逐轮逐字节冻结是前缀缓存命中的前提
 * - 索引不可用时返回空结果（不阻塞编辑流程）
 */

export interface SymbolInfo {
  name: string;
  kind: 'function' | 'class' | 'method' | 'const' | 'type' | 'interface';
  /** 函数/类签名（简略，如 "function dateFormat(date: Date, format: string): string"） */
  signature: string;
  /** 定义起始行（1-based） */
  startLine: number;
}

export interface NearbyExportInfo {
  filePath: string;
  exports: string[];
}

export interface EditContextResult {
  filePath: string;
  symbols: SymbolInfo[];
  nearbyExports: NearbyExportInfo[];
}

/** 可注入的图索引最小契约（GraphIndex 结构兼容） */
export interface EditContextGraphSource {
  findSymbolsByFile?(filePath: string, limit?: number): Array<{
    name: string;
    kind: string;
    filePath: string;
    startLine: number;
    endLine?: number;
    scope?: string;
  }>;
}

/** 可选的 LSP document symbol 回调（由 Panel 注入，避免 core 依赖 vscode） */
export interface DocumentSymbolLike {
  name: string;
  kind: string;
  line: number;
}

export interface EditContextSources {
  codebaseIndex?: {
    search(query: string, topK?: number): Promise<{ filePath: string; text: string; startLine: number }[]>;
  };
  graph?: EditContextGraphSource;
  getDocumentSymbols?: (relPath: string) => Promise<readonly DocumentSymbolLike[] | undefined> | readonly DocumentSymbolLike[] | undefined;
}

const MAX_SYMBOLS = 12;
const MAX_FILE_READ_BYTES = 512 * 1024;
const NEARBY_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte',
  'py', 'go', 'java', 'kt', 'rs',
]);

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function normalizeSymbolKind(raw: string): SymbolInfo['kind'] {
  const k = raw.toLowerCase();
  if (k.includes('class') || k === 'struct' || k === 'enum') return 'class';
  if (k.includes('interface') || k === 'trait') return 'interface';
  if (k.includes('method') || k === 'constructor') return 'method';
  if (k === 'const' || k === 'variable' || k === 'variable_declaration') return 'const';
  if (k === 'type' || k === 'type_alias') return 'type';
  return 'function';
}

async function readTargetLines(workspaceRoot: string, relPath: string): Promise<string[] | undefined> {
  const { promises: fs } = await import('node:fs');
  const { resolve } = await import('node:path');
  const absPath = resolve(workspaceRoot, relPath);
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile() || st.size > MAX_FILE_READ_BYTES) return undefined;
    return (await fs.readFile(absPath, 'utf-8')).split(/\r?\n/);
  } catch {
    return undefined;
  }
}

/** 从文件文本中做多语言轻量符号提取（图/ LSP 不可用时的兜底） */
function extractSymbolsFromText(lines: readonly string[]): SymbolInfo[] {
  const out: SymbolInfo[] = [];
  const seen = new Set<string>();
  const push = (name: string, kind: SymbolInfo['kind'], lineIdx: number) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({
      name,
      kind,
      signature: (lines[lineIdx] ?? '').trim().slice(0, 200),
      startLine: lineIdx + 1,
    });
  };
  for (let i = 0; i < lines.length && out.length < MAX_SYMBOLS; i++) {
    const line = lines[i]!;
    // TS / JS
    let m = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function|class|interface|type|const)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) {
      const kind = m[1] === 'const' ? 'const' : (m[1] as SymbolInfo['kind']);
      push(m[2]!, kind, i);
      continue;
    }
    // Python
    m = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(|^\s*class\s+([A-Za-z_]\w*)/.exec(line);
    if (m) {
      push((m[1] ?? m[2])!, m[2] ? 'class' : 'function', i);
      continue;
    }
    // Go
    m = /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(|^\s*type\s+([A-Za-z_]\w*)\s+/.exec(line);
    if (m) {
      push((m[1] ?? m[2])!, m[2] ? 'type' : 'function', i);
      continue;
    }
    // Java / Kotlin / C#
    m = /^\s*(?:public|private|protected|internal)?\s*(?:static\s+|final\s+|abstract\s+)*(class|interface|enum)\s+([A-Za-z_]\w*)/.exec(line);
    if (m) {
      push(m[2]!, m[1] === 'interface' ? 'interface' : 'class', i);
      continue;
    }
    // Rust
    m = /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)|^\s*(?:pub\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(line);
    if (m) {
      const name = m[1] ?? m[3];
      const kind = m[2] === 'trait' ? 'interface' : m[2] ? 'class' : 'function';
      push(name!, kind, i);
    }
  }
  return out;
}

/**
 * 收集目标文件的符号声明信息。
 * 优先级：LSP document symbols → GraphIndex → 读取文件正则提取。
 */
async function extractSymbols(
  relPath: string,
  workspaceRoot: string,
  sources: EditContextSources,
  targetLines?: readonly string[],
): Promise<SymbolInfo[]> {
  const out: SymbolInfo[] = [];
  const seen = new Set<string>();
  const add = (s: SymbolInfo) => {
    if (!s.name || seen.has(s.name) || out.length >= MAX_SYMBOLS) return;
    seen.add(s.name);
    out.push(s);
  };

  if (sources.getDocumentSymbols) {
    try {
      const symbols = await sources.getDocumentSymbols(relPath);
      if (symbols) {
        for (const s of symbols) {
          add({
            name: s.name,
            kind: normalizeSymbolKind(s.kind),
            signature: (targetLines?.[s.line - 1] ?? `${s.kind} ${s.name}`).trim().slice(0, 200),
            startLine: s.line,
          });
        }
      }
    } catch {
      /* LSP 不可用 → 继续降级 */
    }
  }

  if (out.length === 0 && sources.graph?.findSymbolsByFile) {
    try {
      const rows = sources.graph.findSymbolsByFile(relPath, MAX_SYMBOLS);
      for (const r of rows) {
        add({
          name: r.name,
          kind: normalizeSymbolKind(r.kind),
          signature: (targetLines?.[r.startLine - 1] ?? `${r.kind} ${r.name}`).trim().slice(0, 200),
          startLine: r.startLine,
        });
      }
    } catch {
      /* 图查询失败 → 继续降级 */
    }
  }

  if (out.length === 0 && targetLines) {
    for (const s of extractSymbolsFromText(targetLines)) add(s);
  }

  // 最后兜底：旧语义索引路径（仅当其他来源全空且注入了 codebaseIndex）
  if (out.length === 0 && sources.codebaseIndex) {
    try {
      const hits = await sources.codebaseIndex.search(`${relPath} symbols`, 8);
      for (const h of hits) {
        if (toPosix(h.filePath) !== relPath) continue;
        const firstLine = h.text.split('\n')[0]?.trim() ?? '';
        const m = /^(?:export\s+)?(?:async\s+)?(function|class|const|type|interface)\s+([A-Za-z_$][\w$]*)/.exec(firstLine);
        if (m) {
          add({
            name: m[2]!,
            kind: m[1] as SymbolInfo['kind'],
            signature: firstLine.slice(0, 200),
            startLine: h.startLine,
          });
        }
      }
    } catch {
      /* 检索失败不阻塞 */
    }
  }
  return out;
}

function extractExportsFromText(text: string): string[] {
  const exports: string[] = [];
  const patterns = [
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(|^\s*class\s+([A-Za-z_]\w*)/gm,
    /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(|^\s*type\s+([A-Za-z_]\w*)\s+/gm,
    /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)|^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/gm,
  ];
  const seen = new Set<string>();
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const name = m[1] ?? m[2];
      if (name && !seen.has(name)) {
        seen.add(name);
        exports.push(name);
      }
    }
  }
  return exports.slice(0, 20);
}

/**
 * 扫描目标文件同级目录，收集相邻文件的导出列表。
 */
async function extractNearbyExports(
  filePath: string,
  workspaceRoot: string,
): Promise<NearbyExportInfo[]> {
  const { dirname, resolve, relative } = await import('node:path');
  const { promises: fs } = await import('node:fs');
  const dir = dirname(resolve(workspaceRoot, filePath));
  const self = filePath.replace(/\\/g, '/').split('/').pop();
  const results: NearbyExportInfo[] = [];

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    let count = 0;
    for (const entry of entries) {
      if (count >= 5) break; // 最多 5 个文件
      if (!entry.isFile()) continue;
      const ext = entry.name.split('.').pop();
      if (!ext || !NEARBY_EXTENSIONS.has(ext)) continue;
      if (entry.name === self) continue;

      const absPath = resolve(dir, entry.name);
      try {
        const st = await fs.stat(absPath);
        if (st.size > MAX_FILE_READ_BYTES) continue;
        const content = await fs.readFile(absPath, 'utf-8');
        const exports = extractExportsFromText(content);
        const relPath = relative(workspaceRoot, absPath).replace(/\\/g, '/');
        results.push({ filePath: relPath, exports });
        count++;
      } catch {
        continue;
      }
    }
  } catch {
    // 目录不存在或无权限 → 返回空
  }

  return results;
}

/**
 * 在编辑操作前检索目标文件的上下文（§8.15.1）。
 *
 * @param filePath 目标文件路径（相对或绝对；绝对路径需落在 workspaceRoot 内）
 * @param workspaceRoot 工作区根路径
 * @param codebaseIndex 兼容旧调用：CodebaseIndex 语义检索兜底（可选）
 * @param opts 图索引 / LSP 文档符号来源（可选）
 * @returns 上下文结果，或 null（无可注入内容）
 */
export async function retrieveEditContext(
  filePath: string,
  workspaceRoot: string,
  codebaseIndex?: EditContextSources['codebaseIndex'],
  opts: { graph?: EditContextGraphSource; getDocumentSymbols?: EditContextSources['getDocumentSymbols'] } = {},
): Promise<EditContextResult | null> {
  const { isAbsolute, relative, resolve } = await import('node:path');
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceRoot, filePath);
  const rel = relative(workspaceRoot, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;

  const targetLines = await readTargetLines(workspaceRoot, rel);
  const sources: EditContextSources = {
    ...(codebaseIndex ? { codebaseIndex } : {}),
    ...(opts.graph ? { graph: opts.graph } : {}),
    ...(opts.getDocumentSymbols ? { getDocumentSymbols: opts.getDocumentSymbols } : {}),
  };

  const [symbols, nearbyExports] = await Promise.all([
    extractSymbols(rel, workspaceRoot, sources, targetLines),
    extractNearbyExports(rel, workspaceRoot),
  ]);

  if (symbols.length === 0 && nearbyExports.length === 0) return null;

  return { filePath: rel, symbols, nearbyExports };
}

/** Token 估算（简单字符/4 估算） */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** 格式化 EditContextResult 为 XML，控制在 500 tokens 以内 */
export function formatEditContext(ctx: EditContextResult): string {
  const parts: string[] = [`<edit_context file="${escapeXml(ctx.filePath)}">`];

  for (const sym of ctx.symbols) {
    if (estimateTokens(parts.join('\n')) >= 450) break; // 留 50 token 给尾巴
    parts.push(`<symbol name="${sym.name}" kind="${sym.kind}">${escapeXml(sym.signature)}</symbol>`);
  }

  if (ctx.nearbyExports.length > 0) {
    const nearbyLines = ctx.nearbyExports.map(
      (n) => `${n.filePath} exports: ${n.exports.join(', ')}`,
    );
    let nearbyText = nearbyLines.slice(0, 3).join('\n'); // 最多 3 个文件
    if (nearbyLines.length > 3) nearbyText += `\n…及 ${nearbyLines.length - 3} 个文件`;
    parts.push(`<nearby_exports>${escapeXml(nearbyText)}</nearby_exports>`);
  }

  parts.push('</edit_context>');
  return parts.join('\n');
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
