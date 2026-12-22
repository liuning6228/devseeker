/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 检索二跳（M5-U2）。
 *
 * 问题：`<code_hints>` 只给「向量/BM25 直接命中的 6 条」，模型拿到一个函数体，
 * 仍要自己再发 2–4 轮工具去问「谁调用它 / 它调用谁 / 同模块还有什么」。
 * Qoder 类产品在这里是「命中即展开」：一次检索就把一跳邻域摆到桌面上。
 *
 * 本模块只做**一跳、只读、有上限**的扩展，输入来自图索引（GraphIndex），
 * 与候选排序解耦，便于白盒：
 * - 符号级：从命中文本里认出候选符号名 → findCallers / findCallees；
 * - 模块级：命中文件所在目录 → findRelatedModules 的 upstream / downstream。
 *
 * 约束：
 * - 任何异常/空图都必须退化为「无扩展」，绝不拖慢或阻断检索（调用方 try/catch 兜底）；
 * - 直接命中已覆盖的位置不再重复出现在扩展区；
 * - 上限：符号 6 条、模块 6 条。
 */

/** 图索引中与本模块相关的最小能力面（便于测试注入） */
export interface GraphExpansionSource {
  /** filePath = 被查符号的定义文件（GraphIndex.findCallers/findCallees 的新语义） */
  findCallers(symbolName: string, filePath?: string): readonly SymbolLookupRef[];
  findCallees(symbolName: string, filePath?: string): readonly SymbolLookupRef[];
  findRelatedModules(dirPath: string): { upstream: readonly string[]; downstream: readonly string[] };
}

export interface SymbolLookupRef {
  name: string;
  filePath: string;
  startLine: number;
}

/** 一个命中种子：路径 + 该段文本（用于认符号） */
export interface ExpansionSeed {
  filePath: string;
  text: string;
}

export interface RelatedSymbol {
  name: string;
  filePath: string;
  line: number;
  direction: 'caller' | 'callee';
}

export interface RelatedModule {
  dirPath: string;
  direction: 'upstream' | 'downstream';
}

export interface ExpansionResult {
  symbols: RelatedSymbol[];
  modules: RelatedModule[];
}

export interface ExpandOptions {
  /** 符号扩展上限，默认 6 */
  maxSymbols?: number;
  /** 模块扩展上限，默认 6 */
  maxModules?: number;
  /** 每种子最多认几个符号名，默认 2 */
  maxSeedsPerHit?: number;
}

