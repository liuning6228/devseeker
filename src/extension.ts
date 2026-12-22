/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * DevSeeker VSCode 扩展入口
 *
 * W1 最小激活路径：
 * - activate() 时初始化 logger
 * - 注册命令：devSeeker.openPanel / devSeeker.showLogs
 * - 创建 StatusBar 指示器
 * - deactivate() 时 flush 日志
 *
 * W2+ 会在此文件注入：Provider Registry、TaskLoop、Webview 面板、路由器等。
 */

import * as vscode from 'vscode';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { initLogger, getLogger, closeLogger, type LogLevel } from './infra/logger.js';
import { setLocale } from './infra/i18n.js';
import { migrateDeepSeekModelNames } from './providers/model-config.js';
import {
  initNickname,
  updateNickname,
  getNickname,
  DEFAULT_NICKNAME,
  MAX_NICKNAME_LENGTH,
} from './infra/nickname.js';
import { perfProbe } from './infra/perf-probe.js';
import { AgentError, toAgentError } from './core/errors/index.js';
import { DualMindChatPanel } from './webview/panel.js';
import { openContextPanel } from './webview/panels/context-panel.js';
import { openCostPanel } from './webview/panels/cost-panel.js';
import { openRulesPanel } from './webview/panels/rules-panel.js';
import { openLogsPanel } from './webview/panels/logs-panel.js';
import {
  METRICS_RELATIVE_PATH,
  summarizeRunMetrics,
  type AgentRunMetrics,
} from './core/metrics/agent-run-metrics.js';
import { openCheckpointsPanel, refreshCheckpointsPanel } from './webview/panels/checkpoints-panel.js';
import { openHooksPanel } from './webview/panels/hooks-panel.js';
import { openGitPanel } from './webview/panels/git-panel.js';
import { openPreviewPanelInteractive } from './webview/panels/preview-panel.js';
import { formatDomPickedForChat } from './webview/panels/preview-bridge-protocol.js';
import { maybeAutoReindex } from './core/index/auto-indexer.js';
import { initIndexStatusBar, setIndexStatusBar } from './ui/index-status-bar.js';
import { InlineDiffController } from './ui/inline-diff-decorator.js';
import { DIFF_VIEW_URI_SCHEME } from './ui/streaming-diff-view.js';
import { closeAllSharedSqliteDatabases } from './core/storage/sqlite-db.js';
import { SqliteCheckpointStore } from './core/storage/sqlite-checkpoint-store.js';
import { getPrimaryRootPath } from './core/workspace/roots.js';
import { registerE2eSeams, shouldRegisterE2eSeams } from './test-seams/e2e-seams.js';
import { registerInlineCompletion } from './ui/inline-completion.js';
import { registerWikiCommands } from './ui/wiki-commands.js';
import { initTelemetry, disposeTelemetry, TELEMETRY_CONFIG_KEY } from './infra/telemetry.js';

let statusBarItem: vscode.StatusBarItem | undefined;

/** 启动期 checkpoint GC：24h 内最多一次，且延迟到首屏完成后执行 */
const CHECKPOINT_GC_LAST_AT_KEY = 'devseeker.checkpoints.gcLastAt';
const CHECKPOINT_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CHECKPOINT_GC_DELAY_MS = 30_000;
/** 自动索引检查延迟：让首屏/面板先就绪，再加载模型或扫描索引库 */
const AUTO_INDEX_START_DELAY_MS = 5_000;

/** 延迟启动任务句柄：deactivate 时必须取消，避免关库后又打开新连接 */
const deferredStartupTimers = new Set<ReturnType<typeof setTimeout>>();
/** deactivate 已开始：定时器即使已触发到微任务，也不允许再打开数据库 */
let isDeactivating = false;

function scheduleStartupTask(name: string, fn: () => void | Promise<void>, delayMs: number): void {
  if (isDeactivating) return;
  const timer = setTimeout(() => {
    deferredStartupTimers.delete(timer);
    if (isDeactivating) return;
    void Promise.resolve()
      .then(fn)
      .catch((e) => {
        try {
          getLogger('extension').warn({ err: String(e), task: name }, 'deferred startup task failed');
        } catch {
          /* logger 可能已关闭 */
        }
      });
  }, delayMs);
  timer.unref?.();
  deferredStartupTimers.add(timer);
}
/** 存储 process 全局监听器引用，deactivate 时移除防止泄漏 */
let unhandledRejectionHandler: ((reason: unknown) => void) | undefined;
let uncaughtExceptionHandler: ((error: Error) => void) | undefined;

