/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * C2 · Repo Wiki 渲染
 *
 * 验收口径（方案 §C.4 + §C.3.2）：
 *   - Markdown **字节级快照**（逐字符断言，不是"包含某行"）；
 *   - 三个 .md 都**不含时间戳**（否则增量 `written === 0` 永远不成立）；
 *   - HTML 转义：符号名含 `<` / 引号时不破坏结构。
 */

import { describe, expect, it } from 'vitest';
import {
  renderModuleMd,
  renderOverviewMd,
  renderSymbolsMd,
  renderWikiHtml,
  WIKI_GENERATED_HEADER,
  moduleSlug,
} from '../../../src/core/wiki/index.js';
import type { WikiModel } from '../../../src/core/wiki/index.js';

const HDR = WIKI_GENERATED_HEADER;

/** 最小可用模型：1 个模块、1 个符号、1 个上游 */
function tinyModel(over: Partial<WikiModel> = {}): WikiModel {
  return {
    // 故意给一个"像时间戳"的值：下面会断言它没出现在 .md 里
    generatedAt: 1_700_000_000_000,
    root: 'demo',
    modules: [
      {
        path: 'src/core',
        files: ['src/core/a.ts'],
        symbols: [{ name: 'foo', kind: 'function', file: 'src/core/a.ts', line: 3, heat: 7 }],
        upstream: ['src/webview'],
        downstream: [],
        heat: 7,
        filesTruncated: false,
        symbolsTruncated: false,
      },
    ],
    topSymbols: [{ name: 'foo', kind: 'function', file: 'src/core/a.ts', line: 3, heat: 7 }],
    stats: { files: 1, symbols: 1, modules: 1, truncated: false },
    ...over,
  };
}

describe('renderOverviewMd', () => {
  it('字节级快照', () => {
    const md = renderOverviewMd(tinyModel());
    expect(md).toBe(
      [
        HDR,
        '',
        '# 仓库总览 · demo',
        '',
        '> 由代码图自动生成，未使用模型推理。热度 = 代码内部复用度（非测试文件中的被调用次数）。',
        '',
        '- 模块：**1** · 收录文件：**1** · 热点符号：**1**',
        '',
        '## 模块',
        '',
        '| 模块 | 文件 | 符号 | 热度 | 上游 | 下游 |',
        '|---|---:|---:|---:|---:|---:|',
        '| [`src/core`](modules/src-core.md) | 1 | 1 | 7 | 1 | 0 |',
        '',
      ].join('\n'),
    );
  });

  it('不含任何时间戳（否则增量恒失败）', () => {
    const md = renderOverviewMd(tinyModel());
    expect(md).not.toContain('1700000000000');
    expect(md).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(md).not.toMatch(/\bgeneratedAt\b/); // 首行标记是 generated-by，不是字段名
  });

  it('截断时如实标注', () => {
    const md = renderOverviewMd(
      tinyModel({ stats: { files: 1, symbols: 1, modules: 1, truncated: true } }),
    );
    expect(md).toContain('⚠️ 已达产出上限并被裁剪');
  });

  it('空模型给出"先索引"的指引', () => {
    const md = renderOverviewMd(
      tinyModel({
        modules: [],
        topSymbols: [],
        stats: { files: 0, symbols: 0, modules: 0, truncated: false },
      }),
    );
    expect(md).toContain('_暂无数据：代码图为空');
    expect(md).not.toContain('## 模块');
  });

  it('同输入两次渲染字节一致', () => {
    expect(renderOverviewMd(tinyModel())).toBe(renderOverviewMd(tinyModel()));
  });
});

