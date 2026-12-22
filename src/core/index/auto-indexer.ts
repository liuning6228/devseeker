/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * B-1.0.1-A · 打开工作区自动后台索引
 *
 * 目标：用户打开 VS Code 进入一个项目工作区时，DevSeeker 扩展激活后在后台
 * 悄悄建立代码库索引，避免「代码库未索引」黄条常驻。
 *
 * 设计要点：
 *  - 只在工作区存在「项目标识文件」（package.json / tsconfig.json / go.mod
 *    / pyproject.toml / Cargo.toml / pom.xml 等）时触发；纯文档仓库或空目
 *    录不触发。
 *  - 激活后延迟 3s 执行，避开冷启动与其他 activate 任务争抢 CPU。
 *  - 24h 内只触发一次（workspaceState 持久化时间戳）；后续打开直接加载已
 *    持久化的索引。embedding 配置指纹变化时忽略该时间戳（旧向量不可复用）。
 *  - 如果 `CodebaseIndex.create` loadFromFile 到非空数据（`size() > 0`），说
 *    明已有现成索引，直接更新 marker、跳过 reindex。
 *  - API Key 缺失 / embedder 构造失败 / reindex 失败：只打 log，不弹 UI，
 *    不影响用户其他操作。
 *  - 所有副作用可注入（buildEmbedder / createIndex / now / fs 存在性检查），
 *    便于单测。
 */

import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  CodebaseIndex,
  defaultIndexStorePath,
  type CodebaseIndexOptions,
  type CodebaseIndexLike,
} from './codebase-index.js';
import {
  Bm25CodebaseIndex,
  defaultBm25IndexStorePath,
  type Bm25CodebaseIndexOptions,
} from './bm25-codebase-index.js';
import { scanWorkspace, type ScanResult } from './scanner.js';
import {
  OpenAICompatibleEmbedder,
  OllamaEmbedder,
  QwenEmbedder,
  OPENAI_DEFAULT_BASE,
  QWEN_DEFAULT_BASE,
  type Embedder,
} from './embedder.js';
import { WorkerEmbedder } from './worker-embedder.js';
import { probeLocalOnnx, type LocalOnnxProbe } from './embed-capability.js';
import { localModelEmbedderParams } from './model-tiers.js';
import type { Logger } from 'pino';
import { getPrimaryRootPath } from '../workspace/roots.js';

/** 任一命中即视为「值得索引」的项目。纯 README 仓库不触发。 */
export const PROJECT_MARKER_FILES: readonly string[] = [
  'package.json',
  'tsconfig.json',
  'go.mod',
  'pyproject.toml',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
  'mix.exs',
  'CMakeLists.txt',
  'Makefile',
  'requirements.txt',
];

/** 激活后延迟多久再触发后台索引（ms）。避让冷启动。 */
export const AUTO_INDEX_DELAY_MS = 3_000;

/** workspaceState 中保存「上次自动索引时间戳」的 key。 */
export const AUTO_INDEX_MARKER_KEY = 'devSeeker.autoIndex.lastRun';

/**
 * workspaceState 中保存「上次建索引时的 embedding 配置指纹」的 key。
 *
 * 只靠 24h 时间戳判断会漏掉「配置变了但面板没开」的场景：激活时跳过自动重建，
 * 随后面板打开时向量库发现 modelId/维度不匹配会把旧数据清空，索引归零却没人重建。
 * 指纹变化时忽略时间戳，强制重建一次。
 */
export const AUTO_INDEX_SIGNATURE_KEY = 'devSeeker.autoIndex.configSignature';

/** 参与指纹计算的配置键（任一变化都意味着旧向量不可复用）。 */
const EMBED_SIGNATURE_KEYS: readonly string[] = [
  'codebaseIndex.embedProvider',
  'codebaseIndex.embedApiKey',
  'codebaseIndex.embedBaseUrl',
  'codebaseIndex.embedModel',
  'codebaseIndex.embedDimension',
  'codebaseIndex.embedBatchSize',
  'codebaseIndex.embedTimeoutMs',
  'codebaseIndex.embedMaxInputChars',
  'codebaseIndex.localEmbeddingModel',
];

/**
 * 嵌入配置指纹：只读设置值、不构造 embedder（local-bert 也不会因此加载模型），
 * 用于判断上次成功建索引时的配置是否仍与当前一致。
 */