// 注册虚拟 URI scheme：Diff 编辑器左侧的"原始内容"文档
// 参考 Cline/Roo Code 的 TextDocumentContentProvider 方案：
// 左侧用 devseeker-diff:file?base64(originalContent)，右侧用 file://path
// 流式更新用 WorkspaceEdit.replace() 修改右侧文档，不触发文件系统事件
const diffContentProvider = new (class implements vscode.TextDocumentContentProvider {
  provideTextDocumentContent(uri: vscode.Uri): string {
    return Buffer.from(uri.query, 'base64').toString('utf-8');
  }
})();

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // 同一 extension host 可能经历 deactivate → activate（重载/重装），复位延迟任务闸门
  isDeactivating = false;
  // W12.3 · 冷启动探针起点（越早越好，捕获 logger init 之前的开销）
  perfProbe.markActivateStart();

  const workspaceRoot = getWorkspaceRoot();
  const logDir = workspaceRoot
    ? join(workspaceRoot, '.devseeker', 'logs')
    : join(context.globalStorageUri.fsPath, 'logs');

  const config = vscode.workspace.getConfiguration('devSeeker');
  const level = (config.get<string>('logLevel') ?? 'info') as LogLevel;

  // M7-7 · 用户可见文案语言：优先取 devSeeker.locale 覆盖，'auto'/空则跟随 IDE 语言。
  // 引擎无 vscode 依赖，故此处是唯一注入点；错误卡片等深层模块经 t()/userMessageForCode 读取。
  const localeSetting = config.get<string>('locale');
  setLocale(localeSetting && localeSetting !== 'auto' ? localeSetting : vscode.env.language);

  try {
    initLogger({
      logDir,
      level,
      dev: context.extensionMode === vscode.ExtensionMode.Development,
    });
  } catch (e) {
    // logger 初始化失败不阻塞扩展激活
    console.error('[DevSeeker] logger init failed:', e);
  }

  const log = getLogger('extension');
  log.info(
    {
      version: context.extension.packageJSON.version,
      mode: vscode.ExtensionMode[context.extensionMode],
      workspaceRoot,
      logDir,
    },
    'DevSeeker activating',
  );

  // v0.2.2 · 启动时迁移 settings.json 中的旧版 DeepSeek 模型名（deepseek-chat → deepseek-v4-flash 等）
  // 保证 VS Code Settings 页显示与实际运行的模型名一致
  try {
    const didMigrate = await migrateDeepSeekModelNames(
      vscode.workspace.getConfiguration('devSeeker'),
      vscode.ConfigurationTarget.Global,
    );
    if (didMigrate) {
      log.info('Migrated legacy DeepSeek model names in settings.json');
    }
  } catch (e) {
    log.warn({ err: String(e) }, 'DeepSeek model name migration failed (non-fatal)');
  }

  // 昵称功能：载入 globalState 中的昵称快照（跨 workspace 共享）。
  // 首次使用不再弹原生输入框——昵称收集已并入 Webview 首启向导（OnboardingView），
  // 由 panel 侧的 get_first_run_status / complete_onboarding 协议统一处理
  // （判定与持久化均走 globalState，见 DualMindChatPanel#isFirstRun）。
  initNickname(context.globalState);

  // W10.4 · 激活期后台 GC：清理老 checkpoint，防止 .devseeker/checkpoints 无限膨胀
  // v1.9.0: 使用 SQLite 存储（自动从 JSON 迁移后 GC 直接 SQL 完成）
  // v3.8.4 启动优化：80MB+ 的 checkpoint 库不再在激活路径上打开。
  //   - 24h 内已跑过 → 直接跳过；
  //   - 首次/到期 → 延迟 10s 到空闲期，避开面板打开与首屏渲染；
  //   - 无库文件 → 不创建（首次保存时再建）。
  if (workspaceRoot) {
    const gcDays = vscode.workspace.getConfiguration('devSeeker')
      .get<number>('checkpoints.gcDays') ?? 7;
    const gcDbPath = join(workspaceRoot, '.devseeker', 'data', 'devseeker-checkpoints.sqlite');
    const lastGcAt = context.workspaceState.get<number>(CHECKPOINT_GC_LAST_AT_KEY);
    const due = typeof lastGcAt !== 'number' || Date.now() - lastGcAt >= CHECKPOINT_GC_INTERVAL_MS;
    if (gcDays > 0 && due && existsSync(gcDbPath)) {
      scheduleStartupTask('checkpoint-gc', async () => {
        try {
          const store = new SqliteCheckpointStore({ workspaceRoot });
          const { removedCheckpoints, removedPoolEntries } = await store.gcOlderThan(gcDays);
          if (removedCheckpoints > 0 || removedPoolEntries > 0) {
            log.info(
              { removedCheckpoints, removedPoolEntries, gcDays },
              'checkpoint GC completed (deferred)',
            );
          }
          await store.close();
        } catch (e) {
          log.warn({ err: String(e) }, 'checkpoint GC (deferred) failed (non-fatal)');
        } finally {
          void context.workspaceState.update(CHECKPOINT_GC_LAST_AT_KEY, Date.now());
        }
      }, CHECKPOINT_GC_DELAY_MS);
    }
  }

  // P0-7 · 注册虚拟 URI scheme（流式 Diff 渲染左侧原始文档）
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(DIFF_VIEW_URI_SCHEME, diffContentProvider),
  );

  // 注册命令：打开主面板
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.openPanel', () => {
      log.info('command: openPanel');
      DualMindChatPanel.createOrShow(context);
    }),
  );

  // 注册命令：手动压缩当前会话上下文
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.compactSession', async () => {
      log.info('command: compactSession');
      if (!DualMindChatPanel.current) DualMindChatPanel.createOrShow(context);
      const panel = DualMindChatPanel.current;
      if (!panel) {
        void vscode.window.showWarningMessage('DevSeeker 面板尚未就绪。');
        return;
      }
      await panel.compactSession();
    }),
  );

  // 注册命令：查看压缩检查点
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showCompactionCheckpoints', async () => {
      log.info('command: showCompactionCheckpoints');
      if (!DualMindChatPanel.current) DualMindChatPanel.createOrShow(context);
      const panel = DualMindChatPanel.current;
      if (!panel) {
        void vscode.window.showWarningMessage('DevSeeker 面板尚未就绪。');
        return;
      }
      await panel.showCompactionCheckpoints();
    }),
  );

  // 注册命令：回放最近压缩结果
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showCompactionReplay', async () => {
      log.info('command: showCompactionReplay');
      if (!DualMindChatPanel.current) DualMindChatPanel.createOrShow(context);
      const panel = DualMindChatPanel.current;
      if (!panel) {
        void vscode.window.showWarningMessage('DevSeeker 面板尚未就绪。');
        return;
      }
      await panel.showCompactionReplay();
    }),
  );

  // 注册命令：校验会话快照
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.validateSession', async () => {
      log.info('command: validateSession');
      if (!DualMindChatPanel.current) DualMindChatPanel.createOrShow(context);
      const panel = DualMindChatPanel.current;
      if (!panel) {
        void vscode.window.showWarningMessage('DevSeeker 面板尚未就绪。');
        return;
      }
      await panel.validateSessionIntegrity();
    }),
  );

  // 注册命令：从事件修复会话
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.repairSessionFromEvents', async () => {
      log.info('command: repairSessionFromEvents');
      if (!DualMindChatPanel.current) DualMindChatPanel.createOrShow(context);
      const panel = DualMindChatPanel.current;
      if (!panel) {
        void vscode.window.showWarningMessage('DevSeeker 面板尚未就绪。');
        return;
      }
      await panel.repairSessionFromEvents();
    }),
  );

  // 注册命令：修改昵称
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.setNickname', async () => {
      log.info('command: setNickname');
      const currentNickname = getNickname();
      const newNickname = await vscode.window.showInputBox({
        prompt: '修改 AI 助手的昵称，留空则重置为默认 "DevSeeker"',
        placeHolder: '输入新昵称',
        title: 'DevSeeker · 修改昵称',
        value: currentNickname === DEFAULT_NICKNAME ? '' : currentNickname,
        ignoreFocusOut: false,
        validateInput: (v) =>
          v.trim().length > MAX_NICKNAME_LENGTH ? `昵称最长 ${MAX_NICKNAME_LENGTH} 个字符` : undefined,
      });
      const finalNickname = await updateNickname(context.globalState, newNickname);
      vscode.window.showInformationMessage(`DevSeeker 昵称已设置为：${finalNickname}`);
      // 通知已打开的面板更新
      DualMindChatPanel.current?.pushNicknamePublic();
    }),
  );

  // 注册命令：暂停/继续 Agent 任务（供面板调用）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.pauseTask', () => {
      log.info('command: pauseTask');
      DualMindChatPanel.current?.pauseTask();
    }),
    vscode.commands.registerCommand('devSeeker.resumeTask', () => {
      log.info('command: resumeTask');
      DualMindChatPanel.current?.resumeTask();
    }),
    // FR-10.2 R2 · 终止暂停中的任务（未消费消息标记为已降级，不丢失）
    vscode.commands.registerCommand('devSeeker.terminateTask', () => {
      log.info('command: terminateTask');
      void DualMindChatPanel.current?.terminateTask();
    }),
  );

  // 注册命令：重新激活已失效的 Tavily/Bocha API Key
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.reactivateSearchKeys', async () => {
      log.info('command: reactivateSearchKeys');
      const panel = DualMindChatPanel.current;
      if (!panel) {
        vscode.window.showWarningMessage('DevSeeker: 未打开面板，无法重激活 Key');
        return;
      }
      const result = panel.reactivateSearchKeys();
      if (result.tavily > 0 || result.bocha > 0) {
        const parts: string[] = [];
        if (result.tavily > 0) parts.push(`Tavily ${result.tavily} 个`);
        if (result.bocha > 0) parts.push(`Bocha ${result.bocha} 个`);
        vscode.window.showInformationMessage(`DevSeeker: 已重新激活 ${parts.join('、')} Key`);
      } else {
        vscode.window.showInformationMessage('DevSeeker: 没有需要重激活的失效 Key');
      }
    }),
  );

  // B-P1-14 · 注册命令：显示日志面板（替代原「打开 runtime.log」，该功能由面板内按钮提供）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showLogs', async () => {
      log.info('command: showLogs');
      try {
        await openLogsPanel(context);
      } catch (e) {
        const err = toAgentError(e);
        log.warn({ code: err.code, msg: err.message }, 'showLogs failed');
        vscode.window.showWarningMessage(`日志面板打开失败：${err.toUserMessage()}`);
      }
    }),
  );

  // M1-E · 注册命令：展示 Agent 运行指标（读 .devseeker/logs/metrics.jsonl 聚合成表）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showMetrics', async () => {
      log.info('command: showMetrics');
      const workspaceRoot = getPrimaryRootPath();
      if (!workspaceRoot) {
        vscode.window.showWarningMessage('DevSeeker：请先打开一个工作区。');
        return;
      }
      const filePath = join(workspaceRoot, METRICS_RELATIVE_PATH);
      let raw = '';
      try {
        raw = await readFile(filePath, 'utf8');
      } catch {
        vscode.window.showInformationMessage(
          `DevSeeker：还没有运行指标。跑一次任务后会写入 ${METRICS_RELATIVE_PATH}。`,
        );
        return;
      }
      const records: AgentRunMetrics[] = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          records.push(JSON.parse(trimmed) as AgentRunMetrics);
        } catch {
          // 容忍手工编辑/截断的行
        }
      }
      if (records.length === 0) {
        vscode.window.showInformationMessage('DevSeeker：metrics.jsonl 中没有可解析的记录。');
        return;
      }
      const s = summarizeRunMetrics(records);
      const lines = [
        'DevSeeker Agent Metrics',
        `文件：${filePath}`,
        '',
        `运行次数      : ${s.runs}（成功 ${s.okRuns}）`,
        `平均轮次/请求 : ${s.avgTurns}`,
        `平均工具调用  : ${s.avgToolCalls}`,
        `工具失败率    : ${(s.toolFailureRate * 100).toFixed(1)}%`,
        `TTFT 均值     : ${s.avgTtftMs ?? '-'} ms`,
        `平均 prompt   : ${s.avgPromptTokens.toLocaleString()} tokens`,
        `缓存命中率    : ${(s.cacheHitRate * 100).toFixed(1)}%`,
        `平均耗时      : ${(s.avgDurationMs / 1000).toFixed(1)} s`,
        `历史峰值      : ${s.maxHistoryPeak} 条消息`,
        // M5-O1 · 模型“原地打转”与“预取是否生效”的两个直接指标
        `重复调用被拦  : ${s.totalRepeatBlocked} 次`,
        `检索提示送达  : ${s.totalCodeHintsHit} 次`,
        // M7-0/M7-1 · 缓存纪律是否漏风、运行中追加指令是否真的被用上
        `缓存退化次数  : ${s.totalEditContextFallback} 次（正常应为 0）`,
        `追加指令生效  : ${s.totalSteeringApplied} 条`,
        // M7-8 · 完成判据硬化：缺合格证据而以"未验证"收尾的次数（越低越好）
        `未验证收尾    : ${s.unverifiedCompletions} 次`,
        `摘要失败      : ${s.totalSummaryFailures} 次`,
        `终端降级      : ${s.totalTerminalFallbacks} 次`,
        `wait_agent 超时: ${s.totalWaitAgentTimeouts} 次`,
        '',
        '最近 10 次：',
        ...records.slice(-10).map(
          (r) =>
            `  ${r.ts}  turns=${r.turns} tools=${r.toolCalls} fail=${r.toolFailures} ` +
            `repeat=${r.repeatBlocked ?? 0} hints=${r.codeHintsHit ?? 0} ` +
            `ttft=${r.ttftMs ?? '-'}ms prompt=${r.promptTokens} ` +
            `${r.ok ? 'ok' : `error(${r.errorCode ?? '?'})`}`,
        ),
      ];
      const channel = vscode.window.createOutputChannel('DevSeeker Metrics');
      channel.clear();
      channel.appendLine(lines.join('\n'));
      channel.show(true);
    }),
  );

  // B-P1-15 · 注册命令：显示 Checkpoint 时间线面板（Compare Diff + 多轮分组）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showCheckpointTimeline', async () => {
      log.info('command: showCheckpointTimeline');
      if (!DualMindChatPanel.current) {
        vscode.window.showWarningMessage('请先打开 DevSeeker 面板并开始一个会话后再查看 Checkpoint 时间线。');
        return;
      }
      const current = DualMindChatPanel.current;
      try {
        await openCheckpointsPanel(context, {
          getCurrentSessionId: () => current.getCurrentSessionId(),
          listCheckpoints: () => current.listCheckpoints(),
          getCheckpointDetails: (id: string) => current.getCheckpointDetails(id),
          revertCheckpoint: (id: string) => current.revertCheckpoint(id),
        });
      } catch (e) {
        const err = toAgentError(e);
        log.warn({ code: err.code, msg: err.message }, 'showCheckpointTimeline failed');
        vscode.window.showWarningMessage(`Checkpoint 时间线打开失败：${err.toUserMessage()}`);
      }
    }),
  );

  // 注册命令：刷新 Checkpoint 时间线面板（主面板在 checkpoint 变更后自动调用；
  // 面板未打开时静默 no-op。此前该命令未注册 → 每次 checkpoint 操作产生一条
  // unhandledRejection（error.log 34 条 'command not found'））
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.checkpoints.refresh', async () => {
      await refreshCheckpointsPanel();
    }),
  );

  // 注册命令：重建代码库索引
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.reindex', async () => {
      log.info('command: reindex');
      DualMindChatPanel.createOrShow(context);
      try {
        await DualMindChatPanel.current!.reindexCodebase();
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'reindex failed');
        vscode.window.showErrorMessage(`索引失败：${err.toUserMessage()}`);
      }
    }),
  );

  // 注册命令：列出并回滚到某 checkpoint（W5b2b）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.revertCheckpoint', async () => {
      log.info('command: revertCheckpoint');
      if (!DualMindChatPanel.current) {
        vscode.window.showWarningMessage('请先打开 DevSeeker 面板并开始一个会话后再使用 Revert。');
        return;
      }
      try {
        const list = await DualMindChatPanel.current.listCheckpoints();
        if (list.length === 0) {
          vscode.window.showInformationMessage('当前会话尚无 checkpoint。');
          return;
        }
        // 最新在前
        const sorted = [...list].sort((a, b) => b.createdAt - a.createdAt);
        const items: (vscode.QuickPickItem & { id: string })[] = sorted.map((m) => ({
          id: m.id,
          label: `${new Date(m.createdAt).toLocaleString()} · ${m.label ?? '(无标签)'}`,
          description: `${m.messageCount} msgs · ${m.fileCount} files`,
          detail: m.id,
        }));
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: '选择要回滚到的 checkpoint（会恢复对话历史与文件）',
          matchOnDescription: true,
        });
        if (!picked) return;
        const confirm = await vscode.window.showWarningMessage(
          `即将回滚到 checkpoint "${picked.label}"，当前未保存的改动会被覆盖。确认？`,
          { modal: true },
          '确认回滚',
        );
        if (confirm !== '确认回滚') return;
        const res = await DualMindChatPanel.current.revertCheckpoint(picked.id);
        if (!res) {
          vscode.window.showWarningMessage('回滚未执行（无当前会话）。');
          return;
        }
        vscode.window.showInformationMessage(
          `已回滚：恢复 ${res.filesApplied} 个文件，删除 ${res.filesDeleted} 个，跳过 ${res.filesSkipped} 个。`,
        );
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'revertCheckpoint failed');
        vscode.window.showErrorMessage(`回滚失败：${err.toUserMessage()}`);
      }
    }),
  );

  // StatusBar 指示器
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.text = '$(rocket) DevSeeker';
  statusBarItem.tooltip = 'DevSeeker v' + context.extension.packageJSON.version;
  statusBarItem.command = 'devSeeker.openPanel';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // W11.3 · 旧 showHooks 命令已被 B-P1-3 openHooksPanel 取代，下方重新注册。

  // W12.3 · 导出性能压测报告（PerfProbe dump → .devseeker/perf/perf-<ts>.json）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.perf.exportReport', async () => {
      log.info('command: perf.exportReport');
      const report = perfProbe.dump();
      const perfDir = workspaceRoot
        ? join(workspaceRoot, '.devseeker', 'perf')
        : join(context.globalStorageUri.fsPath, 'perf');
      try {
        mkdirSync(perfDir, { recursive: true });
        const d = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const name = `perf-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
        const filePath = join(perfDir, name);
        writeFileSync(filePath, JSON.stringify(report, null, 2), 'utf8');
        log.info(
          { filePath, turns: report.summary.turnsCount },
          'perf report exported',
        );
        const fileUri = vscode.Uri.file(filePath);
        const pick = await vscode.window.showInformationMessage(
          `DevSeeker 性能报告已导出：${name}（${report.summary.turnsCount} 轮）`,
          '打开',
        );
        if (pick === '打开') {
          await vscode.window.showTextDocument(fileUri);
        }
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'perf.exportReport failed');
        vscode.window.showErrorMessage(`导出性能报告失败：${err.toUserMessage()}`);
      }
    }),
  );

  // B-P3-6 · 导出当前会话（或从列表挑一条）为 md/json，写入 .devseeker/sessions/<ts>-<title>.<ext>
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.session.export', async () => {
      log.info('command: session.export');
      if (!DualMindChatPanel.current) {
        DualMindChatPanel.createOrShow(context);
      }
      const panel = DualMindChatPanel.current;
      if (!panel) {
        void vscode.window.showWarningMessage('[DevSeeker] 面板未就绪');
        return;
      }
      const summaries = panel.listSessionSummaries();
      if (summaries.length === 0) {
        void vscode.window.showInformationMessage('[DevSeeker] 尚无可导出的会话');
        return;
      }
      // 选会话
      const pickSession = await vscode.window.showQuickPick(
        summaries
          .slice()
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((s) => ({
            label: s.title || '(untitled)',
            description: `${s.messageCount} msgs`,
            detail: new Date(s.updatedAt).toLocaleString(),
            id: s.id,
          })),
        { placeHolder: '选择要导出的会话' },
      );
      if (!pickSession) return;
      // 选格式
      const pickFormat = await vscode.window.showQuickPick(
        [
          { label: 'Markdown (.md)', value: 'md' as const },
          { label: 'JSON (.json)', value: 'json' as const },
        ],
        { placeHolder: '选择导出格式' },
      );
      if (!pickFormat) return;

      const result = panel.exportSessionContent(pickFormat.value, pickSession.id);
      if (!result) {
        void vscode.window.showErrorMessage('[DevSeeker] 会话内容为空或已失效');
        return;
      }
      const sessionsDir = workspaceRoot
        ? join(workspaceRoot, '.devseeker', 'sessions')
        : join(context.globalStorageUri.fsPath, 'sessions');
      try {
        mkdirSync(sessionsDir, { recursive: true });
        const d = new Date(result.session.updatedAt);
        const pad = (n: number) => String(n).padStart(2, '0');
        const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
        const safeTitle = (result.session.title || 'session')
          .replace(/[\\/:*?"<>|]/g, '_')
          .slice(0, 40)
          .trim() || 'session';
        const filePath = join(sessionsDir, `${ts}-${safeTitle}.${pickFormat.value}`);
        writeFileSync(filePath, result.content, 'utf8');
        log.info({ filePath, format: pickFormat.value }, 'session exported');
        const pick = await vscode.window.showInformationMessage(
          `DevSeeker 会话已导出：${filePath.split(/[\\/]/).pop()}`,
          '打开',
        );
        if (pick === '打开') {
          await vscode.window.showTextDocument(vscode.Uri.file(filePath));
        }
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'session.export failed');
        void vscode.window.showErrorMessage(`导出会话失败：${err.toUserMessage()}`);
      }
    }),
  );

  // B-P1-10 · 选区右键「Ask DualMind About Selection」
  // 从当前编辑器选区抽片段 → Panel.pushSelectedCode（会累积） → 切到 Ask Mode
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.askSelection', async () => {
      log.info('command: askSelection');
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showWarningMessage(
          '[DevSeeker] 请先打开一个文件并选中片段再调用 Ask Selection。',
        );
        return;
      }
      const doc = editor.document;
      const sel = editor.selection;
      if (sel.isEmpty) {
        void vscode.window.showWarningMessage(
          '[DevSeeker] 当前无选区（Ask Selection 要求隐式选区，空选区时请使用 Inline Edit）。',
        );
        return;
      }
      const range = new vscode.Range(sel.start, sel.end);
      const snippet = doc.getText(range);
      if (!snippet.trim()) {
        void vscode.window.showWarningMessage('[DevSeeker] 选区为空。');
        return;
      }
      const wsFolder = vscode.workspace.getWorkspaceFolder(doc.uri);
      const rel = wsFolder ? vscode.workspace.asRelativePath(doc.uri, false) : doc.uri.fsPath;
      const startLine = range.start.line + 1;
      const endLine = range.end.line + 1;

      if (!DualMindChatPanel.current) DualMindChatPanel.createOrShow(context);
      const panel = DualMindChatPanel.current;
      if (!panel) {
        void vscode.window.showWarningMessage('[DevSeeker] 面板未就绪，请重试。');
        return;
      }
      panel.pushSelectedCode(
        { filePath: rel, startLine, endLine, text: snippet },
        { switchToAsk: true, prefillDraft: true },
      );
    }),
  );

  // W15.4 · Inline Edit 增强：上下文带入 + 历史 + 快捷应用
  // 把当前编辑器选区（或整行）连同周围上下文注入 <selected_codes>，
  // 同时将精简草稿推送到 Composer，设置 inlineEdit 标记限制工具范围。
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.inlineEdit', async () => {
      log.info('command: inlineEdit');
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showWarningMessage(
          '[DevSeeker] 请先打开一个代码文件并选择（或把光标放在）目标行再调用 Inline Edit。',
        );
        return;
      }
      const doc = editor.document;
      const sel = editor.selection;
      const isEmptySel = sel.isEmpty;
      // 空选区 → 默认取当前行
      const range = isEmptySel
        ? doc.lineAt(sel.active.line).range
        : new vscode.Range(sel.start, sel.end);
      const snippet = doc.getText(range);
      if (!snippet.trim()) {
        void vscode.window.showWarningMessage(
          '[DevSeeker] 当前选区/行为空，无内容可引用。',
        );
        return;
      }
      // 展示路径：相对于 workspaceRoot，多根场景 fallback 成带盘符的绝对路径
      const wsFolder = vscode.workspace.getWorkspaceFolder(doc.uri);
      const rel = wsFolder
        ? vscode.workspace.asRelativePath(doc.uri, false)
        : doc.uri.fsPath;
      const startLine = range.start.line + 1; // 1-based
      const endLine = range.end.line + 1;
      const locHint =
        startLine === endLine ? `${rel}:${startLine}` : `${rel}:${startLine}-${endLine}`;
      const lang = doc.languageId || '';

      // ── W15.4a · 上下文带入：选区 ±5 行 + 文件头部 import 块 ──
      const CONTEXT_RADIUS = 5;
      const contextStartLine = Math.max(0, range.start.line - CONTEXT_RADIUS);
      const contextEndLine = Math.min(doc.lineCount - 1, range.end.line + CONTEXT_RADIUS);
      const contextRange = new vscode.Range(contextStartLine, 0, contextEndLine, doc.lineAt(contextEndLine).text.length);
      const contextText = doc.getText(contextRange);

      // 提取文件头部 import/require 块（前 60 行中匹配 import/require/use/using 的行）
      const importLines: string[] = [];
      const headEnd = Math.min(doc.lineCount, 60);
      for (let i = 0; i < headEnd; i++) {
        const line = doc.lineAt(i).text;
        if (/^\s*(import\s|from\s|require\s*\(|use\s+|using\s+)/.test(line)) {
          importLines.push(line);
        }
        // 一旦遇到非空非注释非 import 行且已有 import，停止
        if (importLines.length > 0 && line.trim() && !/^\s*(import|from|require|use|using|\/\/|\/\*|\*|#)/.test(line)) {
          break;
        }
      }
      const importBlock = importLines.length > 0 ? importLines.join('\n') : undefined;

      // 构建带上下文信息的完整选区文本（供 <selected_codes> 注入）
      const contextStart1 = contextStartLine + 1;
      const contextEnd1 = contextEndLine + 1;
      let fullSelectionText = contextText;
      if (importBlock && contextStartLine > headEnd) {
        // 上下文不含 import 块时额外拼接
        fullSelectionText = `// ── imports ──\n${importBlock}\n\n// ── surrounding context (${rel}:${contextStart1}-${contextEnd1}) ──\n${contextText}`;
      }

      if (!DualMindChatPanel.current) DualMindChatPanel.createOrShow(context);
      const panel = DualMindChatPanel.current;
      if (!panel) {
        void vscode.window.showWarningMessage('[DevSeeker] 面板未就绪，请重试。');
        return;
      }
      // W15.4a · 注入 <selected_codes> 到 L3（选区 + 上下文 + import）
      panel.pushSelectedCode(
        {
          filePath: rel,
          startLine: contextStart1,
          endLine: contextEnd1,
          text: fullSelectionText,
        },
        { switchToAsk: false, prefillDraft: false },
      );
      // W15.4c · 设置 Inline Edit 标记（下次 send 时消费：限制工具 + 注入约束）
      panel.setPendingInlineEdit(true);
      // W15.4b · 记录到 Inline Edit 历史
      panel.recordInlineEditHistory(rel, startLine, endLine, snippet);
      // W12.1 · Composer 草稿：精简提示（上下文已在 system prompt，此处仅引导）
      const draft = `请修改 ${locHint} 的选区片段：\n`;
      panel.prefillInput(draft, { isInlineEdit: true });
    }),
  );

  // B-P1-5 · Context 可视化面板（L0/L1/L2/L3 chars + tokens + cacheKeys + rules/skills/memories 摘要）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showContext', async () => {
      log.info('command: showContext');
      try {
        await openContextPanel(context, () => DualMindChatPanel.current?.getCurrentMode() ?? 'agent');
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'showContext failed');
        void vscode.window.showErrorMessage(`打开 Context 面板失败：${err.toUserMessage()}`);
      }
    }),
  );

  // B-P1-6 · Cost Panel UI（session/today/total KPI + Top-5 + 30d sparkline + recent usage）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showCost', async () => {
      log.info('command: showCost');
      try {
        await openCostPanel(
          context,
          () => DualMindChatPanel.current?.getCostSummaryPayload(),
          () => DualMindChatPanel.current?.getUsageStore(),
        );
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'showCost failed');
        void vscode.window.showErrorMessage(`打开 Cost 面板失败：${err.toUserMessage()}`);
      }
    }),
  );

  // B-P1-7 · Rules 管理 UI 面板（列出 global + workspace rules、解析 errors、打开对应 md）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showRules', async () => {
      log.info('command: showRules');
      try {
        await openRulesPanel(context);
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'showRules failed');
        void vscode.window.showErrorMessage(`打开 Rules 面板失败：${err.toUserMessage()}`);
      }
    }),
  );

  // B-P1-3 · Hooks 配置 UI 面板（hooks.json 预览 + 运行期订阅合并展示）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showHooks', async () => {
      log.info('command: showHooks');
      try {
        await openHooksPanel(context, () => DualMindChatPanel.current?.listLoadedHooks() ?? []);
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'showHooks failed');
        void vscode.window.showErrorMessage(`打开 Hooks 面板失败：${err.toUserMessage()}`);
      }
    }),
  );

  // B-P1-4 · Git 面板 UI（status/diff/log）
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showGit', async () => {
      log.info('command: showGit');
      try {
        await openGitPanel(context);
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'showGit failed');
        void vscode.window.showErrorMessage(`打开 Git 面板失败：${err.toUserMessage()}`);
      }
    }),
  );

  // B-P1-1 + B-P1-2 · 真 Preview WebView 同时注册 DOM 拾取回调
  context.subscriptions.push(
    vscode.commands.registerCommand('devSeeker.showPreview', async (presetUrl?: string) => {
      log.info({ presetUrl }, 'command: showPreview');
      try {
        await openPreviewPanelInteractive(context, presetUrl, async (payload) => {
          log.info({ selector: payload.selector, url: payload.pageUrl }, 'preview: domPicked');
          if (!DualMindChatPanel.current) DualMindChatPanel.createOrShow(context);
          const panel = DualMindChatPanel.current;
          if (!panel) return;
          panel.prefillInput(formatDomPickedForChat(payload));
        });
      } catch (e) {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'showPreview failed');
        void vscode.window.showErrorMessage(`打开 Preview 面板失败：${err.toUserMessage()}`);
      }
    }),
  );

  // 全局未捕获异常兆底
  unhandledRejectionHandler = (reason: unknown) => {
    // 已知外部来源（VS Code GitHub Auth Provider 等）的非关键拒绝，降级为 warn
    const reasonStr = reason instanceof Error ? reason.message : String(reason);
    if (/GitHubLoginFailed|LoginFailed/i.test(reasonStr)) {
      log.warn({ source: 'external', msg: reasonStr }, 'unhandledRejection (external, non-critical)');
      return;
    }
    const err = reason instanceof AgentError ? reason : toAgentError(reason);
    // stack 可能包含用户文件路径和 API URL，已由 logger redact 自动脱敏
    log.error({ code: err.code, msg: err.message }, 'unhandledRejection');
    // 不退出进程——Webview disposed 等场景不应导致扩展宿主崩溃
  };
  process.on('unhandledRejection', unhandledRejectionHandler);
  // W15.10 · 同步异常兆底：防止未捕获的同步异常导致扩展宿主进程崩溃
  uncaughtExceptionHandler = (error: Error) => {
    const err = error instanceof AgentError ? error : toAgentError(error);
    // stack 已由 logger redact 自动脱敏
    log.error({ code: err.code, msg: err.message }, 'uncaughtException');
    // 不退出进程——让 VS Code 扩展宿主继续运行，避免整窗口崩溃
  };
  process.on('uncaughtException', uncaughtExceptionHandler);

  // B-1.0.1-D · 索引状态栏（三态图标，点击跳 reindex）
  initIndexStatusBar(context);

  // 编辑器内联差异装饰 + 文件级回滚（审批入口统一在 DevSeeker 面板 Changed Files）
  const inlineDiffController = new InlineDiffController(context);
  context.subscriptions.push(inlineDiffController);
  DualMindChatPanel.inlineDiffController = inlineDiffController;

  // B-1.0.1-A · 打开工作区自动后台索引（检测到项目标识文件且 24h 内未跑过时触发）
  // 全程不弹 UI、失败只打 log，不影响激活主路径
  // v1.8.3 · 索引库与会话库分离：auto-indexer 内部打开 devseeker-index.sqlite，
  //          不再需要外部传入 SQLite 连接
  // v3.8.4 启动优化：会话库不再在激活期打开。面板首次创建时由 initDb() 懒加载并回填
  //          DualMindChatPanel.sharedSqliteDb；未打开面板的会话不读 100MB+ 会话库。
  // v3.8.4 启动优化：autoIndex 的 24h 检查本身很快，但「embedding 配置变更」路径会在
  // 调度前先 buildEmbedder（local-bert 首次加载模型 5–10s）。整体延迟到首屏之后，
  // 避免与 webview 加载、面板 initDb 抢主线程/内存。
  {
    scheduleStartupTask('auto-index', () => {
      void maybeAutoReindex({
        context,
        log,
        onStateChange: (state, info) => setIndexStatusBar(state, info),
      });
    }, AUTO_INDEX_START_DELAY_MS);
  }

  // e2e test seam：只在 ExtensionMode.Test 宿主里挂载（vscode-test 拉起时成立）。
  // 用 extensionMode 而不是配置开关——开关用户可随手打开，等于把可编程入口带进生产。
  if (shouldRegisterE2eSeams(context.extensionMode)) {
    context.subscriptions.push(registerE2eSeams(context));
    log.info('e2e seams registered (ExtensionMode.Test)');
  }

  // 方案 A · 行内补全（默认关）。provider 由 `registerInlineCompletion` 按开关
  // 注册/注销：关着时**根本不注册**，而不是注册后在回调里 return（那样每次输入仍有调用开销）。
  context.subscriptions.push(registerInlineCompletion(context));
  log.info('inline completion wired (provider registered only when enabled)');

  // 「设置 → 通用」的“匿名使用统计”开关：`initTelemetry` 原先全仓零调用，
  // 导致面板上那个 Switch 写盘后没有任何效果（拨了没反应）。这里接上：
  // 启动时按真值初始化，变更时重建 reporter（关闭即 NoopReporter）。
  const telemetryConfig = vscode.workspace.getConfiguration('devSeeker');
  initTelemetry(
    telemetryConfig.get<boolean>('telemetry.enabled', false),
    String(context.extension.packageJSON?.version ?? '0.0.0'),
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(TELEMETRY_CONFIG_KEY)) return;
      const enabled = vscode.workspace.getConfiguration('devSeeker').get<boolean>('telemetry.enabled', false);
      initTelemetry(enabled, String(context.extension.packageJSON?.version ?? '0.0.0'));
    }),
  );

  // 方案 C · Repo Wiki（`devSeeker.wiki.generate` / `devSeeker.wiki.open`）。
  // 图索引挂在面板实例上，而面板是懒创建的：没开过面板时 `current` 为 undefined。
  // 这里先确保面板存在再取图——否则命令拿到空图（已由 `runGenerate` 拦下报错，
  // 但用户体验是“让我去 reindex”，而实际上只需要把面板开起来）。
  context.subscriptions.push(
    registerWikiCommands(context, async () => {
      if (!DualMindChatPanel.current) await DualMindChatPanel.createOrShow(context);
      return DualMindChatPanel.current?.awaitGraphIndex();
    }),
  );
  log.info('repo wiki commands registered');

  log.info('DevSeeker activated successfully');
}

