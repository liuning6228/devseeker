/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Repo Wiki · 命令接线（`devSeeker.wiki.generate` / `devSeeker.wiki.open`）
 *
 * 单独成文件的原因与 `ui/general-prefs.ts` 相同：`extension.ts` 已经 850+ 行，
 * 而这里要接图索引、模型、成本记账、面板四件事，塞进去只会更难读。
 *
 * 两条命令共用同一个 `runGenerate()`，所以"命令生成的产物"和"面板里点重新生成
 * 的产物"必然一致（e2e seam 也走 `generateWiki` 这条路径）。
 */

import { promises as fsp } from 'node:fs';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import { getLogger } from '../infra/logger.js';
import { getPrimaryRootPath } from '../core/workspace/roots.js';
import { toAgentError } from '../core/errors/index.js';
import { getCostTrackerRef } from '../core/cost/shared.js';
import {
  buildWikiModel,
  defaultWikiDir,
  generateWiki,
  readLastGeneratedAt,
  wikiDirLabel,
  type GenerateWikiResult,
  type WikiGraphSource,
} from '../core/wiki/index.js';
import type { GraphIndex } from '../core/index/graph-index.js';
import type { IProvider } from '../providers/base.js';
import { getProviderRegistry } from '../providers/registry.js';
import { getLevelProviderId, type ProviderType } from '../providers/model-config.js';
import { readGeneralPrefs } from './general-prefs.js';
import { openWikiPanel, type WikiPanelInput } from '../webview/panels/wiki-panel.js';

const log = getLogger('wiki');

/** 取图索引（由 extension.ts 注入：`DualMindChatPanel.current?.awaitGraphIndex()`） */
export type GraphIndexGetter = () => Promise<GraphIndex | undefined>;

/** 让 `buildWikiModel` 拿到的空图占位（无图时也能渲染/落盘"暂无数据"） */
const EMPTY_GRAPH: WikiGraphSource = {
  size: () => 0,
  listFiles: () => [],
  getHotSymbols: () => [],
  findRelatedModules: () => ({ upstream: [], downstream: [] }),
};

function toastSummary(res: GenerateWikiResult): string {
  const s = res.summary;
  const parts = [
    `已生成 ${s.modules} 个模块 / ${s.symbols} 个符号`,
    `跳过 ${s.skipped} 个未变`,
    `${s.elapsedMs}ms`,
  ];
  if (s.truncated) parts.push('已按上限裁剪');
  if (s.modules === 0) parts.push('代码图为空，请先执行 devSeeker.reindex');
  return parts.join(' · ');
}

/**
 * 生成 + 落盘（命令与面板共用）。
 *
 * `withProgress` 只在命令里包：面板的"重新生成"已经有按钮态，再弹通知会重复。
 */
async function runGenerate(
  getGraph: GraphIndexGetter,
  progress?: (message: string) => void,
): Promise<GenerateWikiResult> {
  const workspaceRoot = getPrimaryRootPath();
  if (!workspaceRoot) throw new Error('未打开工作区，无法生成 Wiki');
  const graph = await getGraph();
  // 空图必须**直接失败**，不能“写一份空 OVERVIEW”：
  // `writeWiki` 会把“新模型里没有的模块”当作已消失模块删页，空模型 = 把已有产物全删。
  // 面板没打开 / 建图失败 / 等待超时都会走到这里（图索引挂在面板实例上）。
  if (!graph || graph.size() === 0) {
    throw new Error('代码图尚未就绪（0 个符号），请先执行 DevSeeker: Reindex Codebase 后再生成 Wiki');
  }

  const prefs = readGeneralPrefs(vscode.workspace.getConfiguration('devSeeker'));
  return generateWiki({
    workspaceRoot,
    graph,
    onProgress: progress,
    // 摘要默认关（方案 §C.3.4）：打开才解一次 Provider，且只对 TOP 10 模块各调一次
    summarize: prefs.wikiLlmSummary
      ? {
          resolveProvider: resolveWikiProvider,
          readFile: (abs) => fsp.readFile(abs, 'utf8'),
          record: (info) => {
            try {
              getCostTrackerRef().record(
                info.provider.id,
                { promptTokens: info.promptTokens, completionTokens: info.completionTokens },
                info.provider.pricing,
                {
                  operation: 'wiki',
                  ...(info.model !== undefined ? { model: info.model } : {}),
                },
              );
            } catch (e) {
              log.debug({ err: String(e) }, 'wiki cost record failed');
            }
          },
          notify: (text) => void vscode.window.setStatusBarMessage(`[DevSeeker] ${text}`, 4000),
        }
      : undefined,
  });
}

