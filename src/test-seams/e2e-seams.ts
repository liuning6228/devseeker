/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * E2E test seams —— 只存在于 `ExtensionMode.Test` 宿主内的可编程入口。
 *
 * 为什么要有这个文件：`activate()` 返回 void，面板与任务循环都不接受外部驱动，
 * 于是 `test/e2e/provider-round.test.js` 里的两条 smoke 只能 `this.skip()`，
 * 而"永远跳过"等于没测。这里给 e2e 一组命令，让真机用例能走**生产同一套代码路径**
 * （真 TaskLoop / 真 SqliteCheckpointStore / 真 BrowserController）。
 *
 * 暴露纪律（写死，不要放宽）：
 * - 唯一挂载点是 `extension.ts` 的 `activate()`，且门控是 `ExtensionMode.Test`；
 *   不用配置开关——配置开关用户可随手打开，等于把可编程入口带进生产。
 * - 本文件只做编排，不复制生产逻辑。任何"为了方便测试而分叉"的实现都不许出现，
 *   否则 e2e 通过也不证明真实路径可用。
 */

import * as vscode from 'vscode';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TaskLoop } from '../core/task/loop.js';
import { ToolRegistry } from '../core/tools/registry.js';
import type { ITool, ToolContext, ToolResult } from '../core/tools/types.js';
import { SqliteCheckpointStore } from '../core/storage/sqlite-checkpoint-store.js';
import { BrowserController } from '../core/tools/browser.js';
import { clickRef, snapshotPage } from '../core/browser/page-ops.js';
import type { IProvider } from '../providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../providers/types.js';
import type { TaskEvent } from '../shared/protocol.js';
import { CompletionEngine, COMPLETION_DEFAULTS } from '../ui/inline-completion.js';
import { GraphIndex } from '../core/index/graph-index.js';
import { buildGraphIndex } from '../core/index/graph-sync.js';
import { openSqliteDatabase, type SqliteDatabaseLike } from '../core/storage/sqlite-db.js';
import { WIKI_DIR_REL, generateWiki } from '../core/wiki/index.js';
import { getLogger } from '../infra/logger.js';

const log = getLogger('e2e-seams');

export const E2E_COMMAND = {
  echoRound: 'devSeeker.__e2e.echoRound',
  checkpointRound: 'devSeeker.__e2e.checkpointRound',
  browserRound: 'devSeeker.__e2e.browserRound',
  completionProbe: 'devSeeker.__e2e.completionProbe',
  wikiGenerate: 'devSeeker.__e2e.wikiGenerate',
} as const;

/**
 * seam 是否应挂载。
 *
 * 抽成纯函数是为了能被单测断言"非 Test 模式不注册"（`tests/test-seams/register.test.ts`）：
 * 挂载判断若只写死在 `activate()` 里，就只能靠人眼保证它没被放宽。
 */
export function shouldRegisterE2eSeams(mode: vscode.ExtensionMode): boolean {
  return mode === vscode.ExtensionMode.Test;
}

// ─────────────────────────── echoRound ───────────────────────────

export interface EchoRoundResult {
  /** `task_end` 是否以 `completed` 结束（不是 aborted / error / max_turns） */
  taskEnded: boolean;
  /** 真正执行过几次 `e2e_echo` 工具 */
  toolCalls: number;
  /** 工具回显内容——证明 ToolRunner → execute 这一段真的跑了 */
  echo: string;
  turnEndReason?: string;
}

/**
 * 脚本化 provider：每轮返回固定的 StreamEvent 序列。
 *
 * 与单测里的 `ScriptedProvider` 同形；`scripts` 取空后固定返回 `done:stop`，
 * 避免 loop 在脚本用尽后继续请求而被 maxTurns 截断（那会把断言变成"轮次用完了"）。
 */
class SeamScriptedProvider implements IProvider {
  readonly id = 'e2e-scripted';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = {
    inputPerMillion: 0,
    outputPerMillion: 0,
    currency: 'CNY',
  };
  private readonly scripts: StreamEvent[][];

  constructor(scripts: StreamEvent[][]) {
    this.scripts = scripts;
  }

  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const events = this.scripts.shift() ?? [{ type: 'done', reason: 'stop' } as StreamEvent];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }

  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }

  async countTokens(): Promise<number> {
    return 0;
  }

  updateApiKey(): void {
    /* seam provider 无凭证 */
  }
}

