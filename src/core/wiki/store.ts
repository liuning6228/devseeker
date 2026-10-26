/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Repo Wiki · 落盘与增量
 *
 * 产物目录：`<ws>/.devseeker/knowledge/wiki/`
 *   ├── manifest.json      ← 唯一的时间戳来源 + 各页内容哈希
 *   ├── OVERVIEW.md        ← 不含时间戳（字节可复现）
 *   ├── SYMBOLS.md         ← 不含时间戳
 *   └── modules/<slug>.md  ← 不含时间戳
 *
 * **为什么必须是 `knowledge/wiki/` 而不是 `.devseeker/wiki/`**：
 * `defaultKnowledgeRoot()` 返回的是单个固定路径 `<ws>/.devseeker/knowledge`
 * （store-path.ts:23），而 `KnowledgeIndex` 明确"只扫该目录下的 `**\/*.md`"
 * （knowledge-index.ts:14-21）。落在 knowledge 根内的 `.md` 会被 `search_knowledge`
 * **零代码改动**命中；`manifest.json` 不是 `.md`，不会被扫进检索结果。
 *
 * **增量口径（与方案 §C.3.2 的一处偏离，已在代码里写明理由）**：
 * 方案写的是 `hash = sha1(模块文件清单 + 各文件 mtime+size + graph.size())`，
 * 那需要为每个模块 stat 全部文件。这里改用**渲染后内容的 sha1**：
 *   - 语义更强：内容不变必跳过、内容变必重写（mtime 变但内容没变时不会误写）；
 *   - 不需要 stat，Windows 上不受 mtime 精度/时区影响；
 *   - `written === 0` 与"改 1 个文件只写 1 个模块"两条验收同样成立。
 * 代价是每次生成都要把所有页渲染一遍（纯字符串拼接，几十页量级可忽略）。
 */

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { renderModuleMd, renderOverviewMd, renderSymbolsMd, assignModuleFiles } from './render.js';
import type { WikiManifest, WikiModel, WikiWriteResult } from './types.js';

export const WIKI_DIR_REL = '.devseeker/knowledge/wiki';
export const WIKI_MANIFEST_NAME = 'manifest.json';
export const WIKI_OVERVIEW_NAME = 'OVERVIEW.md';
export const WIKI_SYMBOLS_NAME = 'SYMBOLS.md';
export const WIKI_MODULES_DIR = 'modules';

/** 内容哈希（sha1 hex） */
export function hashContent(content: string): string {
  return createHash('sha1').update(content, 'utf8').digest('hex');
}

/**
 * 模块页文件名白名单：只允许 `allocFileName` 能产出的形状。
 *
 * `manifest.json` 落在**工作区内**，可被仓库携带或被其它工具改写；若把 `file`
 * 原样拼进 `rm(join(modulesDir, file))`，一条 `"../../../../.git/config"` 就能删到
 * wiki 目录之外（`force: true` 还会让失败静默）。因此读 manifest 时就丢掉非法条目。
 */
const SAFE_PAGE_FILE = /^[A-Za-z0-9_-]+\.md$/;
const SAFE_HASH = /^[0-9a-f]{40}$/;

function sanitizeModules(raw: unknown): WikiManifest['modules'] {
  const out: WikiManifest['modules'] = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [path, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue;
    const { hash, file } = entry as { hash?: unknown; file?: unknown };
    if (typeof file !== 'string' || !SAFE_PAGE_FILE.test(file)) continue;
    if (typeof hash !== 'string' || !SAFE_HASH.test(hash)) continue;
    out[path] = { hash, file };
  }
  return out;
}