describe('renderModuleMd', () => {
  it('字节级快照（含文件/符号/上下游三节）', () => {
    const model = tinyModel();
    const md = renderModuleMd(model, model.modules[0]);
    expect(md).toBe(
      [
        HDR,
        '',
        '# 模块 · `src/core`',
        '',
        '> 上游 1 · 下游 0 · 文件 1 · 热点符号 1 · 热度 7',
        '> 所属仓库：demo',
        '',
        '## 文件',
        '',
        '- `src/core/a.ts`',
        '',
        '## 热点符号',
        '',
        '| 符号 | 类型 | 位置 | 热度 |',
        '|---|---|---|---:|',
        '| `foo` | function | `src/core/a.ts:3` | 7 |',
        '',
        '## 上下游',
        '',
        '- **上游（谁依赖我）**：`src/webview`',
        '- **下游（我依赖谁）**：_（无）_',
        '',
      ].join('\n'),
    );
  });

  it('含 LLM 摘要时多一节，且标注"模型生成"', () => {
    const model = tinyModel();
    const md = renderModuleMd(model, { ...model.modules[0], summary: '负责图索引与查询。' });
    expect(md).toContain('## 模块职责（模型生成）');
    expect(md).toContain('负责图索引与查询。');
  });

  it('截断标记只在对应节出现', () => {
    const model = tinyModel();
    const md = renderModuleMd(model, {
      ...model.modules[0],
      filesTruncated: true,
      symbolsTruncated: true,
    });
    expect(md).toContain('## 文件（已按上限截断）');
    expect(md).toContain('## 热点符号（已按上限截断）');
  });

  it('聚合模块（src）标注口径', () => {
    const model = tinyModel();
    const md = renderModuleMd(model, {
      ...model.modules[0],
      path: 'src',
      files: ['src/extension.ts'],
    });
    expect(md).toContain('聚合模块：该模块的上下游按整棵子树聚合');
  });

  it('标题里的反引号不会破坏结构；单元格内的竖线被转义', () => {
    const model = tinyModel();
    const md = renderModuleMd(model, {
      ...model.modules[0],
      files: ['src/core/a|b.ts'],
      symbols: [{ name: 'we`ird', kind: 'function', file: 'src/core/a|b.ts', line: 1, heat: 1 }],
      upstream: [],
      downstream: [],
    });
    expect(md).toContain('- `src/core/a|b.ts`');
    expect(md).toContain('| `we\'ird` | function | `src/core/a\\|b.ts:1` | 1 |');
  });
});

describe('renderSymbolsMd', () => {
  it('字节级快照', () => {
    const md = renderSymbolsMd(tinyModel());
    expect(md).toBe(
      [
        HDR,
        '',
        '# 热点符号 TOP 1',
        '',
        '> 热度 = 代码内部复用度（非测试文件中的被调用次数）；仅统计全库唯一名符号。',
        '',
        '| # | 符号 | 类型 | 位置 | 热度 |',
        '|---:|---|---|---|---:|',
        '| 1 | `foo` | function | `src/core/a.ts:3` | 7 |',
        '',
      ].join('\n'),
    );
  });

  it('排序按传入顺序（build 已排好），序号从 1 起', () => {
    const model = tinyModel({
      topSymbols: [
        { name: 'hot', kind: 'function', file: 'a.ts', line: 1, heat: 9 },
        { name: 'cold', kind: 'function', file: 'b.ts', line: 2, heat: 1 },
      ],
      stats: { files: 1, symbols: 2, modules: 1, truncated: false },
    });
    const md = renderSymbolsMd(model);
    expect(md).toContain('| 1 | `hot` |');
    expect(md).toContain('| 2 | `cold` |');
  });
});

describe('renderWikiHtml', () => {
  it('符号名含 < > & 时被转义，不破坏结构', () => {
    const model = tinyModel({
      modules: [
        {
          ...tinyModel().modules[0],
          symbols: [{ name: '<img src=x>', kind: 'function', file: 'a<b>.ts', line: 1, heat: 1 }],
        },
      ],
    });
    const html = renderWikiHtml(model, { ageMs: 5 * 60_000, dirLabel: '.devseeker/knowledge/wiki' });
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('a&lt;b&gt;.ts');
  });

  it('展示"距上次生成"与产物目录，空模型给指引', () => {
    const html = renderWikiHtml(tinyModel(), { ageMs: 2 * 3_600_000, dirLabel: 'wiki' });
    expect(html).toContain('距上次生成 2.0 小时前');
    expect(html).toContain('产物：wiki');

    const empty = renderWikiHtml(
      tinyModel({ modules: [], stats: { files: 0, symbols: 0, modules: 0, truncated: false } }),
    );
    expect(empty).toContain('暂无数据');
  });

  it('脚本只做"重新生成"一条消息', () => {
    const html = renderWikiHtml(tinyModel());
    expect(html).toContain('id="regen"');
    expect(html).not.toContain('acquireVsCodeApi'); // 由 base.ts 外壳注入
  });
});

describe('moduleSlug', () => {
  it('把路径变成安全文件名', () => {
    expect(moduleSlug('src/core')).toBe('src-core');
    expect(moduleSlug('.')).toBe('root');
    expect(moduleSlug('webview-ui')).toBe('webview-ui');
    expect(moduleSlug('a/b:c')).toBe('a-b-c');
  });
});