/** 只读回声工具：确定性、无副作用，用来证明"工具轮"确实执行了 */
class EchoProbeTool implements ITool<{ text?: string }, ToolResult> {
  readonly name = 'e2e_echo';
  readonly description = 'e2e probe tool that echoes its input';
  readonly parameters = {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  };
  readonly safetyLevel = 'read_only' as const;

  async execute(args: { text?: string }, _ctx: ToolContext): Promise<ToolResult> {
    return { ok: true, content: String(args.text ?? '') };
  }
}

export async function runEchoRound(): Promise<EchoRoundResult> {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'devseeker-e2e-echo-'));
  const registry = new ToolRegistry();
  registry.register(new EchoProbeTool());

  const provider = new SeamScriptedProvider([
    [
      { type: 'text_delta', text: 'calling probe tool' },
      { type: 'tool_start', id: 'e2e-call-1', name: 'e2e_echo' },
      { type: 'tool_args_delta', id: 'e2e-call-1', partial: '{"text":"pong"}' },
      { type: 'tool_end', id: 'e2e-call-1' },
      { type: 'usage', promptTokens: 12, completionTokens: 8 },
      { type: 'done', reason: 'tool_use' },
    ],
    [
      { type: 'text_delta', text: 'probe tool finished' },
      { type: 'done', reason: 'stop' },
    ],
  ]);

  let turnEndReason: string | undefined;
  let toolCalls = 0;
  const loop = new TaskLoop({
    provider,
    toolRegistry: registry,
    systemPrompt: 'You are an e2e probe. Call e2e_echo once, then stop.',
    workspaceRoot,
    maxTurns: 4,
    onEvent: (event: TaskEvent) => {
      if (event.type === 'tool_start' && event.name === 'e2e_echo') toolCalls += 1;
      if (event.type === 'task_end') turnEndReason = event.reason;
    },
  });

  try {
    const res = await loop.send('ping');
    if (!res.ok) {
      throw new Error(`echoRound failed: ${res.errorCode ?? 'unknown'} ${res.errorMessage ?? ''}`);
    }
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  // 工具回显内容不变量：e2e_echo 返回 args.text，历史里应能找到它
  const history = loop.getHistorySnapshot();
  const echo = JSON.stringify(history).includes('pong') ? 'pong' : '';

  return {
    taskEnded: turnEndReason === 'completed',
    toolCalls,
    echo,
    ...(turnEndReason ? { turnEndReason } : {}),
  };
}

// ──────────────────────── checkpointRound ────────────────────────

export interface CheckpointRoundResult {
  restored: boolean;
  before: string;
  after: string;
  filesApplied: number;
}

/**
 * 写文件 → 落盘 checkpoint → 改文件 → revert → 读回。
 *
 * 用 `SqliteCheckpointStore`（生产实现）而不是 JSON 版：JSON 版已在 v1.9.0 之后
 * 只作为迁移来源，用它跑绿了不代表用户路径可用。
 */