export function embedConfigSignature(config: vscode.WorkspaceConfiguration): string {
  const parts = EMBED_SIGNATURE_KEYS.map((key) => `${key}=${String(config.get(key) ?? '')}`);
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/** 同一工作区多久之内不重跑自动索引（ms）。 */
export const AUTO_INDEX_RERUN_MS = 24 * 60 * 60 * 1000;

/** 自动索引跳过/执行结果（用于单测与日志）。 */
export type AutoIndexOutcome =
  | 'no-workspace'
  | 'no-project-marker'
  | 'recently-ran'
  | 'no-api-key'
  | 'embedder-failed'
  | 'already-populated'
  | 'reconciled'
  | 'reindexed'
  | 'reindex-failed';

/** B-1.0.1-D · 状态回调的状态枚举（与 index-status-bar.ts IndexState 对齐） */
export type AutoIndexState =
  | 'no-workspace'
  | 'indexing'
  | 'ready'
  | 'empty'
  | 'error';

/** 状态回调载荷。 */
export interface AutoIndexStateInfo {
  fileCount?: number;
  message?: string;
}

/** 可注入的依赖集合。默认值通过 `createDefault*` 工厂生成，便于单测替换。 */
export interface AutoIndexerDeps {
  context: vscode.ExtensionContext;
  log: Logger;
  /** 工作区根路径；默认读 `getPrimaryRootPath()`（M7-4 · 多根工作区的主根）。 */
  workspaceRoot?: string;
  /** 文件存在性检查；默认走 fs.access。 */
  exists?: (path: string) => Promise<boolean>;
  /**
   * 构造 embedder；返回 undefined 表示 API Key 缺失或构造失败（软跳过）。
   * v1.2.0：可以返回 Promise 以支持 local-bert 异步加载；单测的同步实现依然兼容。 */
  buildEmbedder?: (
    config: vscode.WorkspaceConfiguration,
  ) => Embedder | undefined | Promise<Embedder | undefined>;
  /** 构造 CodebaseIndex；默认用 CodebaseIndex.create。 */
  createIndex?: (opts: CodebaseIndexOptions) => Promise<CodebaseIndex>;
  /**
   * W13.4-C-2 · 构造 Bm25CodebaseIndex；默认用 Bm25CodebaseIndex.create。
   * provider='bm25' 时走此路径，完全绕过 embedder 构造。
   */
  createBm25Index?: (opts: Bm25CodebaseIndexOptions) => Promise<Bm25CodebaseIndex>;
  /** 时间注入（单测用）。 */
  now?: () => number;
  /** 调度注入：不给则默认使用 setTimeout。传 null 表示同步立即执行（单测用）。 */
  schedule?: ((fn: () => void | Promise<void>, delayMs: number) => void) | null;
  /** B-1.0.1-D · 状态变更回调，用于更新状态栏；不传则不推。 */
  onStateChange?: (state: AutoIndexState, info?: AutoIndexStateInfo) => void;
}

/**
 * 在 extension.activate() 末尾调用。
 *
 * 本函数**不抛异常**；所有错误只打 log，不影响扩展激活。
 * 同步返回一个 Promise，但 Promise 本身不会 reject。
 */
export async function maybeAutoReindex(deps: AutoIndexerDeps): Promise<AutoIndexOutcome> {
  const { context, log, onStateChange } = deps;
  const now = deps.now ?? (() => Date.now());
  const notify = (state: AutoIndexState, info?: AutoIndexStateInfo): void => {
    try { onStateChange?.(state, info); } catch { /* never throw */ }
  };

  // 1) 工作区守卫
  const workspaceRoot =
    deps.workspaceRoot ?? getPrimaryRootPath();
  if (!workspaceRoot) {
    log.debug('autoIndex: no workspace folder, skip');
    notify('no-workspace');
    return 'no-workspace';
  }

  // 2) 项目标识守卫
  const hasMarker = await anyMarkerExists(workspaceRoot, deps.exists);
  if (!hasMarker) {
    log.debug({ workspaceRoot }, 'autoIndex: no project marker, skip');
    return 'no-project-marker';
  }

  // 3) 24h 防重跑（配置指纹变了则忽略时间戳：旧向量已不可复用，必须重建）
  const config = vscode.workspace.getConfiguration('devSeeker');
  const signature = embedConfigSignature(config);
  const lastRun = context.workspaceState.get<number>(AUTO_INDEX_MARKER_KEY);
  const lastSignature = context.workspaceState.get<string>(AUTO_INDEX_SIGNATURE_KEY);
  const embedConfigChanged = lastSignature !== undefined && lastSignature !== signature;
  if (typeof lastRun === 'number' && now() - lastRun < AUTO_INDEX_RERUN_MS && !embedConfigChanged) {
    try {
      const manifest = await readIndexManifest(workspaceRoot);
      if (manifest) {
        const scan = await scanWorkspace(workspaceRoot, { maxFiles: configuredMaxFiles() });
        if (manifestMatchesScan(manifest, scan)) {
          log.debug({ workspaceRoot, lastRun }, 'autoIndex: recently ran and workspace unchanged, skip');
          return 'recently-ran';
        }
        log.info(
          { workspaceRoot, scanned: scan.files.length },
          'autoIndex: workspace changed since last run; bypass 24h marker to reconcile',
        );
      } else {
        log.info(
          { workspaceRoot },
          'autoIndex: recently ran but no index manifest; bypass 24h marker to reconcile',
        );
      }
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'autoIndex: manifest freshness check failed; bypass 24h marker');
    }
  }
  if (embedConfigChanged) {
    log.info(
      { workspaceRoot, lastSignature, signature },
      'autoIndex: embedding config changed since last run, bypass 24h marker',
    );
  }

  // 4) 构造 embedder（API Key 缺失 / local-bert 模型加载失败 → 软跳过，不打扰）
  const useDefaultEmbedder = deps.buildEmbedder === undefined;
  const buildEmbedder =
    deps.buildEmbedder ?? ((cfg) => defaultBuildEmbedder(cfg, context.extensionPath));
  // M2 · 云端优先：用户未显式选引擎但填了 embedApiKey 时走云端（避免 e5-small 冷启动拖慢检索）
  // M5-O2 · 并叠加平台能力：本平台没有 ONNX 原生库时自动降级 bm25
  const resolved = resolveEffectiveEmbedProvider(config, {
    localOnnx: probeLocalOnnx(context.extensionPath),
  });
  const provider = resolved.provider;

  // W13.4-C-2 · BM25 路径：完全绕过 embedder，直接分派到 Bm25CodebaseIndex。
  // 冷启动 <1s，零模型依赖；适合低配置机器 / CI / 隐私场景。
  if (provider === 'bm25') {
    if (resolved.fallbackFrom) {
      log.info(
        { from: resolved.fallbackFrom },
        'autoIndex: 本平台缺少 ONNX 原生库，local-bert 自动降级为 bm25',
      );
    }
    notify('indexing', {
      message: resolved.fallbackFrom
        ? '使用 BM25 lexical 索引（本机无 ONNX 原生库，已自动降级）'
        : '使用 BM25 lexical 索引（零模型保底）',
    });
    const runBm25 = (): Promise<AutoIndexOutcome> =>
      runBm25AutoReindex({
        ...deps,
        workspaceRoot,
        now,
        notify,
        signature,
      });
    const sch = deps.schedule === undefined ? defaultSchedule : deps.schedule;
    if (sch === null) return await runBm25();
    sch(() => {
      void runBm25().catch((e) => {
        log.warn({ err: (e as Error).message }, 'autoIndex(bm25): unexpected error');
        notify('error', { message: (e as Error).message });
      });
    }, AUTO_INDEX_DELAY_MS);
    return 'reindexed';
  }

  // v1.2.0 W13.6 · 默认路径 + local-bert 时，首次加载 ONNX 模型 5–10s。
  // 提前推一条黄条，避免用户觉得卡死。测试注入自定义 buildEmbedder 时不推，保持旧 state change 计数不变。
  if (useDefaultEmbedder) {
    if (provider === 'local-bert') {
      notify('indexing', { message: '正在加载离线 embedding 模型…（首次 5–10s）' });
    }
  }
  let embedder: Embedder | undefined;
  try {
    embedder = await buildEmbedder(config);
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'autoIndex: buildEmbedder threw');
    return 'embedder-failed';
  }
  if (!embedder) {
    log.debug('autoIndex: embedder unavailable (likely no API key), skip');
    return 'no-api-key';
  }

  // 5) 调度：默认延迟 3s，避开冷启动高峰
  const schedule = deps.schedule === undefined ? defaultSchedule : deps.schedule;
  const run = (): Promise<AutoIndexOutcome> =>
    runAutoReindex({
      ...deps,
      workspaceRoot,
      embedder: embedder as Embedder,
      now,
      notify,
      signature,
    });

  if (schedule === null) {
    // 单测路径：立即执行
    return await run();
  }

  // 生产路径：后台异步，不 await
  schedule(() => {
    void run().catch((e) => {
      log.warn({ err: (e as Error).message }, 'autoIndex: unexpected error');
      notify('error', { message: (e as Error).message });
    });
  }, AUTO_INDEX_DELAY_MS);
  return 'reindexed'; // 已调度，视作「将要重建」；真实结果由 run() 里打 log
}