/** 目标文件是否真的在磁盘上（manifest 只记录“上次写过”，不保证“现在还在”） */
async function fileExists(path: string): Promise<boolean> {
  try {
    await fsp.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** 读 manifest；不存在 / 损坏 / 版本不符一律返回 undefined（按首次生成处理） */
export async function readWikiManifest(dir: string): Promise<WikiManifest | undefined> {
  try {
    const raw = await fsp.readFile(join(dir, WIKI_MANIFEST_NAME), 'utf8');
    const parsed = JSON.parse(raw) as Partial<WikiManifest> | undefined;
    if (!parsed || parsed.version !== 1) return undefined;
    if (!parsed.modules || typeof parsed.modules !== 'object') return undefined;
    return {
      version: 1,
      generatedAt: typeof parsed.generatedAt === 'number' ? parsed.generatedAt : 0,
      modules: sanitizeModules(parsed.modules),
      aggregates: {
        overview: typeof parsed.aggregates?.overview === 'string' ? parsed.aggregates.overview : undefined,
        symbols: typeof parsed.aggregates?.symbols === 'string' ? parsed.aggregates.symbols : undefined,
      },
    };
  } catch {
    return undefined;
  }
}

/**
 * 写产物（增量）。
 *
 * `written` 只统计**模块页**；OVERVIEW / SYMBOLS / manifest 是否写入见
 * `aggregatesWritten`。这样"第二次生成 `written === 0`"这条验收不会被
 * "manifest 每次都写"搅浑。
 */
export async function writeWiki(model: WikiModel, dir: string): Promise<WikiWriteResult> {
  const modulesDir = join(dir, WIKI_MODULES_DIR);
  await fsp.mkdir(modulesDir, { recursive: true });

  const prev = await readWikiManifest(dir);
  const next: WikiManifest = {
    version: 1,
    generatedAt: model.generatedAt,
    modules: {},
    aggregates: {},
  };

  // 空模型 + **已有产物** → 整个落盘直接跳过。
  // “这次拿不到数据”不等于“模块都消失了”：若继续写下去，模块页会被清空守卫放过、
  // 但 OVERVIEW / SYMBOLS 仍会被空模型覆盖，用户看到的就是 Wiki 变成“暂无数据”。
  // （命令层已拦空图；这里是从数据层再兜一次。）
  if (model.modules.length === 0 && prev && Object.keys(prev.modules).length > 0) {
    return {
      written: 0,
      skipped: 0,
      removed: 0,
      aggregatesWritten: { overview: false, symbols: false, manifest: false },
      dir,
    };
  }

  let written = 0;
  let skipped = 0;
  // 文件名必须与 OVERVIEW 里的链接同源（`assignModuleFiles`），否则同 slug 模块的链接会串页
  const files = assignModuleFiles(model.modules.map((m) => m.path));

  for (const [index, m] of model.modules.entries()) {
    const content = renderModuleMd(model, m);
    const hash = hashContent(content);
    const file = files[index]!;
    next.modules[m.path] = { hash, file };

    const old = prev?.modules?.[m.path];
    const target = join(modulesDir, file);
    // 同时校验**磁盘上还在**：manifest 与磁盘不一致（用户手删 / git clean / 上次写盘失败）
    // 时不能仅凭哈希就跳过，否则那一页永久缺失，而用户看到的是“没有变化”。
    if (old && old.hash === hash && old.file === file && (await fileExists(target))) {
      skipped += 1;
      continue;
    }
    await fsp.writeFile(target, content, 'utf8');
    written += 1;
  }

  // 已消失的模块（重命名/删除目录）：删掉旧页，避免 search_knowledge 命中陈旧内容。
  // **空模型不清库**：调用方已拦空图（见 wiki-commands），这里再兜一层——
  // “这次没数据”不等于“模块都没了”，否则一次空图生成会把已有产物全删。
  let removed = 0;
  if (model.modules.length > 0) {
    const keep = new Set(Object.values(next.modules).map((v) => v.file));
    for (const entry of Object.values(prev?.modules ?? {})) {
      if (keep.has(entry.file)) continue;
      try {
        await fsp.rm(join(modulesDir, entry.file), { force: true });
        removed += 1;
      } catch {
        // 删不掉不影响本次写入（下一轮还会再试）
      }
    }
  }

  const writeAggregate = async (
    name: string,
    content: string,
    prevHash: string | undefined,
  ): Promise<boolean> => {
    const hash = hashContent(content);
    if (prevHash === hash && (await fileExists(join(dir, name)))) return false;
    await fsp.writeFile(join(dir, name), content, 'utf8');
    return true;
  };

  const overviewMd = renderOverviewMd(model);
  const symbolsMd = renderSymbolsMd(model);
  next.aggregates.overview = hashContent(overviewMd);
  next.aggregates.symbols = hashContent(symbolsMd);

  const overviewWritten = await writeAggregate(
    WIKI_OVERVIEW_NAME,
    overviewMd,
    prev?.aggregates?.overview,
  );
  const symbolsWritten = await writeAggregate(
    WIKI_SYMBOLS_NAME,
    symbolsMd,
    prev?.aggregates?.symbols,
  );

  // manifest 每次都重写（generatedAt 会变）：它是"距上次生成多久"的唯一来源
  const manifestPath = join(dir, WIKI_MANIFEST_NAME);
  const manifestJson = `${JSON.stringify(next, null, 2)}\n`;
  let prevManifestRaw: string | undefined;
  try {
    prevManifestRaw = await fsp.readFile(manifestPath, 'utf8');
  } catch {
    prevManifestRaw = undefined;
  }
  const manifestWritten = prevManifestRaw !== manifestJson;
  if (manifestWritten) await fsp.writeFile(manifestPath, manifestJson, 'utf8');

  return {
    written,
    skipped,
    removed,
    aggregatesWritten: {
      overview: overviewWritten,
      symbols: symbolsWritten,
      manifest: manifestWritten,
    },
    dir,
  };
}