export async function runCheckpointRound(content = 'e2e-before'): Promise<CheckpointRoundResult> {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'devseeker-e2e-cp-'));
  const relPath = 'probe.txt';
  const absPath = join(workspaceRoot, relPath);
  const store = new SqliteCheckpointStore({ workspaceRoot, migrateFromJson: false });
  const sessionId = `e2e-${Date.now()}`;

  try {
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(absPath, content, 'utf-8');

    const cp = await store.create({
      sessionId,
      messages: [],
      files: [{ relPath, content }],
      label: 'e2e',
    });

    await writeFile(absPath, 'e2e-after', 'utf-8');
    const reverted = await store.revert({
      id: cp.id,
      sessionId,
      currentMessages: [],
      onConflict: 'overwrite',
    });
    const after = await readFile(absPath, 'utf-8');

    return {
      restored: after === content && reverted.filesApplied >= 1,
      before: content,
      after,
      filesApplied: reverted.filesApplied,
    };
  } finally {
    // 先关 SQLite 再删目录：Windows 上目录内还有打开的句柄时 rm 会失败（被 catch 吞掉 →
    // 每次 CI 都在 %TEMP% 留一个带 db/wal 的脏目录，而 Linux 因 unlink 语义看不出来）。
    try {
      await store.close();
    } catch {
      /* 已关闭 */
    }
    await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ───────────────────────── browserRound ─────────────────────────

export interface BrowserRoundArgs {
  /** 目标页面；缺省用内置 data: 页面（含一个按钮，用于 ref 映射断言） */
  url?: string;
  /** 显式指定 Chrome/Edge 可执行文件（优先级高于配置与自动探测） */
  executable?: string;
  /** 是否点一次快照里的首个 ref（验证 ref → 坐标 → 事件 这条链） */
  clickFirstRef?: boolean;
}

export interface BrowserRoundResult {
  navigated: boolean;
  frameId?: string;
  snapshotRefs: number;
  consoleErrors: number;
  screenshotBytes: number;
  /** 点击后 URL（未点击时为页面初始 URL） */
  urlAfterClick?: string;
  clickedRef?: string;
  /** 点击后页面 DOM 是否真的发生变化（探针页置了 data-clicked） */
  domChanged: boolean;
  /** browser 级会话 `Target.getTargets` 是否返回了 target（收尾评审 P1-1 回归点） */
  targetsOk: boolean;
  targetCount: number;
  capabilityNotes: string[];
}

/** 内置探针页：一个可点按钮 + 点击后改 body 属性，便于断言"点到了" */
export const E2E_PROBE_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><title>devseeker-e2e</title></head>',
  '<body><h1>devseeker e2e probe</h1>',
  // 用 DOM 属性而不是 location.hash：data: URL 是 opaque origin，
  // 改 hash 在部分 Chrome 版本上会被拒，导致断言变成"环境问题"而非"点击失败"。
  '<button id="probe" onclick="document.body.setAttribute(\'data-clicked\',\'1\')">probe-button</button>',
  '</body></html>',
].join('');

function probeDataUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(E2E_PROBE_HTML)}`;
}

async function delay(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** 轮询 document.readyState，最多 timeoutMs（navigate 返回不代表 DOM 已就绪） */
async function waitForReady(
  page: ReturnType<BrowserController['pageClient']>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = (await page.send('Runtime.evaluate', {
      expression: 'document.readyState',
      returnByValue: true,
    })) as { result?: { value?: string } };
    if (res?.result?.value === 'complete') return;
    await delay(100);
  }
}

export async function runBrowserRound(args: BrowserRoundArgs = {}): Promise<BrowserRoundResult> {
  const target = args.url ?? probeDataUrl();
  // 仅 seam 追加 --no-sandbox：容器/CI 里以 root 跑 Chrome 不加会直接退出。
  // 生产路径不注入（`BrowserSessionDeps.extraArgs` 默认 undefined）。
  const extraArgs = process.platform === 'linux' ? () => ['--no-sandbox'] : undefined;
  const controller = new BrowserController({
    ...(args.executable ? { executableOverride: () => args.executable } : {}),
    ...(extraArgs ? { extraArgs } : {}),
  });

  try {
    await controller.prepare();
    const page = controller.pageClient();

    // 阻断 1 的复现点：Page.navigate 必须发到 page 会话；
    // 发到 browser 级会话会得到 -32601 'Page.navigate' wasn't found。
    const nav = (await page.send('Page.navigate', { url: target })) as
      | { frameId?: string; errorText?: string }
      | undefined;
    if (nav?.errorText) {
      throw new Error(`Page.navigate failed: ${nav.errorText}`);
    }
    await waitForReady(page, 10_000);

    const snapshot = await snapshotPage(page);

    // 阻断 2 的复现点：Log/Runtime 未在 page 会话上 enable 时这里恒为 0
    await page.send('Runtime.evaluate', { expression: "console.error('devseeker-e2e-probe')" });
    await delay(300);

    let clickedRef: string | undefined;
    let urlAfterClick: string | undefined;
    let domChanged = false;
    if (args.clickFirstRef !== false && snapshot.refs.length > 0) {
      const first = snapshot.refs[0]!;
      await clickRef(page, first.ref);
      clickedRef = first.ref;
      await delay(200);
      const probe = (await page.send('Runtime.evaluate', {
        expression:
          "JSON.stringify({ href: location.href, clicked: document.body.getAttribute('data-clicked') })",
        returnByValue: true,
      })) as { result?: { value?: string } };
      try {
        const parsed = JSON.parse(probe?.result?.value ?? '{}') as {
          href?: string;
          clicked?: string | null;
        };
        urlAfterClick = parsed.href;
        domChanged = parsed.clicked === '1';
      } catch {
        /* 探针页被替换时不视为失败，交给断言报 */
      }
    }

    const shot = (await page.send('Page.captureScreenshot', { format: 'png' })) as
      | { data?: string }
      | undefined;
    const screenshotBytes = shot?.data ? Buffer.from(shot.data, 'base64').length : 0;
    const consoleErrors = controller.drainConsoleErrors().length;

    // 收尾评审 P1-1：`Target.*` 必须走 **browser 级**会话。
    // `pageClient().send` 已被改写成 page 级发送，误用它查 target 会得到
    // "'Target.getTargets' wasn't found"（这正是 P1-1 当时的症状）。
    const browserClient = controller.session.requireClient();
    const targets = (await browserClient.send('Target.getTargets')) as
      | { targetInfos?: unknown[] }
      | undefined;
    const targetCount = Array.isArray(targets?.targetInfos) ? targets.targetInfos.length : 0;

    return {
      navigated: Boolean(nav?.frameId),
      ...(nav?.frameId ? { frameId: nav.frameId } : {}),
      snapshotRefs: snapshot.refs.length,
      consoleErrors,
      screenshotBytes,
      ...(urlAfterClick ? { urlAfterClick } : {}),
      ...(clickedRef ? { clickedRef } : {}),
      domChanged,
      targetsOk: targetCount > 0,
      targetCount,
      capabilityNotes: controller.getCapabilityNotes(),
    };
  } finally {
    await controller.close().catch((e) => {
      log.warn({ err: String(e) }, 'browserRound close failed');
    });
  }
}

// ─────────────────────────── 行内补全（方案 A） ───────────────────────────

export interface CompletionProbeResult {
  /** 引擎返回的补全文本（空串 = 引擎判定不该补） */
  text: string;
  /** `createMessage` 实际调用次数 */
  requests: number;
  /** 记账次数 */
  recorded: number;
  /** 第二次同前缀调用是否命中缓存（0 次新请求 + 文本一致） */
  cacheHit: boolean;
  /** 预先取消的 token 是否做到「零请求 + 零计费」 */
  cancelSilent: boolean;
}

/**
 * 用**固定脚本 provider** 驱动一次补全引擎链路（不联网、不读用户配置）。
 *
 * 只验引擎契约（文本 / 缓存 / 取消不计费），不验 VS Code 的灰影渲染——
 * 那个没有公开 API 可断言。
 */
export async function runCompletionProbe(expected = 'console.log(42)'): Promise<CompletionProbeResult> {
  let requests = 0;
  let recorded = 0;
  const provider: IProvider = {
    id: 'e2e-completion:llm:L2',
    capabilities: ['text'] as readonly Capability[],
    contextWindow: 32_000,
    pricing: { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' } as Pricing,
    createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
      requests += 1;
      return (async function* () {
        yield { type: 'text_delta', text: expected } as StreamEvent;
        yield { type: 'usage', promptTokens: 7, completionTokens: 3 } as StreamEvent;
        yield { type: 'done', reason: 'stop' } as StreamEvent;
      })();
    },
    async probe(): Promise<ProbeResult> {
      return { ok: true, latencyMs: 1 };
    },
    async countTokens(): Promise<number> {
      return 0;
    },
    updateApiKey(_key: string): void {
      /* noop */
    },
  };

  const token = {
    isCancellationRequested: false,
    onCancellationRequested: (_fn: () => void) => ({ dispose: () => undefined }),
  };

  const engine = new CompletionEngine({
    getConfig: () => ({ ...COMPLETION_DEFAULTS, enabled: true, debounceMs: 0 }),
    resolveProvider: () => ({ provider, usable: true, model: 'e2e-completion' }),
    record: () => {
      recorded += 1;
    },
  });

  const doc = {
    uri: { fsPath: '/e2e/probe.ts' },
    languageId: 'typescript',
    version: 1,
    lineCount: 1,
    lineAt: (_i: number) => ({ text: 'const value = ' }),
  };
  const pos = { line: 0, character: 14 };

  const first = await engine.provide(doc, pos, token);
  const requestsAfterFirst = requests;
  const second = await engine.provide(doc, pos, token);

  const cancelledToken = {
    isCancellationRequested: true,
    onCancellationRequested: (_fn: () => void) => ({ dispose: () => undefined }),
  };
  const beforeCancelRequests = requests;
  const beforeCancelRecorded = recorded;
  await engine.provide(doc, pos, cancelledToken);

  return {
    text: first?.text ?? '',
    requests,
    recorded,
    cacheHit: requests === requestsAfterFirst && second?.text === first?.text && second !== undefined,
    cancelSilent: requests === beforeCancelRequests && recorded === beforeCancelRecorded,
  };
}

// ─────────────────────────── Repo Wiki（方案 C） ───────────────────────────

export interface WikiGenerateProbeResult {
  /** 收录文件数 */
  files: number;
  /** 模块页数 */
  modules: number;
  /** 全局热点符号数 */
  symbols: number;
  /** 首次写入的模块页数 */
  written: number;
  /** 第二次（同输入）是否正确地一个模块页都没写 */
  secondWritten: number;
  /** 两次生成耗时 */
  elapsedMs: number;
}

/**
 * 用**临时工作区 + 真 SQLite 图索引**跑一次完整的 Wiki 生成链路。
 *
 * 为什么不在真仓库上生成：e2e 不该污染用户的 `.devseeker/`；而临时工作区能让
 * "图→模型→渲染→落盘→增量"每一环都走生产代码（`buildGraphIndex` / `generateWiki`）。
 */
export async function runWikiGenerate(): Promise<WikiGenerateProbeResult> {
  const root = await mkdtemp(join(tmpdir(), 'devseeker-wiki-e2e-'));
  let db: SqliteDatabaseLike | undefined;
  try {
    // 三个模块 + 一条跨模块 import（让上下游与热点符号都有真数据）
    const sources: Array<[string, string]> = [
      [
        'src/alpha/a.ts',
        "import { betaMain } from '../beta/b';\nexport function alphaMain(): number { return betaMain(); }\n",
      ],
      [
        'src/beta/b.ts',
        "import { gammaMain } from '../gamma/c';\nexport function betaMain(): number { return gammaMain(); }\n",
      ],
      ['src/gamma/c.ts', 'export function gammaMain(): number { return 42; }\n'],
    ];
    const files: string[] = [];
    for (const [rel, content] of sources) {
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, 'utf8');
      files.push(rel);
    }

    db = await openSqliteDatabase({ dbPath: join(root, 'graph.sqlite') });
    const graph = GraphIndex.create(db);
    await buildGraphIndex(graph, root, files);

    const dir = join(root, WIKI_DIR_REL);
    const startedAt = Date.now();
    const first = await generateWiki({ workspaceRoot: root, graph, dir });
    // 同一输入再生成一次：增量必须全部跳过（这也是生产里“重复点生成”的真实行为）
    const second = await generateWiki({ workspaceRoot: root, graph, dir });
    const elapsedMs = Date.now() - startedAt;

    return {
      files: first.summary.files,
      modules: first.summary.modules,
      symbols: first.summary.symbols,
      written: first.summary.written,
      secondWritten: second.summary.written,
      elapsedMs,
    };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ─────────────────────────── 注册 ───────────────────────────

/**
 * 注册全部 seam 命令。返回 Disposable 供 `context.subscriptions` 回收；
 * 额外在 dispose 时显式注销命令——扩展重载时命令表不会残留旧 handler。
 */
export function registerE2eSeams(_context: vscode.ExtensionContext): vscode.Disposable {
  const disposables: vscode.Disposable[] = [];

  disposables.push(
    vscode.commands.registerCommand(E2E_COMMAND.echoRound, async () => {
      log.info('seam: echoRound');
      return runEchoRound();
    }),
  );

  disposables.push(
    vscode.commands.registerCommand(E2E_COMMAND.checkpointRound, async () => {
      log.info('seam: checkpointRound');
      return runCheckpointRound();
    }),
  );

  disposables.push(
    vscode.commands.registerCommand(
      E2E_COMMAND.browserRound,
      async (args?: BrowserRoundArgs) => {
        log.info({ url: args?.url }, 'seam: browserRound');
        return runBrowserRound(args ?? {});
      },
    ),
  );

  disposables.push(
    vscode.commands.registerCommand(
      E2E_COMMAND.completionProbe,
      async (expected?: string) => {
        log.info('seam: completionProbe');
        return runCompletionProbe(expected);
      },
    ),
  );

  disposables.push(
    vscode.commands.registerCommand(E2E_COMMAND.wikiGenerate, async () => {
      log.info('seam: wikiGenerate');
      return runWikiGenerate();
    }),
  );

  return {
    dispose: () => {
      for (const d of disposables) {
        try {
          d.dispose();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