/** 检查工作区根目录下是否存在任一项目标识文件。 */
export async function anyMarkerExists(
  workspaceRoot: string,
  exists?: (path: string) => Promise<boolean>,
): Promise<boolean> {
  const check = exists ?? defaultExists;
  for (const marker of PROJECT_MARKER_FILES) {
    if (await check(join(workspaceRoot, marker))) return true;
  }
  return false;
}

/** 真正执行 reindex 的内部函数。被 maybeAutoReindex 调度。 */
async function runAutoReindex(params: {
  context: vscode.ExtensionContext;
  log: Logger;
  workspaceRoot: string;
  embedder: Embedder;
  createIndex?: (opts: CodebaseIndexOptions) => Promise<CodebaseIndex>;
  now: () => number;
  notify: (state: AutoIndexState, info?: AutoIndexStateInfo) => void;
  signature: string;
}): Promise<AutoIndexOutcome> {
  const { context, log, workspaceRoot, embedder, now, notify, signature } = params;
  const createIndex = params.createIndex ?? ((opts) => CodebaseIndex.create(opts));

  let idx: CodebaseIndexLike | undefined;
  let indexedScan: ScanResult | undefined;
  try {
    const storePath = defaultIndexStorePath(workspaceRoot);
    idx = await createIndex({
      workspaceRoot,
      embedder,
      storePath,
      scanner: { maxFiles: configuredMaxFiles() },
      onScan: (scan) => { indexedScan = scan; },
    });
    const index = idx;

    // 若已有持久化数据（load 成功且 size > 0），说明无需再 reindex。
    // 只更新 marker 防止下次重跑。
    if (index.size() > 0) {
      const reconcile = await reconcileExistingIndex(index, workspaceRoot, log);
      if (reconcile === 'reconciled') {
        await recordSuccessfulRun(context, now, signature);
        notify('ready', { fileCount: scanCountSafely(index) });
        return 'reconciled';
      }
      await recordSuccessfulRun(context, now, signature);
      log.info(
        { workspaceRoot, size: index.size() },
        'autoIndex: existing index loaded, skip reindex',
      );
      // 容错：某些 mock/旧版本无 listIndexedFiles 时降级用 size()
      let fc = 0;
      try {
        fc = index.listIndexedFiles().length;
      } catch {
        fc = index.size();
      }
      notify('ready', { fileCount: fc });
      return 'already-populated';
    }

    log.info({ workspaceRoot }, 'autoIndex: reindex start');
    notify('indexing', { message: '后台扫描并向量化中…' });
    const stats = await index.reindex();
    await recordSuccessfulRun(context, now, signature);
    if (indexedScan) await writeIndexManifestFromScan(workspaceRoot, indexedScan, log);
    else await writeIndexManifest(workspaceRoot, log);

    // B-1.0.1-C · 0 files 时打诊断日志，列前 10 条被过滤样本与原因
    if (stats.filesScanned === 0) {
      log.warn(
        {
          workspaceRoot,
          filesSkippedExt: stats.filesSkippedExt,
          filesSkippedLarge: stats.filesSkippedLarge,
          filterSamples: stats.filterSamples,
        },
        'autoIndex: scanned 0 files, showing up to 10 filtered samples for diagnosis',
      );
      notify('empty', {
        fileCount: 0,
        message: '未扫到任何源码文件，点击重试或查看诊断日志。',
      });
    } else {
      notify('ready', {
        fileCount: stats.filesScanned,
        ...(stats.filesTruncated
          ? { message: `索引扫描达到 maxFiles 上限（${stats.filesScanned} 个文件）；未索引文件不会出现在检索与 repo map 中，可在设置中调高 codebaseIndex.maxFiles` }
          : {}),
      });
    }

    log.info(
      {
        workspaceRoot,
        filesScanned: stats.filesScanned,
        chunksEmbedded: stats.chunksEmbedded,
        durationMs: stats.durationMs,
      },
      'autoIndex: reindex done',
    );
    return 'reindexed';
  } catch (e) {
    // 失败不弹原生 UI（由调用方把 message 透出到状态栏/面板）
    log.warn(
      { workspaceRoot, err: (e as Error).message },
      'autoIndex: reindex failed, silently backoff',
    );
    notify('error', { message: (e as Error).message });
    return 'reindex-failed';
  } finally {
    // 及时关闭本实例的 DB 连接：sql.js 回退时每个实例各持一份内存快照，
    // 留着旧实例后续落盘会覆盖新索引。
    disposeIndexInstance(idx);
  }
}

