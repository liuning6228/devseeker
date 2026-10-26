/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Repo Wiki · 生成编排（命令与 e2e seam **共用这一条路径**）
 *
 * 为什么要抽出来：命令里写一遍、seam 里再写一遍，两边的上限/目录/摘要开关
 * 一旦不同，e2e 绿色就不再代表用户那条路是通的。这里只有编排，纯逻辑全在
 * `build.ts` / `render.ts` / `store.ts`。
 *
 * 依赖全部注入（graph / now / dir / readFile），因此单测能从"空图 → 生成 →
 * 二次生成 written=0"一路跑完，不碰 VS Code。
 */

import { basename, join } from 'node:path';
import type { IProvider } from '../../providers/base.js';
import { buildWikiModel, type BuildWikiOptions, type WikiGraphSource } from './build.js';
import { summarizeModules, type WikiSummarizeOptions } from './summarize.js';
import { WIKI_DIR_REL, readWikiManifest, writeWiki } from './store.js';
import type { WikiModel, WikiSummary, WikiWriteResult } from './types.js';

export interface GenerateWikiDeps {
  workspaceRoot: string;
  /** 图索引；undefined / 空图都按"没数据"处理（写出空 OVERVIEW 并如实告知） */
  graph: WikiGraphSource | undefined;
  /** 覆盖产物目录（e2e 用临时目录；默认 `<ws>/.devseeker/knowledge/wiki`） */
  dir?: string;
  /** 覆盖仓库标识（默认 workspaceRoot 的 basename） */
  root?: string;
  /** 时间源（测试注入） */
  now?: () => number;
  /** 透传给 build 的上限（maxModules / maxFilesPerModule / …） */
  limits?: BuildWikiOptions;
  /** 传入即启用 LLM 摘要（仅在 `devSeeker.general.wikiLlmSummary` 打开时由调用方提供） */
  summarize?: {
    resolveProvider(): { provider: IProvider; model?: string } | undefined;
    readFile(absPath: string): Promise<string>;
    record?(info: Parameters<NonNullable<WikiSummarizeOptions['record']>>[0]): void;
    notify?(text: string): void;
  };
  /** 进度回调（withProgress 用） */
  onProgress?(message: string): void;
}

export interface GenerateWikiResult {
  model: WikiModel;
  write: WikiWriteResult;
  summary: WikiSummary;
}

/** 生成 + 落盘，返回可展示的摘要 */
export async function generateWiki(deps: GenerateWikiDeps): Promise<GenerateWikiResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const dir = deps.dir ?? join(deps.workspaceRoot, WIKI_DIR_REL);
  const root = deps.root ?? basename(deps.workspaceRoot);
  const generatedAt = startedAt;

  deps.onProgress?.('读取代码图…');
  const baseModel = buildWikiModel(deps.graph ?? EMPTY_GRAPH, {
    ...deps.limits,
    generatedAt,
    root,
  });

  let summaries: Record<string, string> | undefined;
  if (deps.summarize && baseModel.modules.length > 0) {
    deps.onProgress?.(`生成模块摘要（TOP ${Math.min(10, baseModel.modules.length)}）…`);
    summaries = await summarizeModules(baseModel, {
      resolveProvider: deps.summarize.resolveProvider,
      readFile: deps.summarize.readFile,
      workspaceRoot: deps.workspaceRoot,
      record: deps.summarize.record,
      notify: deps.summarize.notify,
    });
  }

  // 摘要会改变页面内容 → 必须用带摘要的模型重新构建，才能让 hash 与落盘内容一致
  const model = summaries && Object.keys(summaries).length > 0
    ? buildWikiModel(deps.graph ?? EMPTY_GRAPH, { ...deps.limits, generatedAt, root, summaries })
    : baseModel;

  deps.onProgress?.('写入产物…');
  const write = await writeWiki(model, dir);

  return {
    model,
    write,
    summary: {
      modules: model.stats.modules,
      files: model.stats.files,
      symbols: model.stats.symbols,
      written: write.written,
      skipped: write.skipped,
      truncated: model.stats.truncated,
      elapsedMs: Math.max(0, now() - startedAt),
      dir,
    },
  };
}

/** 空图占位（`size()` 返回 0 → build 直接产出空模型） */
const EMPTY_GRAPH: WikiGraphSource = {
  size: () => 0,
  listFiles: () => [],
  getHotSymbols: () => [],
  findRelatedModules: () => ({ upstream: [], downstream: [] }),
};

/** 读取上次生成时间（面板显示"距上次生成 N 天"）；无产物返回 undefined */
export async function readLastGeneratedAt(dir: string): Promise<number | undefined> {
  const manifest = await readWikiManifest(dir);
  return manifest?.generatedAt;
}

/** 默认产物目录 */
export function defaultWikiDir(workspaceRoot: string): string {
  return join(workspaceRoot, WIKI_DIR_REL);
}

/** 产物目录相对工作区的展示路径（面板/日志用；跨平台统一成正斜杠） */
export function wikiDirLabel(workspaceRoot: string, dir?: string): string {
  const abs = dir ?? defaultWikiDir(workspaceRoot);
  const rel = abs.startsWith(workspaceRoot) ? abs.slice(workspaceRoot.length) : abs;
  return rel.replace(/\\/g, '/').replace(/^\/+/, '') || WIKI_DIR_REL;
}
