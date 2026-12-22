/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * C3 · Repo Wiki 落盘与增量
 *
 * 验收口径（方案 §C.4）：
 *   - 首次全写；
 *   - 第二次 `written === 0`（模块页内容没变就一个字节都不写）；
 *   - 改 1 个文件只写 1 个模块。
 *
 * 额外守住三条容易退化的性质：
 *   - 产物 `.md` 不含时间戳（含了增量就恒失败）；
 *   - 模块消失时旧页被删除（否则 `search_knowledge` 会命中陈旧内容）；
 *   - 产物落在 `<knowledge 根>/wiki/` 下（否则检索不到，见 store.ts 头注释）。
 */

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../helpers/tmp.js';
import {
  buildWikiModel,
  readWikiManifest,
  renderModuleMd,
  renderOverviewMd,
  writeWiki,
  WIKI_DIR_REL,
  type WikiGraphSource,
  type WikiModel,
} from '../../../src/core/wiki/index.js';

function graph(spec: {
  files: string[];
  symbols?: Array<[string, string, number, number]>;
  size?: number;
}): WikiGraphSource {
  const hot = (spec.symbols ?? []).map(([name, file, line, heat]) => ({
    name,
    kind: 'function' as never,
    filePath: file,
    startLine: line,
    endLine: line,
    heat,
  }));
  return {
    size: () => spec.size ?? 1,
    listFiles: () => [...spec.files].sort(),
    getHotSymbols: (n) => hot.slice(0, n),
    findRelatedModules: () => ({ upstream: [], downstream: [] }),
  };
}