/** 尽力关闭索引持有的 DB 连接（Bm25 实现没有 dispose，忽略即可）。 */
function disposeIndexInstance(idx: CodebaseIndexLike | undefined): void {
  if (!idx) return;
  const dispose = (idx as { dispose?: () => void }).dispose;
  if (typeof dispose === 'function') {
    try {
      dispose.call(idx);
    } catch {
      /* 释放失败不影响索引结果 */
    }
  }
}

const INDEX_MANIFEST_VERSION = 1;
type IndexManifest = Map<string, { mtimeMs: number; size: number }>;

function indexManifestPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.devseeker', 'data', 'index-manifest.json');
}

function configuredMaxFiles(): number {
  try {
    const raw = vscode.workspace
      .getConfiguration('devSeeker')
      .get<number>('codebaseIndex.maxFiles', 10_000);
    if (!Number.isFinite(raw)) return 10_000;
    return Math.max(500, Math.min(100_000, Math.floor(raw)));
  } catch {
    return 10_000;
  }
}

function manifestMatchesScan(
  manifest: Map<string, { mtimeMs: number; size: number }>,
  scan: { files: Array<{ relPath: string; mtimeMs: number; size: number }>; truncated: boolean },
): boolean {
  if (scan.truncated) return false;
  if (manifest.size !== scan.files.length) return false;
  for (const file of scan.files) {
    const prev = manifest.get(file.relPath);
    if (!prev || prev.mtimeMs !== file.mtimeMs || prev.size !== file.size) return false;
  }
  return true;
}

async function readIndexManifest(workspaceRoot: string): Promise<IndexManifest | null> {
  try {
    const raw = await fs.readFile(indexManifestPath(workspaceRoot), 'utf-8');
    const parsed = JSON.parse(raw) as { version?: number; files?: Record<string, unknown> };
    if (parsed.version !== INDEX_MANIFEST_VERSION || !parsed.files) return null;
    const out: IndexManifest = new Map();
    for (const [rel, value] of Object.entries(parsed.files)) {
      if (!Array.isArray(value) || value.length < 2) continue;
      const [mtimeMs, size] = value as [unknown, unknown];
      if (typeof mtimeMs !== 'number' || typeof size !== 'number') continue;
      out.set(rel, { mtimeMs, size });
    }
    return out;
  } catch {
    return null;
  }
}

