/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Repo Wiki · 只读面板
 *
 * 照抄 `context-panel.ts` 的范式（纯函数 HTML + `refresh` 消息，零 React 依赖），
 * 但把"获取数据"和"重新生成"都做成注入，这样面板文件本身不碰图索引，
 * 也不会把 `panel.ts` 的 6800 行再撑大一圈。
 *
 * 消息面只有两个：
 *   - `regenerate`：调 `deps.regenerate()`（生成 + 落盘）后重渲染；
 *   - `refresh`：只重渲染（例如用户在外部跑了生成命令）。
 *
 * 为什么不在这里做"点击跳转到源码"：产物里是相对路径，跳转要额外解析工作区根
 * 且要处理"文件已被删"，收益不抵复杂度；v1 只读。
 */

import * as vscode from 'vscode';
import { renderWikiHtml, WIKI_PANEL_SCRIPT, type WikiModel } from '../../core/wiki/index.js';
import { renderBaseHtml, genPanelNonce } from './base.js';

export interface WikiPanelInput {
  model: WikiModel;
  /** 距上次生成的毫秒数（无产物时 undefined） */
  ageMs?: number;
  /** 产物目录展示路径 */
  dirLabel?: string;
}

export interface WikiPanelDeps {
  /** 取当前应展示的数据；从未生成过返回 undefined（面板给出"立即生成"引导） */
  load(): Promise<WikiPanelInput | undefined>;
  /** 生成 + 落盘；返回一句话结果（显示在面板顶部） */
  regenerate(): Promise<{ message: string; ok: boolean }>;
}

/** 纯函数：把数据渲染成完整 HTML（外壳 + body + 脚本） */
export function buildWikiPanelHtml(
  input: WikiPanelInput,
  nonce: string,
  cspSource: string,
  banner?: { message: string; ok: boolean },
): string {
  const body =
    (banner
      ? `<div class="box"><span class="pill ${banner.ok ? 'ok' : 'warn'}">${
          banner.ok ? '完成' : '提示'
        }</span> <span class="muted" style="font-size:11px;">${escapeInline(banner.message)}</span></div>`
      : '') + renderWikiHtml(input.model, { ageMs: input.ageMs, dirLabel: input.dirLabel });
  return renderBaseHtml({
    title: 'DevSeeker · Wiki',
    nonce,
    cspSource,
    body,
    style: 'details.box > summary { cursor: pointer; } details.box { padding: 6px 12px; }',
    script: WIKI_PANEL_SCRIPT,
  });
}

/** 从未生成过时的占位（避免"打开面板一片空白"） */
export function buildWikiEmptyPanelHtml(nonce: string, cspSource: string): string {
  return renderBaseHtml({
    title: 'DevSeeker · Wiki',
    nonce,
    cspSource,
    body: `<div class="box"><div class="row" style="justify-content:space-between;">
  <strong>仓库 Wiki 尚未生成</strong>
  <button id="regen">立即生成</button>
</div>
<div class="muted" style="font-size:11px;margin-top:6px;">
  产物会写入 <code>.devseeker/knowledge/wiki/</code>，生成后 <code>search_knowledge</code> 可直接命中。
  默认不使用模型推理（模块摘要需在「设置 → 通用」打开）。
</div></div>`,
    style: '',
    script: WIKI_PANEL_SCRIPT,
  });
}

function escapeInline(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 打开面板（已打开则复用：只重渲染，不再新建 tab） */
const CURRENT = new WeakMap<vscode.ExtensionContext, vscode.WebviewPanel>();

interface PanelState {
  sub?: vscode.Disposable;
}
const STATES = new WeakMap<vscode.WebviewPanel, PanelState>();

export async function openWikiPanel(
  context: vscode.ExtensionContext,
  deps: WikiPanelDeps,
): Promise<vscode.WebviewPanel> {
  let panel = CURRENT.get(context);
  if (!panel) {
    const created = vscode.window.createWebviewPanel(
      'devSeeker.wikiPanel',
      'DevSeeker · Wiki',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [context.extensionUri],
      },
    );
    panel = created;
    CURRENT.set(context, created);
    const state: PanelState = {};
    STATES.set(created, state);
    // 销毁清理只注册一次：重复 open 只换消息订阅，不叠监听
    created.onDidDispose(() => {
      state.sub?.dispose();
      state.sub = undefined;
      if (CURRENT.get(context) === created) CURRENT.delete(context);
    });
  }
  const target = panel;

  const rerender = async (banner?: { message: string; ok: boolean }): Promise<void> => {
    const input = await deps.load();
    const nonce = genPanelNonce();
    target.webview.html = input
      ? buildWikiPanelHtml(input, nonce, target.webview.cspSource, banner)
      : buildWikiEmptyPanelHtml(nonce, target.webview.cspSource);
  };

  await rerender();

  const sub = target.webview.onDidReceiveMessage(async (msg) => {
    const type = (msg as { type?: string } | undefined)?.type;
    if (type === 'refresh') {
      await rerender();
    } else if (type === 'regenerate') {
      const res = await deps.regenerate();
      await rerender(res);
    }
  });
  const state = STATES.get(target);
  if (state) {
    state.sub?.dispose();
    state.sub = sub;
  } else {
    // 面板不是本函数创建的（理论不可达）：交给扩展订阅兜底回收
    context.subscriptions.push(sub);
  }

  target.reveal(target.viewColumn ?? vscode.ViewColumn.Beside);
  return target;
}
