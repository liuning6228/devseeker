/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Repo Wiki · 渲染（纯函数，字节级确定）
 *
 * 铁律：**三个 .md 里不许出现时间戳**。
 * 方案 §C.3.2 已经算过这笔账：写了 `generatedAt` 则每次生成都变 → 砸掉
 * `written === 0` 的增量验收；不写又会让时间戳停在首次。所以时间戳只进
 * `manifest.json`，`.md` 只承载"由模型决定的内容"。
 *
 * （§C.5 提过"头部写 `<!-- hash commit generatedAt -->`"，与 §C.3.2 冲突；
 * 这里按 §C.3.2 执行——commit 可由调用方用 `opts.commit` 显式注入，v1 默认不传。）
 */

import type { WikiModel, WikiModule, WikiSymbol } from './types.js';

/** 产物首行标记：让人一眼看出这不是 LLM 写的架构说明 */
export const WIKI_GENERATED_HEADER =
  '<!-- generated-by: DevSeeker Repo Wiki (代码图自动生成，未使用模型推理) -->';

/** 模块页文件名（`src/core` → `src-core.md`） */
export function moduleSlug(modulePath: string): string {
  const slug = modulePath
    .replace(/\\/g, '/')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'root';
}

/** Markdown 行内代码：名字里含反引号时降级为去反引号，避免破坏结构 */
function mdCode(s: string): string {
  return `\`${s.replace(/`/g, "'")}\``;
}