/** 两个模块的模型 */
function modelFor(files: string[], generatedAt = 1_000): WikiModel {
  return buildWikiModel(graph({ files, symbols: [['hot', files[0], 5, 9]] }), {
    generatedAt,
    root: 'demo',
  });
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

describe('writeWiki · 目录约定', () => {
  it('常量指向 knowledge 根下的 wiki 子目录（这样子检索才命中）', () => {
    expect(WIKI_DIR_REL).toBe('.devseeker/knowledge/wiki');
  });

  it('写出 manifest / OVERVIEW / SYMBOLS 与每模块一页', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'knowledge', 'wiki');
    const model = modelFor(['src/a/x.ts', 'src/b/y.ts']);
    const res = await writeWiki(model, dir);

    expect(res.written).toBe(2);
    expect(res.skipped).toBe(0);
    expect(res.removed).toBe(0);
    expect(res.aggregatesWritten).toEqual({ overview: true, symbols: true, manifest: true });

    for (const f of ['manifest.json', 'OVERVIEW.md', 'SYMBOLS.md', 'modules/src-a.md', 'modules/src-b.md']) {
      expect(await exists(join(dir, f)), `${f} 应存在`).toBe(true);
    }

    const manifest = await readWikiManifest(dir);
    expect(manifest?.version).toBe(1);
    expect(manifest?.generatedAt).toBe(1_000);
    expect(Object.keys(manifest!.modules).sort()).toEqual(['src/a', 'src/b']);
    expect(manifest!.modules['src/a'].file).toBe('src-a.md');
    expect(manifest!.modules['src/a'].hash).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('writeWiki · 增量', () => {
  it('第二次同模型：written=0，聚合页也不重写', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    const model = modelFor(['src/a/x.ts', 'src/b/y.ts']);
    await writeWiki(model, dir);

    const second = await writeWiki(modelFor(['src/a/x.ts', 'src/b/y.ts']), dir);
    expect(second.written).toBe(0);
    expect(second.skipped).toBe(2);
    expect(second.aggregatesWritten).toEqual({
      overview: false,
      symbols: false,
      manifest: false,
    });
  });

  it('generatedAt 变化只重写 manifest，不重写任何页面', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    await writeWiki(modelFor(['src/a/x.ts', 'src/b/y.ts'], 1_000), dir);
    const res = await writeWiki(modelFor(['src/a/x.ts', 'src/b/y.ts'], 2_000), dir);

    expect(res.written).toBe(0);
    expect(res.aggregatesWritten.manifest).toBe(true);
    expect(res.aggregatesWritten.overview).toBe(false);
    expect(res.aggregatesWritten.symbols).toBe(false);
    expect((await readWikiManifest(dir))?.generatedAt).toBe(2_000);
  });

  it('改 1 个文件只写 1 个模块', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    await writeWiki(modelFor(['src/a/x.ts', 'src/b/y.ts']), dir);

    // src/b 多一个文件 → 只有 src/b 的页面内容变化
    const res = await writeWiki(modelFor(['src/a/x.ts', 'src/b/y.ts', 'src/b/z.ts']), dir);
    expect(res.written).toBe(1);
    expect(res.skipped).toBe(1);
  });

  it('模块消失：旧页被删除，manifest 不再记录', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    await writeWiki(modelFor(['src/a/x.ts', 'src/b/y.ts']), dir);
    const res = await writeWiki(modelFor(['src/a/x.ts']), dir);

    expect(res.removed).toBe(1);
    expect(await exists(join(dir, 'modules/src-b.md'))).toBe(false);
    expect(Object.keys((await readWikiManifest(dir))!.modules)).toEqual(['src/a']);
  });

  it('manifest 损坏时按首次生成处理（不抛错）', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    await writeWiki(modelFor(['src/a/x.ts']), dir);
    await fsp.writeFile(join(dir, 'manifest.json'), '{ not json', 'utf8');

    expect(await readWikiManifest(dir)).toBeUndefined();
    const res = await writeWiki(modelFor(['src/a/x.ts']), dir);
    expect(res.written).toBe(1);
    expect(res.skipped).toBe(0);
  });

  it('页面被手删后即使内容未变也会重建（不只看 manifest 哈希）', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    const model = modelFor(['src/a/x.ts', 'src/b/y.ts']);
    await writeWiki(model, dir);

    // 模拟用户手删 / git clean / 上次写盘失败：manifest 还记着，磁盘上没了
    await fsp.rm(join(dir, 'modules/src-a.md'));
    await fsp.rm(join(dir, 'OVERVIEW.md'));

    const res = await writeWiki(model, dir);
    expect(res.written).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.aggregatesWritten.overview).toBe(true);
    expect(await exists(join(dir, 'modules/src-a.md'))).toBe(true);
    expect(await exists(join(dir, 'OVERVIEW.md'))).toBe(true);
  });

  it('模块仍在但文件名变了：旧名页被清掉（不留孤儿页）', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    await writeWiki(modelFor(['src/a/x.ts']), dir);

    // 伪造历史命名：模块仍在，但 manifest 记的是另一个合法文件名
    const manifest = JSON.parse(await fsp.readFile(join(dir, 'manifest.json'), 'utf8'));
    manifest.modules['src/a'].file = 'src-a-old.md';
    await fsp.writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    await fsp.writeFile(join(dir, 'modules/src-a-old.md'), 'stale', 'utf8');

    const res = await writeWiki(modelFor(['src/a/x.ts']), dir);
    expect(res.removed).toBe(1);
    expect(await exists(join(dir, 'modules/src-a-old.md'))).toBe(false);
    expect(await exists(join(dir, 'modules/src-a.md'))).toBe(true);
  });

  it('manifest 里的非法 file（路径穿越）不会被拿来删除', async () => {
    const base = await makeTempDir('wiki-store-');
    const dir = join(base, 'wiki');
    await writeWiki(modelFor(['src/a/x.ts']), dir);

    // 库外有一个“受害者”，manifest 在工作区内可被仓库携带/改写
    const victim = join(base, 'victim.md');
    await fsp.writeFile(victim, 'keep me', 'utf8');

    const manifest = JSON.parse(await fsp.readFile(join(dir, 'manifest.json'), 'utf8'));
    manifest.modules['src/gone'] = { hash: 'a'.repeat(40), file: '../../victim.md' };
    await fsp.writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8');

    const res = await writeWiki(modelFor(['src/a/x.ts']), dir);
    expect(res.removed).toBe(0);
    expect(await exists(victim)).toBe(true);
    // 非法条目在读出时就被丢掉
    expect(Object.keys((await readWikiManifest(dir))!.modules)).toEqual(['src/a']);
  });
  it('slug 冲突（src/a-b 与 src/a/b）：两个模块写到不同文件，且 OVERVIEW 链接与之一致', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    const model = modelFor(['src/a-b/x.ts', 'src/a/b/y.ts']);
    const res = await writeWiki(model, dir);
    expect(res.written).toBe(2);

    const overview = await fsp.readFile(join(dir, 'OVERVIEW.md'), 'utf8');
    const manifest = (await readWikiManifest(dir))!;
    const files = Object.values(manifest.modules).map((m) => m.file);
    expect(new Set(files).size).toBe(2);

    for (const entry of Object.values(manifest.modules)) {
      expect(overview).toContain(`modules/${entry.file}`);
      expect(await exists(join(dir, 'modules', entry.file)), `${entry.file} 应存在`).toBe(true);
    }
  });
});