/** 从代码片段里提取候选符号名（定义优先，其次高频标识符） */
export function extractSymbolSeeds(text: string, max = 2): string[] {
  if (!text) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (name: string | undefined): void => {
    if (!name) return;
    if (name.length < 3 || name.length > 60) return;
    if (seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };

  // 1) 定义形态：function foo / class Foo / interface Foo / const foo = / def foo
  const DEF_PATTERNS = [
    /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /\b(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g,
    /\b(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/g,
    /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,
    /\bdef\s+([A-Za-z_]\w*)/g,
    /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/g,
  ];
  for (const re of DEF_PATTERNS) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      push(m[1]);
      if (out.length >= max) return out;
    }
  }

  // 2) 兜底：`xxx(` 调用形态里出现频次最高的标识符
  const counts = new Map<string, number>();
  const callRe = /\b([A-Za-z_$][\w$]{2,})\(/g;
  let cm: RegExpExecArray | null;
  while ((cm = callRe.exec(text)) !== null) {
    const name = cm[1]!;
    if (['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'typeof'].includes(name)) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
  for (const name of ranked) {
    push(name);
    if (out.length >= max) break;
  }
  return out.slice(0, max);
}

/** 目录归属：`src/core/task/loop.ts` → `src/core/task`（统一为 `/` 分隔） */
export function dirOf(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx < 0 ? '' : norm.slice(0, idx);
}

/**
 * 执行一跳扩展。同步、无 I/O（图索引查询本身是内存 SQL 查询）。
 * 直接命中位置由调用方通过 `excludeKeys` 传入（`filePath:line`），避免重复。
 */
export function expandHits(
  seeds: readonly ExpansionSeed[],
  graph: GraphExpansionSource | undefined,
  opts: ExpandOptions = {},
  excludeKeys: ReadonlySet<string> = new Set<string>(),
): ExpansionResult {
  const empty: ExpansionResult = { symbols: [], modules: [] };
  if (!graph || seeds.length === 0) return empty;

  const maxSymbols = opts.maxSymbols ?? 6;
  const maxModules = opts.maxModules ?? 6;
  const maxSeedsPerHit = opts.maxSeedsPerHit ?? 2;

  const symbols: RelatedSymbol[] = [];
  const modules: RelatedModule[] = [];
  const seenSymbol = new Set<string>(excludeKeys);
  const seenModule = new Set<string>();

  const addSymbol = (ref: SymbolLookupRef, direction: 'caller' | 'callee'): void => {
    if (symbols.length >= maxSymbols) return;
    const key = `${ref.filePath}:${ref.startLine}`;
    if (seenSymbol.has(key)) return;
    if (!ref.name) return;
    seenSymbol.add(key);
    symbols.push({ name: ref.name, filePath: ref.filePath, line: ref.startLine, direction });
  };

  for (const seed of seeds) {
    if (symbols.length >= maxSymbols && modules.length >= maxModules) break;
    for (const name of extractSymbolSeeds(seed.text, maxSeedsPerHit)) {
      if (symbols.length >= maxSymbols) break;
      try {
        // seed.filePath 是命中片段所在文件（通常也是符号定义文件）；
        // GraphIndex 会返回调用/被调该定义的所有文件（含跨文件 caller）。
        for (const ref of graph.findCallers(name, seed.filePath)) addSymbol(ref, 'caller');
        for (const ref of graph.findCallees(name, seed.filePath)) addSymbol(ref, 'callee');
      } catch {
        /* 图索引不可用时静默跳过 */
      }
    }

    if (modules.length < maxModules) {
      const dir = dirOf(seed.filePath);
      if (dir && !seenModule.has(dir)) {
        try {
          const rel = graph.findRelatedModules(dir);
          for (const up of rel.upstream) {
            if (modules.length >= maxModules) break;
            if (!up || up === dir || seenModule.has(`u:${up}`)) continue;
            seenModule.add(`u:${up}`);
            modules.push({ dirPath: up, direction: 'upstream' });
          }
          for (const down of rel.downstream) {
            if (modules.length >= maxModules) break;
            if (!down || down === dir || seenModule.has(`d:${down}`)) continue;
            seenModule.add(`d:${down}`);
            modules.push({ dirPath: down, direction: 'downstream' });
          }
        } catch {
          /* 同上 */
        }
      }
    }
  }

  return { symbols, modules };
}

/**
 * 渲染为提示块（附在 `<code_hints>` 之后）。
 *
 * 明确区分「直接命中」与「一跳关联」：模型需要知道哪些是检索结论、哪些是图的推断，
 * 后者仍需自己 read_file 确认。
 */
export function formatExpansionBlock(result: ExpansionResult): string {
  if (result.symbols.length === 0 && result.modules.length === 0) return '';
  const lines: string[] = ['<related_code note="一跳关联（来自代码图，未读源码；需要时再 read_file 确认）">'];
  if (result.symbols.length > 0) {
    lines.push('[symbols]');
    for (const s of result.symbols) {
      const arrow = s.direction === 'caller' ? '← caller' : '→ callee';
      lines.push(`- ${s.filePath}:${s.line} ${s.name} (${arrow})`);
    }
  }
  if (result.modules.length > 0) {
    lines.push('[modules]');
    for (const m of result.modules) {
      lines.push(`- ${m.dirPath} (${m.direction})`);
    }
  }
  lines.push('</related_code>');
  return lines.join('\n');
}