async function writeIndexManifestFromScan(
  workspaceRoot: string,
  scan: Awaited<ReturnType<typeof scanWorkspace>>,
  log: Logger,
): Promise<void> {
  try {
    const files: Record<string, [number, number]> = {};
    for (const f of scan.files) files[f.relPath] = [f.mtimeMs, f.size];
    const target = indexManifestPath(workspaceRoot);
    const body = JSON.stringify({ version: INDEX_MANIFEST_VERSION, files });
    await fs.mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}`;
    try {
      await fs.writeFile(tmp, body, 'utf-8');
      await fs.rename(tmp, target);
    } catch {
      await fs.writeFile(target, body, 'utf-8').catch(() => undefined);
      await fs.unlink(tmp).catch(() => undefined);
    }
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'autoIndex: write index manifest failed');
  }
}

async function writeIndexManifest(workspaceRoot: string, log: Logger): Promise<void> {
  try {
    const scan = await scanWorkspace(workspaceRoot, { maxFiles: configuredMaxFiles() });
    await writeIndexManifestFromScan(workspaceRoot, scan, log);
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'autoIndex: scan for manifest failed');
  }
}

/** 已有索引在 24h 后重开时与工作区对账：补新增/修改、删已不存在文件 */
export async function reconcileExistingIndex(
  index: CodebaseIndexLike,
  workspaceRoot: string,
  log: Logger,
): Promise<'unchanged' | 'reconciled' | 'skipped'> {
  try {
    if (
      typeof index.listIndexedFiles !== 'function' ||
      typeof index.updateFile !== 'function' ||
      typeof index.removeFile !== 'function'
    ) {
      return 'skipped';
    }
    const scan = await scanWorkspace(workspaceRoot, { maxFiles: configuredMaxFiles() });
    if (scan.truncated) {
      log.warn(
        { workspaceRoot, scanned: scan.files.length },
        'autoIndex: reconcile scan truncated; index may cover a subset',
      );
      // 截断扫描不能证明文件已删除；跳过本次 reconcile，避免误删索引条目。
      return 'skipped';
    }
    const manifest = await readIndexManifest(workspaceRoot);
    const currentMap = new Map(scan.files.map((f) => [f.relPath, f]));
    const indexed = new Set(index.listIndexedFiles());
    const removed = [...indexed].filter((f) => !currentMap.has(f));
    const added = [...currentMap.keys()].filter((f) => !indexed.has(f));
    const modified: string[] = [];
    if (manifest) {
      for (const [rel, file] of currentMap) {
        if (!indexed.has(rel)) continue;
        const prev = manifest.get(rel);
        if (!prev || prev.mtimeMs !== file.mtimeMs || prev.size !== file.size) {
          modified.push(rel);
        }
      }
    } else {
      // 没有 manifest 时无法判断哪些已索引文件被改过；全部按 modified 处理，
      // 避免“写入新 manifest 后把陈旧内容永久标成最新”。
      for (const rel of indexed) {
        if (currentMap.has(rel)) modified.push(rel);
      }
    }
    const toUpdate = [...new Set([...added, ...modified])];
    if (removed.length === 0 && toUpdate.length === 0) {
      // 文件集/文件指纹都没变：仍刷新 manifest（旧库可能没有 manifest）
      await writeIndexManifestFromScan(workspaceRoot, scan, log);
      return 'unchanged';
    }
    let updated = 0;
    let deleted = 0;
    for (const rel of removed) {
      try {
        await index.removeFile(rel);
        deleted++;
      } catch {
        /* 单文件失败不影响其他文件 */
      }
    }
    for (const rel of toUpdate) {
      try {
        await index.updateFile(rel);
        updated++;
      } catch {
        /* 单文件失败不影响其他文件 */
      }
    }
    log.info(
      {
        workspaceRoot,
        added: added.length,
        modified: modified.length,
        removed: removed.length,
        updated,
        deleted,
      },
      'autoIndex: reconciled existing index with workspace files',
    );
    // 只有全部操作成功才推进 manifest；失败的文件下次启动会重试
    if (updated === toUpdate.length && deleted === removed.length) {
      await writeIndexManifestFromScan(workspaceRoot, scan, log);
    }
    return updated > 0 || deleted > 0 ? 'reconciled' : 'unchanged';
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'autoIndex: reconcile failed; keeping existing index');
    return 'skipped';
  }
}

function scanCountSafely(index: CodebaseIndexLike): number {
  try {
    return index.listIndexedFiles().length;
  } catch {
    return index.size();
  }
}

/** 记录一次成功建索引：时间戳 + 当前配置指纹。 */
async function recordSuccessfulRun(
  context: vscode.ExtensionContext,
  now: () => number,
  signature: string,
): Promise<void> {
  await context.workspaceState.update(AUTO_INDEX_MARKER_KEY, now());
  await context.workspaceState.update(AUTO_INDEX_SIGNATURE_KEY, signature);
}

/**
 * W13.4-C-2 · BM25 路径的 reindex runner。
 *
 * 与 `runAutoReindex` 对称但绕过 embedder：
 *   - 直接创建 `Bm25CodebaseIndex`（通过 `createBm25Index` DI，可注入）
 *   - 落盘到 `<workspaceRoot>/.devseeker/bm25-index.json`（与向量库分家）
 *   - 其它分支（已有数据跳过 / 0 文件诊断 / 失败软降级）逻辑与向量路径一致
 */
async function runBm25AutoReindex(params: {
  context: vscode.ExtensionContext;
  log: Logger;
  workspaceRoot: string;
  createBm25Index?: (opts: Bm25CodebaseIndexOptions) => Promise<Bm25CodebaseIndex>;
  now: () => number;
  notify: (state: AutoIndexState, info?: AutoIndexStateInfo) => void;
  signature: string;
}): Promise<AutoIndexOutcome> {
  const { context, log, workspaceRoot, now, notify, signature } = params;
  const createBm25Index =
    params.createBm25Index ?? ((opts) => Bm25CodebaseIndex.create(opts));

  let idx: CodebaseIndexLike | undefined;
  let indexedScan: ScanResult | undefined;
  try {
    const storePath = defaultBm25IndexStorePath(workspaceRoot);
    idx = await createBm25Index({
      workspaceRoot,
      storePath,
      scanner: { maxFiles: configuredMaxFiles() },
      onScan: (scan) => { indexedScan = scan; },
    });
    const index = idx;

    if (index.size() > 0) {
      const reconcile = await reconcileExistingIndex(index, workspaceRoot, log);
      if (reconcile === 'reconciled') {
        await recordSuccessfulRun(context, now, signature);
        notify('ready', { fileCount: scanCountSafely(index) });
        return 'reconciled';
      }
      await recordSuccessfulRun(context, now, signature);
      log.info(
        { workspaceRoot, size: index.size() },
        'autoIndex(bm25): existing index loaded, skip reindex',
      );
      let fc = 0;
      try {
        fc = index.listIndexedFiles().length;
      } catch {
        fc = index.size();
      }
      notify('ready', { fileCount: fc });
      return 'already-populated';
    }

    log.info({ workspaceRoot }, 'autoIndex(bm25): reindex start');
    notify('indexing', { message: '后台扫描 + BM25 入库中…' });
    const stats = await index.reindex();
    await recordSuccessfulRun(context, now, signature);
    if (indexedScan) await writeIndexManifestFromScan(workspaceRoot, indexedScan, log);
    else await writeIndexManifest(workspaceRoot, log);

    if (stats.filesScanned === 0) {
      log.warn(
        {
          workspaceRoot,
          filesSkippedExt: stats.filesSkippedExt,
          filesSkippedLarge: stats.filesSkippedLarge,
          filterSamples: stats.filterSamples,
        },
        'autoIndex(bm25): scanned 0 files, showing up to 10 filtered samples for diagnosis',
      );
      notify('empty', {
        fileCount: 0,
        message: '未扫到任何源码文件，点击重试或查看诊断日志。',
      });
    } else {
      notify('ready', {
        fileCount: stats.filesScanned,
        ...(stats.filesTruncated
          ? { message: `索引扫描达到 maxFiles 上限（${stats.filesScanned} 个文件）；未索引文件不会出现在检索中，可在设置中调高 codebaseIndex.maxFiles` }
          : {}),
      });
    }

    log.info(
      {
        workspaceRoot,
        filesScanned: stats.filesScanned,
        chunksEmbedded: stats.chunksEmbedded,
        durationMs: stats.durationMs,
      },
      'autoIndex(bm25): reindex done',
    );
    return 'reindexed';
  } catch (e) {
    log.warn(
      { workspaceRoot, err: (e as Error).message },
      'autoIndex(bm25): reindex failed, silently backoff',
    );
    notify('error', { message: (e as Error).message });
    return 'reindex-failed';
  } finally {
    disposeIndexInstance(idx);
  }
}

/** 默认调度器：setTimeout。 */
function defaultSchedule(fn: () => void | Promise<void>, delayMs: number): void {
  setTimeout(() => {
    void fn();
  }, delayMs);
}

/** 默认存在性检查：fs.access。 */
async function defaultExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * M2 · 云端 embedding 优先所需的默认模型与维度（DashScope text-embedding-v3）。
 * 未显式配置 `codebaseIndex.embedModel` / `embedDimension` 时使用。
 */
export const CLOUD_EMBED_MODEL = 'text-embedding-v3';
export const CLOUD_EMBED_DIMENSION = 1024;

/**
 * 读取「用户显式配置」的向量维度。
 *
 * package.json 里 `embedDimension` 有 `default: 1024`，直接 `get()` 永远拿到 1024，
 * 会让「按模型查维度表」的分支永不生效（3-small 被强制成 1024 维 → 服务端返回 1536
 * → 向量库维度校验失败）。这里用 `inspect()` 区分「用户设过」与「吃了默认值」。
 */
export function explicitEmbedDimension(
  config: vscode.WorkspaceConfiguration,
): number | undefined {
  // 单测里的极简 config 桩可能没有 inspect：按「未显式配置」处理（get 的默认值不可信）
  if (typeof config.inspect !== 'function') return undefined;
  const ins = config.inspect<number>('codebaseIndex.embedDimension');
  const v = ins?.globalValue ?? ins?.workspaceValue ?? ins?.workspaceFolderValue;
  return typeof v === 'number' && v > 0 ? v : undefined;
}

export interface EffectiveEmbedProvider {
  /** 实际生效的 provider（local-bert / dashscope / openai-compatible / ollama / bm25） */
  provider: string;
  /**
   * 是否由「用户填了 embedApiKey」而提升为云端。
   *
   * 必须始终是布尔值（不能 undefined）：调用方靠它区分“用户显式选了云端”
   * 与“我们替他改成了云端”，日志/诊断面板需要这个区分。
   */
  promotedByApiKey: boolean;
  /**
   * M5-O2 · 因「本平台缺少 ONNX 原生库」而从 local-bert 自动降级时，
   * 记录被降级的原 provider。下游据此给出一次性说明，而不是静默换引擎。
   */
  fallbackFrom?: 'local-bert';
}

/**
 * 读取「用户显式选择的 embedding provider」。
 *
 * 与 explicitEmbedDimension 同理：`get()` 永远拿到 package.json 的默认值
 * `local-bert`，无法判断用户是不是主动选的。用 `inspect()` 区分「显式写入」
 * 与「吃默认值」，避免用户明确选了 local-bert 却被残留的 API Key 悄悄提升到云端。
 */
export function explicitEmbedProvider(
  config: vscode.WorkspaceConfiguration,
): string | undefined {
  if (typeof config.inspect !== 'function') return undefined;
  const ins = config.inspect<string>('codebaseIndex.embedProvider');
  const v = ins?.globalValue ?? ins?.workspaceValue ?? ins?.workspaceFolderValue;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * M2 · 解析「实际生效的 embedding provider」，实现云端优先。
 *
 * 背景：默认 provider 是 local-bert（e5-small）。实测冷启动 5–10s，
 * `fusion.search` 的 1s 超时因此几乎每次都静默放弃 → 检索提示长期缺失。
 *
 * 判定规则（单一事实源，panel 与 auto-indexer 共用）：
 * - 显式选了非 local-bert 的 provider → 尊重用户选择；
 * - **用户没有显式选 provider**（吃默认 local-bert）且填了 `embedApiKey`
 *   → 提升为 dashscope；显式选了 local-bert 则不再被 Key 劫持；
 * - provider 是 local-bert 但本平台**没有 ONNX 原生库**（如 darwin-x64）
 *   → 自动降级 bm25（零原生依赖），否则 local-bert 必然启动失败、检索全废；
 * - 否则保持 local-bert（**不改变参数时的离线/零网络行为**）。
 *
 * @param localOnnx 本地 ONNX 能力探测结果；不传则不做平台降级
 *   （保持纯函数语义，便于单测直接验证云端优先逻辑）。
 */
export function resolveEffectiveEmbedProvider(
  config: vscode.WorkspaceConfiguration,
  opts: { localOnnx?: LocalOnnxProbe } = {},
): EffectiveEmbedProvider {
  const explicit = explicitEmbedProvider(config);
  const configured = (
    explicit ?? config.get<string>('codebaseIndex.embedProvider', 'local-bert') ?? 'local-bert'
  ).trim();
  if (configured !== 'local-bert') {
    return { provider: configured, promotedByApiKey: false };
  }
  const apiKey = (config.get<string>('codebaseIndex.embedApiKey', '') || '').trim();
  if (!explicit && apiKey) {
    return { provider: 'dashscope', promotedByApiKey: true };
  }
  // M5-O2 · 平台能力降级：没有原生绑定就别硬走 local-bert（见 embed-capability.ts）
  if (opts.localOnnx && !opts.localOnnx.available) {
    return { provider: 'bm25', promotedByApiKey: false, fallbackFrom: 'local-bert' };
  }
  return { provider: 'local-bert', promotedByApiKey: false };
}

/**
 * 默认 embedder 构造：根据 `codebaseIndex.embedProvider` 分派。
 * v1.2.0：
 *   - local-bert（默认）：加载打进 VSIX 的 multilingual-e5-small 离线模型
 *   - dashscope：复用原有 DashScope 路径，API Key 缺失软跳过
 *   - ollama：本地 Ollama 服务（nomic-embed-text，768 维），未配置参数时使用引擎默认值
 * 任何异常都返回 undefined（静默跳过），**不抛错**。
 * 导出供单测直接验证分派逻辑。
 *
 * M2：实际 provider 经 `resolveEffectiveEmbedProvider` 解析（云端优先）。
 */
export async function defaultBuildEmbedder(
  config: vscode.WorkspaceConfiguration,
  extensionPath: string,
): Promise<Embedder | undefined> {
  const provider = resolveEffectiveEmbedProvider(config, {
    localOnnx: probeLocalOnnx(extensionPath),
  }).provider;

  if (provider === 'local-bert') {
    try {
      // modelDir 传的是「父目录」，hfId 由档位表解析后传入（M7-6：单一事实源）。
      // 真实模型路径：<ext>/models/<spec.subdir>/
      const modelDir = join(extensionPath, 'models');
      const params = localModelEmbedderParams(config.get<string>('codebaseIndex.localEmbeddingModel'));
      return await WorkerEmbedder.create({ modelDir, extensionPath, ...params });
    } catch {
      return undefined;
    }
  }

  if (provider === 'ollama') {
    try {
      // 各参数显式配置才生效；未配置时传 undefined 由 OllamaEmbedder 使用引擎默认
      // （nomic-embed-text / 768 维 / batch 4 / 30s），避免与 dashscope 默认值互污染。
      const baseUrl = config.get<string>('codebaseIndex.embedBaseUrl', '').trim();
      const model = config.get<string>('codebaseIndex.embedModel')?.trim() || undefined;
      const dimension = explicitEmbedDimension(config);
      const batchSize = config.get<number>('codebaseIndex.embedBatchSize');
      const timeoutMs = config.get<number>('codebaseIndex.embedTimeoutMs');
      const maxInputChars = config.get<number>('codebaseIndex.embedMaxInputChars');
      return new OllamaEmbedder({
        baseUrl: baseUrl || undefined,
        model,
        dimension: dimension ?? undefined,
        batchSize: batchSize ?? undefined,
        timeoutMs: timeoutMs ?? undefined,
        maxInputChars: maxInputChars ?? undefined,
      });
    } catch {
      return undefined;
    }
  }

  // v2.7 · Qwen MaaS（DashScope 原生 embedding 协议，端点形如 https://…/api/v1）
  if (provider === 'qwen') {
    const apiKey =
      config.get<string>('codebaseIndex.embedApiKey', '').trim() ||
      config.get<string>('qwenVl.apiKey', '').trim();
    if (!apiKey) return undefined;
    const embedBaseUrl = config.get<string>('codebaseIndex.embedBaseUrl', '').trim();
    const model = config.get<string>('codebaseIndex.embedModel')?.trim() || undefined;
    const explicitDim = explicitEmbedDimension(config);
    const batchSize = config.get<number>('codebaseIndex.embedBatchSize', 10);
    const timeoutMs = config.get<number>('codebaseIndex.embedTimeoutMs', 60_000);
    try {
      return new QwenEmbedder({
        apiKey,
        baseUrl: embedBaseUrl || QWEN_DEFAULT_BASE,
        model,
        dimension: explicitDim,
        explicitDimension: explicitDim !== undefined,
        batchSize,
        timeoutMs,
      });
    } catch {
      return undefined;
    }
  }

  // dashscope / openai-compatible（OpenAI 兼容协议，T1 泛化）
  const provider2 = provider === 'dashscope' ? 'dashscope' : 'openai-compatible';
  const apiKey =
    config.get<string>('codebaseIndex.embedApiKey', '').trim() ||
    config.get<string>('qwenVl.apiKey', '').trim();
  if (!apiKey) return undefined;

  const embedBaseUrl = config.get<string>('codebaseIndex.embedBaseUrl', '').trim();
  // dashscope 保留 qwenVl.baseUrl 回退（存量行为）；openai-compatible 默认 OpenAI 官方端点
  const baseUrl =
    embedBaseUrl ||
    (provider2 === 'dashscope' ? config.get<string>('qwenVl.baseUrl', '').trim() : OPENAI_DEFAULT_BASE);
  // T1/A · 维度自适应接线（与 panel.buildOpenAICompatibleEmbedder 保持一致）：未配置时传 undefined，
  // 由 OpenAICompatibleEmbedder 内部按模型查 OPENAI_DIM_BY_MODEL，避免写死 1024 导致 3-small 建索引失败
  const dimension = explicitEmbedDimension(config);
  // T1/A · openai-compatible 分支默认 OpenAI 官方 3-small（dashscope 保留 text-embedding-v3）
  const model =
    config.get<string>('codebaseIndex.embedModel')?.trim() ||
    (provider2 === 'openai-compatible' ? 'text-embedding-3-small' : CLOUD_EMBED_MODEL);
  const batchSize = config.get<number>('codebaseIndex.embedBatchSize', 10);

  try {
    return new OpenAICompatibleEmbedder({
      apiKey,
      baseUrl: baseUrl || undefined,
      model,
      // dashscope 的 text-embedding-v3 固定 1024 维：未显式配置时用它（否则 3-small 的查表逻辑会误命中）
      dimension: dimension ?? (provider2 === 'dashscope' ? CLOUD_EMBED_DIMENSION : undefined),
      batchSize,
    });
  } catch {
    return undefined;
  }
}
