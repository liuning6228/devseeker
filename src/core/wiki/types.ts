/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Repo Wiki · 数据模型
 *
 * 定位：把**代码图索引**（graph-index.ts）转成"可浏览、可增量、可被检索"的
 * 结构化文档，全程只用已有图数据，不烧 LLM token（LLM 摘要默认为关，见
 * `devSeeker.general.wikiLlmSummary`）。
 *
 * 三条硬约束（决定了下游 render/store 的写法）：
 * 1. **纯函数可复现**：同输入两次渲染必须字节一致 → 模型里不许有 `Date.now()`，
 *    时间戳只进 manifest（见 store.ts）；
 * 2. **只用图里有的东西**：文件、热点符号、上下游；不做 AST 二次解析、不读文件内容；
 * 3. **截断要说出来**：`maxModules/maxFilesPerModule` 命中上限时 `stats.truncated`
 *    必须为 true，宁可少写也不假装是全量。
 */

/** Wiki 中的一条符号（由 `GraphIndex.getHotSymbols` 的 `HotSymbolRow` 显式改名而来） */
export interface WikiSymbol {
  name: string;
  /** 符号种类（function / class / method …，原样透传图的 kind） */
  kind: string;
  /** 相对工作区路径（原 `filePath`） */
  file: string;
  /** 定义起始行（1-based，原 `startLine`）；`endLine` 不进 Wiki（只展示行号，不做范围） */
  line: number;
  /** 热度 = 代码内部复用度（非测试文件中的被调用次数，见 graph-index.ts:634-655） */
  heat: number;
}

export interface WikiModule {
  /** 模块 key：`src/` 下取一级目录（`src/core`）；无 `src/` 时取顶层目录（`webview-ui`）；根目录文件为 `.` */
  path: string;
  /** 该模块收录的文件（升序，可能被 `maxFilesPerModule` 截断） */
  files: string[];
  /** 该模块的热点符号（heat desc → file asc → line asc，可能被 `maxSymbolsPerModule` 截断） */
  symbols: WikiSymbol[];
  /** 谁依赖我（`findRelatedModules` 的 upstream，已上卷到模块粒度） */
  upstream: string[];
  /** 我依赖谁（`findRelatedModules` 的 downstream，已上卷到模块粒度） */
  downstream: string[];
  /** 模块热度 = 其收录符号 heat 之和（排序与展示用） */
  heat: number;
  /** 是否因 `maxFilesPerModule` 截断了文件清单 */
  filesTruncated: boolean;
  /** 是否因 `maxSymbolsPerModule` 截断了符号表 */
  symbolsTruncated: boolean;
  /** LLM 生成的一句话职责说明（默认不存在；仅 Top N 模块且开关打开时才有） */
  summary?: string;
}

export interface WikiStats {
  /** 收录到各模块的文件总数（去重后） */
  files: number;
  /** 全局热点符号数（= `SYMBOLS.md` 的行数） */
  symbols: number;
  /** 实际生成的模块页数 */
  modules: number;
  /** 任一上限命中即 true（模块数 / 文件数 / 符号数） */
  truncated: boolean;
}

export interface WikiModel {
  /** 生成时刻（毫秒）。**只进 manifest，不进任何 .md**，否则每次生成都变、砸掉增量 */
  generatedAt: number;
  /** 仓库标识（只放 basename，不放绝对路径：换机器换目录不该改产物字节） */
  root: string;
  modules: WikiModule[];
  /** 全局热点符号 TOP N（heat desc → file asc → line asc） */
  topSymbols: WikiSymbol[];
  stats: WikiStats;
}

/** manifest.json：增量与"距上次生成多久"的唯一真源 */
export interface WikiManifest {
  version: 1;
  generatedAt: number;
  /** 模块 path → 内容哈希 + 文件名（文件名用于删掉已消失模块的陈旧页） */
  modules: Record<string, { hash: string; file: string }>;
  /** 聚合页（OVERVIEW / SYMBOLS）的内容哈希，同样走增量 */
  aggregates: { overview?: string; symbols?: string };
}

/** `writeWiki` 的返回值 */
export interface WikiWriteResult {
  /** 本次实际写入的模块页数（manifest / 聚合页不计入，见 store.ts 注释） */
  written: number;
  /** 内容未变而跳过的模块页数 */
  skipped: number;
  /** 已消失模块被删除的页数 */
  removed: number;
  /** OVERVIEW.md / SYMBOLS.md / manifest.json 是否被写入 */
  aggregatesWritten: { overview: boolean; symbols: boolean; manifest: boolean };
  /** 产物根目录绝对路径 */
  dir: string;
}

/** 生成摘要（供命令 toast / 面板头部展示） */
export interface WikiSummary {
  modules: number;
  files: number;
  symbols: number;
  written: number;
  skipped: number;
  truncated: boolean;
  elapsedMs: number;
  dir: string;
}