describe('writeWiki · 产物性质', () => {
  it('三个 .md 都不含时间戳，且内容等于纯函数渲染结果', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    const model = modelFor(['src/a/x.ts', 'src/b/y.ts']);
    await writeWiki(model, dir);

    const overview = await fsp.readFile(join(dir, 'OVERVIEW.md'), 'utf8');
    expect(overview).toBe(renderOverviewMd(model));
    expect(overview).not.toContain('1000');
    expect(overview).not.toMatch(/\d{4}-\d{2}-\d{2}/);

    const page = await fsp.readFile(join(dir, 'modules/src-a.md'), 'utf8');
    expect(page).toBe(renderModuleMd(model, model.modules.find((m) => m.path === 'src/a')!));
    expect(page).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('空模型也能安全落盘（OVERVIEW 给指引，modules 目录为空）', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    const empty = buildWikiModel(graph({ files: [], size: 0 }), { generatedAt: 1 });
    const res = await writeWiki(empty, dir);

    expect(res.written).toBe(0);
    expect(await exists(join(dir, 'OVERVIEW.md'))).toBe(true);
    expect(await fsp.readdir(join(dir, 'modules'))).toEqual([]);
  });

  it('已是空库时再得到空模型：仍写出 OVERVIEW 指引（不因兜底而跳过）', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    const res = await writeWiki(buildWikiModel(graph({ files: [], size: 0 }), { generatedAt: 1 }), dir);

    expect(res.written).toBe(0);
    expect(res.aggregatesWritten.overview).toBe(true);
    expect(await exists(join(dir, 'OVERVIEW.md'))).toBe(true);
  });

  it('空模型不清库：已有模块页与 OVERVIEW 一个字节都不动', async () => {
    const dir = join(await makeTempDir('wiki-store-'), 'wiki');
    await writeWiki(modelFor(['src/a/x.ts', 'src/b/y.ts']), dir);
    const overviewBefore = await fsp.readFile(join(dir, 'OVERVIEW.md'), 'utf8');
    const manifestBefore = await fsp.readFile(join(dir, 'manifest.json'), 'utf8');

    // generatedAt 都变了：若真的落盘，manifest 一定会被重写
    const empty = buildWikiModel(graph({ files: [], size: 0 }), { generatedAt: 9_999 });
    const res = await writeWiki(empty, dir);

    expect(res.removed).toBe(0);
    expect(res.written).toBe(0);
    expect(res.aggregatesWritten).toEqual({ overview: false, symbols: false, manifest: false });
    expect(await exists(join(dir, 'modules/src-a.md'))).toBe(true);
    expect(await exists(join(dir, 'modules/src-b.md'))).toBe(true);
    expect(await fsp.readFile(join(dir, 'OVERVIEW.md'), 'utf8')).toBe(overviewBefore);
    expect(await fsp.readFile(join(dir, 'manifest.json'), 'utf8')).toBe(manifestBefore);
  });
});