/**
 * Wiki 摘要用的模型：与行内补全同一条降级链（L2 → 默认 provider）。
 *
 * `readRawLevelSettings` 不做 trim，注册侧做 trim：用户只输空格时必须当"未配置"。
 * L2 未配置时 `llm:L2` 根本不注册，`get()` 必返 undefined，所以后面必须显式降级。
 */
function resolveWikiProvider(): { provider: IProvider; model?: string } | undefined {
  const registry = getProviderRegistry();
  const config = vscode.workspace.getConfiguration('devSeeker');
  const raw = registry.readRawLevelSettings(config, 'llm', 2);
  const providerType = (raw.provider ?? '').trim();

  let provider: IProvider | undefined = providerType
    ? registry.get(getLevelProviderId(providerType as ProviderType, 2, 'llm'))
    : undefined;
  provider ??= registry.getDefaultProvider('llm');
  if (!provider) return undefined;
  if (!registry.hasUsableCredentials(provider.id)) return undefined;

  const model = (raw.model ?? '').trim() || undefined;
  return { provider, model };
}

/** 面板数据：manifest 里的时间 + 现算模型（磁盘只存 .md，不存模型） */
async function loadPanelInput(getGraph: GraphIndexGetter): Promise<WikiPanelInput | undefined> {
  const workspaceRoot = getPrimaryRootPath();
  if (!workspaceRoot) return undefined;
  const dir = defaultWikiDir(workspaceRoot);
  const last = await readLastGeneratedAt(dir);
  if (last === undefined) return undefined;

  const graph = await getGraph();
  const model = buildWikiModel(graph ?? EMPTY_GRAPH, {
    generatedAt: last,
    root: basename(workspaceRoot),
  });
  return {
    model,
    ageMs: Date.now() - last,
    dirLabel: wikiDirLabel(workspaceRoot),
  };
}

/** 注册两条命令；返回可销毁句柄（由 extension.ts 推进 subscriptions） */
export function registerWikiCommands(
  context: vscode.ExtensionContext,
  getGraph: GraphIndexGetter,
): vscode.Disposable {
  const generate = vscode.commands.registerCommand('devSeeker.wiki.generate', async () => {
    log.info('command: wiki.generate');
    try {
      const res = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'DevSeeker · 生成仓库 Wiki',
          cancellable: false,
        },
        async (progress) => {
          progress.report({ message: '准备…' });
          return runGenerate(getGraph, (message) => progress.report({ message }));
        },
      );
      log.info(
        { modules: res.summary.modules, written: res.summary.written, dir: res.summary.dir },
        'wiki generated',
      );
      void vscode.window.showInformationMessage(`DevSeeker Wiki：${toastSummary(res)}`);
    } catch (e) {
      const err = toAgentError(e);
      log.error({ code: err.code, msg: err.message }, 'wiki.generate failed');
      void vscode.window.showErrorMessage(`生成 Wiki 失败：${err.toUserMessage()}`);
    }
  });

  const open = vscode.commands.registerCommand('devSeeker.wiki.open', async () => {
    log.info('command: wiki.open');
    try {
      await openWikiPanel(context, {
        load: () => loadPanelInput(getGraph),
        regenerate: async () => {
          try {
            const res = await runGenerate(getGraph);
            return { ok: true, message: toastSummary(res) };
          } catch (e) {
            const err = toAgentError(e);
            log.error({ code: err.code, msg: err.message }, 'wiki regenerate failed');
            return { ok: false, message: `生成失败：${err.toUserMessage()}` };
          }
        },
      });
    } catch (e) {
      const err = toAgentError(e);
      log.error({ code: err.code, msg: err.message }, 'wiki.open failed');
      void vscode.window.showErrorMessage(`打开 Wiki 面板失败：${err.toUserMessage()}`);
    }
  });

  return vscode.Disposable.from(generate, open);
}