/** 表格单元格文本转义（`|` 会拆表格，换行会拆行） */
function mdCell(s: string): string {
  return s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function cmdCell(s: string): string {
  return mdCode(mdCell(s));
}

/**
 * 散文段落（目前只有 LLM 摘要）。
 *
 * 摘要是**模型生成**的，而模型读过仓库内容（可含 prompt injection）：若原样插入，
 * 一个 ```` ``` ```` 围栏或行首 `##` 就能拆掉页面结构，这段文本还会经
 * `search_knowledge` 回流到主对话。所以压成单行、转义竖线、并给行首结构字符加 \。
 */
function mdProse(s: string): string {
  const oneLine = s
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\|/g, '\\|');
  // `~` 必须在内：markdown 的 `~~~` 也是围栏，行首一个 `~~~` 就能把后续页面吞进代码块。
  // `<` 同理（行首 `<!--` 开启 HTML 注释）。
  return /^[#>*+\d~<-]/.test(oneLine) ? `\\${oneLine}` : oneLine;
}

/**
 * 模块页文件名分配（按出现顺序，slug 冲突时加 `-2`、`-3`…）。
 *
 * **必须与 `store.writeWiki` 的落盘名一致**：OVERVIEW 里的链接用的是这里的结果，
 * 两边各算一套会让 `src/a-b` 与 `src/a/b` 这种同 slug 模块在总览里指向错误的页。
 */
export function assignModuleFiles(paths: string[]): string[] {
  const used = new Set<string>();
  return paths.map((p) => {
    const base = moduleSlug(p);
    let name = `${base}.md`;
    let n = 2;
    while (used.has(name)) {
      name = `${base}-${n}.md`;
      n += 1;
    }
    used.add(name);
    return name;
  });
}

/** 元素级文本转义（HTML 渲染用） */
function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function symbolRows(symbols: WikiSymbol[]): string {
  if (symbols.length === 0) return '';
  return symbols
    .map(
      (s) =>
        `| ${mdCode(s.name)} | ${mdCell(s.kind)} | ${cmdCell(`${s.file}:${s.line}`)} | ${s.heat} |`,
    )
    .join('\n');
}

// ─────────── OVERVIEW.md ───────────

/**
 * 仓库总览：一屏看完"有哪些模块、谁热、谁依赖谁"。
 *
 * 不列全部文件（那会让 OVERVIEW 变成文件清单），只给模块级索引 + 各模块页链接。
 */
export function renderOverviewMd(model: WikiModel): string {
  const lines: string[] = [WIKI_GENERATED_HEADER, ''];
  lines.push(`# 仓库总览${model.root ? ` · ${mdCell(model.root)}` : ''}`, '');
  lines.push('> 由代码图自动生成，未使用模型推理。热度 = 代码内部复用度（非测试文件中的被调用次数）。');
  lines.push('');
  lines.push(
    `- 模块：**${model.stats.modules}** · 收录文件：**${model.stats.files}** · 热点符号：**${model.stats.symbols}**`,
  );
  if (model.stats.truncated) {
    lines.push('- ⚠️ 已达产出上限并被裁剪（详见各模块页的"已截断"标注）');
  }
  lines.push('');

  if (model.modules.length === 0) {
    lines.push('_暂无数据：代码图为空，请先执行索引（`devSeeker.reindex`）后重新生成。_', '');
    return lines.join('\n');
  }

  lines.push('## 模块', '');
  lines.push('| 模块 | 文件 | 符号 | 热度 | 上游 | 下游 |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  const files = assignModuleFiles(model.modules.map((m) => m.path));
  model.modules.forEach((m, i) => {
    lines.push(
      `| [${cmdCell(m.path)}](modules/${files[i]}) | ${m.files.length} | ${m.symbols.length} | ${m.heat} | ${m.upstream.length} | ${m.downstream.length} |`,
    );
  });
  lines.push('');
  return lines.join('\n');
}

// ─────────── modules/<slug>.md ───────────

/** 单模块页：职责（可选 LLM）→ 文件清单 → 热点符号 → 上下游 */
export function renderModuleMd(model: WikiModel, module: WikiModule): string {
  const lines: string[] = [WIKI_GENERATED_HEADER, ''];
  lines.push(`# 模块 · ${mdCode(module.path)}`, '');
  lines.push(
    `> 上游 ${module.upstream.length} · 下游 ${module.downstream.length} · 文件 ${module.files.length} · 热点符号 ${module.symbols.length} · 热度 ${module.heat}`,
  );
  lines.push(`> 所属仓库：${mdCell(model.root || '(未命名)')}`);
  lines.push('');

  if (module.summary) {
    lines.push('## 模块职责（模型生成）', '', mdProse(module.summary), '');
  }

  lines.push(`## 文件${module.filesTruncated ? '（已按上限截断）' : ''}`, '');
  if (module.files.length === 0) lines.push('_（无）_', '');
  else {
    for (const f of module.files) lines.push(`- ${mdCode(f)}`);
    lines.push('');
  }

  lines.push(`## 热点符号${module.symbolsTruncated ? '（已按上限截断）' : ''}`, '');
  if (module.symbols.length === 0) lines.push('_（无）_', '');
  else {
    lines.push('| 符号 | 类型 | 位置 | 热度 |');
    lines.push('|---|---|---|---:|');
    lines.push(symbolRows(module.symbols));
  }
  lines.push('');

  lines.push('## 上下游', '');
  const depList = (label: string, deps: string[]): void => {
    lines.push(`- **${label}**：${deps.length === 0 ? '_（无）_' : deps.map(mdCode).join('、')}`);
  };
  depList('上游（谁依赖我）', module.upstream);
  depList('下游（我依赖谁）', module.downstream);
  lines.push('');
  if (module.path === 'src' || module.path === '.') {
    lines.push(
      '> 聚合模块：该模块的上下游按整棵子树聚合（目录前缀天然覆盖子目录），仅用于总览定位。',
      '',
    );
  }
  return lines.join('\n');
}

/** 全部模块页（按 model.modules 顺序拼接；store 逐页取用，这里供预览/测试） */
export function renderModulesMd(model: WikiModel): string {
  return model.modules.map((m) => renderModuleMd(model, m)).join('\n');
}

// ─────────── SYMBOLS.md ───────────

/** 全局热点符号 TOP N */
export function renderSymbolsMd(model: WikiModel): string {
  const lines: string[] = [WIKI_GENERATED_HEADER, ''];
  lines.push(`# 热点符号 TOP ${model.topSymbols.length}`, '');
  lines.push('> 热度 = 代码内部复用度（非测试文件中的被调用次数）；仅统计全库唯一名符号。');
  lines.push('');
  if (model.topSymbols.length === 0) {
    lines.push('_（无）_', '');
    return lines.join('\n');
  }
  lines.push('| # | 符号 | 类型 | 位置 | 热度 |');
  lines.push('|---:|---|---|---|---:|');
  model.topSymbols.forEach((s, i) => {
    lines.push(
      `| ${i + 1} | ${mdCode(s.name)} | ${mdCell(s.kind)} | ${cmdCell(`${s.file}:${s.line}`)} | ${s.heat} |`,
    );
  });
  lines.push('');
  return lines.join('\n');
}

// ─────────── 面板 HTML（body 片段） ───────────

export interface WikiHtmlOptions {
  /** 距上次生成的毫秒数（undefined = 未知） */
  ageMs?: number;
  /** 产物目录（相对工作区，展示用） */
  dirLabel?: string;
}

/**
 * 只读面板的 body 片段（外壳由 `panels/wiki-panel.ts` 套 `renderBaseHtml`）。
 *
 * 交互只有两个：展开/收起模块（原生 details）、「重新生成」按钮（postMessage）。
 * 不做编辑器跳转：路径来自图索引（相对路径），点开要额外解析工作区根，
 * 收益不抵复杂度，v1 只读。
 */
export function renderWikiHtml(model: WikiModel, opts: WikiHtmlOptions = {}): string {
  const genAt = model.generatedAt > 0 ? new Date(model.generatedAt) : undefined;
  const ageText =
    opts.ageMs !== undefined
      ? opts.ageMs < 0
        ? '未知'
        : opts.ageMs < 60_000
          ? '刚刚'
          : opts.ageMs < 3_600_000
            ? `${Math.round(opts.ageMs / 60_000)} 分钟前`
            : `${(opts.ageMs / 3_600_000).toFixed(1)} 小时前`
      : '未知';

  const meta = [
    `<span class="pill">模块 ${model.stats.modules}</span>`,
    `<span class="pill">文件 ${model.stats.files}</span>`,
    `<span class="pill">符号 ${model.stats.symbols}</span>`,
    model.stats.truncated ? '<span class="pill warn">已截断</span>' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const head = `<div class="box">
  <div class="row" style="justify-content:space-between;">
    <div class="row">
      <strong>${esc(model.root || '仓库')}</strong>
      ${meta}
    </div>
    <button id="regen">重新生成</button>
  </div>
  <div class="muted" style="font-size:11px;margin-top:6px;">
    由代码图自动生成，未使用模型推理 · 距上次生成 ${esc(ageText)}${
      genAt ? ` · ${esc(genAt.toISOString().replace('T', ' ').slice(0, 19))}` : ''
    }${opts.dirLabel ? ` · 产物：${esc(opts.dirLabel)}` : ''}
  </div>
</div>`;

  if (model.modules.length === 0) {
    return `${head}\n<div class="empty">暂无数据：代码图为空或尚未生成。点击「重新生成」前请先执行 <code>devSeeker.reindex</code>。</div>`;
  }

  const modules = model.modules
    .map((m) => {
      const files = m.files.length
        ? m.files.map((f) => `<li><code>${esc(f)}</code></li>`).join('')
        : '<li class="muted">（无）</li>';
      const syms = m.symbols.length
        ? m.symbols
            .map(
              (s) =>
                `<tr><td><code>${esc(s.name)}</code></td><td>${esc(s.kind)}</td><td><code>${esc(
                  `${s.file}:${s.line}`,
                )}</code></td><td>${esc(String(s.heat))}</td></tr>`,
            )
            .join('')
        : '';
      const symTable = syms
        ? `<table><thead><tr><th>符号</th><th>类型</th><th>位置</th><th>热度</th></tr></thead><tbody>${syms}</tbody></table>`
        : '<div class="muted">（无热点符号）</div>';
      const deps = (label: string, list: string[]): string =>
        `<div style="margin-top:4px;"><span class="muted">${label}：</span>${
          list.length ? list.map((d) => `<code>${esc(d)}</code>`).join(' ') : '<span class="muted">（无）</span>'
        }</div>`;
      const summary = m.summary
        ? `<div style="margin:6px 0;padding:6px 8px;border-left:2px solid var(--accent);">${esc(m.summary)}</div>`
        : '';
      return `<details class="box">
  <summary>
    <strong><code>${esc(m.path)}</code></strong>
    <span class="muted" style="font-size:11px;">文件 ${m.files.length} · 符号 ${m.symbols.length} · 热度 ${m.heat}</span>
  </summary>
  ${summary}
  <div style="margin-top:8px;"><span class="muted">文件：</span><ul style="margin:4px 0 0 16px;">${files}</ul></div>
  <div style="margin-top:8px;">${symTable}</div>
  ${deps('上游（谁依赖我）', m.upstream)}
  ${deps('下游（我依赖谁）', m.downstream)}
</details>`;
    })
    .join('\n');

  const top = model.topSymbols.length
    ? `<details class="box"><summary><strong>全局热点符号 TOP ${model.topSymbols.length}</strong></summary>
  <table style="margin-top:8px;"><thead><tr><th>#</th><th>符号</th><th>类型</th><th>位置</th><th>热度</th></tr></thead><tbody>
  ${model.topSymbols
    .map(
      (s, i) =>
        `<tr><td>${i + 1}</td><td><code>${esc(s.name)}</code></td><td>${esc(s.kind)}</td><td><code>${esc(
          `${s.file}:${s.line}`,
        )}</code></td><td>${esc(String(s.heat))}</td></tr>`,
    )
    .join('')}
  </tbody></table></details>`
    : '';

  return `${head}\n${modules}\n${top}`;
}

/** 面板脚本（nonce 由外壳注入；`acquireVsCodeApi` 由 base.ts 提供给 window.__vscode） */
export const WIKI_PANEL_SCRIPT = `
  document.getElementById('regen')?.addEventListener('click', () => {
    window.__vscode.postMessage({ type: 'regenerate' });
  });
`;