export async function deactivate(): Promise<void> {
  const log = getLogger('extension');
  log.info('DevSeeker deactivating');

  // 先取消延迟启动任务，避免关库后又被 GC/autoIndex 打开新连接
  isDeactivating = true;
  for (const timer of deferredStartupTimers) clearTimeout(timer);
  deferredStartupTimers.clear();

  // 移除 process 全局监听器，防止重启后泄漏（每次 activate 都注册新监听器）
  if (unhandledRejectionHandler) {
    process.off('unhandledRejection', unhandledRejectionHandler);
    unhandledRejectionHandler = undefined;
  }
  if (uncaughtExceptionHandler) {
    process.off('uncaughtException', uncaughtExceptionHandler);
    uncaughtExceptionHandler = undefined;
  }

  statusBarItem?.dispose();
  statusBarItem = undefined;

  // 先释放面板再关共享库：面板可能仍在跑一轮任务，直接 close 会让后续写库
  // 抛 “The database connection is not open”（最后一个会话快照/用量丢失）。
  try {
    DualMindChatPanel.current?.dispose();
  } catch (err) {
    log.warn({ err: String(err) }, 'panel dispose during deactivate failed');
  }

  // v1.3.0 · 扩展持有的共享会话库必在此关闭：它在 activate 阶段打开（`:797-802`），
  // 而唯一的使用者是面板——面板没开过就没人 close，better-sqlite3 的 WAL 会残留
  // `-wal`/`-shm` 文件。关闭失败不阻断停用流程。
  try {
    await DualMindChatPanel.sharedSqliteDb?.close();
  } catch (err) {
    log.warn({ err: String(err) }, 'sharedSqliteDb close failed');
  }
  DualMindChatPanel.sharedSqliteDb = undefined;

  // 启动优化后 index/graph/checkpoint 等消费者共享同一连接；GraphIndex 等没有显式
  // dispose 路径，这里统一收口，确保 sql.js 最后一次 debounce 写盘落盘。
  try {
    await closeAllSharedSqliteDatabases();
  } catch (err) {
    log.warn({ err: String(err) }, 'closeAllSharedSqliteDatabases failed');
  }

  // 遥测句柄（若本会话开启过）也在此释放
  try {
    await disposeTelemetry();
  } catch (err) {
    log.warn({ err: String(err) }, 'telemetry dispose failed');
  }

  await closeLogger();
}

function getWorkspaceRoot(): string | undefined {
  return getPrimaryRootPath();
}
