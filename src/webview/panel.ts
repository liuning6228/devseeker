/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * DualMindChatPanel —— Webview 面板容器
 *
 * 职责（批次 4 扩展）：
 * - 管理 WebviewPanel 生命周期（单例）
 * - 桥接 Webview 消息 ↔ TaskLoop
 * - 通过 ModelRouter 选择 Provider；失败时自动 fallback
 * - 通过 CostTracker 实时计算成本并推送 UI
 * - 通过 SessionStore 持久化 / 恢复对话历史
 * - 在 apiKey 缺失时引导用户配置
 */

import * as vscode from 'vscode';
import { exec, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import { getWebviewHtml, genNonce } from './html.js';
import { isInboundMessage, resolveInsideWorkspace } from './inbound-guard.js';
import { parseUnifiedDiff } from '../core/diff/hunk-parser.js';
import { revertHunk } from '../core/diff/hunk-reverter.js';
import type {
  WebviewInboundMessage,
  WebviewOutboundMessage,
  CostSummaryPayload,
  SessionSummary,
  IndexProgressPayload,
  IndexStatusPayload,
  ModeStatusPayload,
} from './messages.js';
import type { AskQuestionItem, TodoItem, TodoListPayload, ModelConfigPayload, ModelLevelConfigPayload, ApprovalRequestPayload, SkillsConfigPayload } from '../shared/protocol.js';
import { RESTORE_DIFF_TOOLCALL_PREFIX } from '../shared/protocol.js';
import { getProviderRegistry } from '../providers/registry.js';
import type { RawLevelSettings } from '../providers/registry.js';
import type { IProvider } from '../providers/base.js';
import { createVisionOcrRunner } from '../core/pdf/vision-ocr.js';
import { createPdfTranslator } from '../core/pdf/pdf-translate.js';
import type { Message, ProviderId } from '../providers/types.js';
import {
  deriveMaxMessageBytes,
  deriveMaxRequestBytes,
  effectiveContextWindow,
  type RequestLimits,
} from '../providers/request-budget.js';
import {
  type ProviderType,
  type ModelLevel,
  PROVIDER_TYPES,
  PROVIDER_DEFAULTS,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_MODELS,
  PROVIDER_REASONING_MODELS,
  DEEPSEEK_LEGACY_MODEL_MAP,
} from '../providers/model-config.js';
import { ModelRouter, shouldKeepVisionPolicy, hasVisionContent } from '../core/router/router.js';
import { detectReasoningNeed, detectDebugNeed, detectDebugNeedSemantic } from '../core/router/reasoning-probe.js';
import type { DebugTier } from '../core/router/reasoning-probe.js';
import { getCostTrackerRef, type CostTrackerRef } from '../core/cost/shared.js';
import { applyGeneralPref, readGeneralPrefs, pickConfigTarget, readMaxTurns, applyMaxTurns } from '../ui/general-prefs.js';
import { readCollabConfig, writeCollabConfig } from '../ui/collab-config.js';
import { resolveEffectiveCollabMode } from '../core/collab/config.js';
import { classifyVerificationTier, evaluateVerifyScope, partitionVerifyFiles } from '../core/collab/verification.js';
import { TeamStore } from '../core/collab/team-store.js';
import { ThreadStore } from '../core/collab/thread-store.js';
import { deriveThreadKey } from '../core/collab/thread-key.js';
import { resolveMessageWindow, THREAD_MESSAGE_PAGE } from '../core/collab/thread-gap.js';
import { WorkEventStore, makeEventId } from '../core/collab/work-event-store.js';
import type { WorkEventType } from '../core/collab/types.js';
import {
  approvePlan,
  beginPlanning,
  buildClarifyCandidates,
  canTransition,
  guardCreateSubAgent,
  isMemberPaused,
  markClarified,
  MAX_DELEGATION_DEPTH,
  pauseTeamMembers,
  pickPendingMemberIndex,
  pickSessionToRestore,
  resumeTeamMembers,
  isSamePlan,
  revisePlan,
  type TeamMemberRecord,
  type TeamSnapshot,
} from '../core/collab/team.js';
import { guardSend, OutboundRateCounter } from '../core/collab/send-guard.js';
// v1.6 · 模式能力门：专家模式无协作，send_message / group_* 一律拒
import { canUseCommTool, isCommTool } from '../core/collab/mode.js';
// v1.6 · 专家模式只允许临时只读子代理：需要识别可写类型
import { isWriterSubagentType } from '../core/subagent/types.js';
import type { SubagentDefinition } from '../core/subagent/types.js';
import { AntiOscillation } from '../core/collab/anti-oscillation.js';
import { ContextBudgeter } from '../core/collab/context-budget.js';
import { Mailbox } from '../core/collab/mailbox.js';
import { CollabBridge } from '../core/collab/collab-bridge.js';
import { evaluateFeedback } from '../core/collab/feedback.js';
import {
  clampPercent,
  clearAllProgressSnapshots,
  clearProgressSnapshot,
  readProgressSnapshot,
  saveProgressSnapshot,
  shouldPublish,
  trimSummary,
  type ProgressReason,
  type ProgressReport,
} from '../core/collab/progress.js';
import { classifyImpact, serializeImpact } from '../core/collab/chat-impact.js';
import { exportCollab, describeExport } from '../core/collab/export.js';
import {
  MentionObligationStore,
  makeObligationId,
  MENTION_TIMEOUT_MS,
} from '../core/collab/mention-obligation.js';
import { routeDecision, buildDecisionPayload } from '../core/collab/decision.js';
import { WriteLockTable, checkReadDeny, checkWriteScope, extractWriteTargets, toWorkspaceRelPath, isWriteTool, isPathInScope, normalizeRelPath, normalizeScopeEntry } from '../core/collab/scope-guard.js';
import { EDIT_TOOL_NAMES } from '../core/tools/edit-tools.js';
import { resolveWriteTargets } from '../core/tools/write-targets.js';
import {
  withTimeout,
  readHintText,
  extractFilePathCandidates,
  collectActiveFileContext,
  collectRecentGitDiff,
  collectTerminalTail,
  readBeforeSync,
  stripImagesFromContent,
  stripImagesFromMessages,
  shouldQueueAsSteering,
  buildSpecPhaseHint,
} from './panel-helpers.js';

export { shouldQueueAsSteering } from './panel-helpers.js';

import { createSubagentEventBridge, type SubagentEventBridge } from '../core/subagent/event-bridge.js';
import {
  buildGroupDispatchPrompt,
  buildGroupReviewPrompt,
  parseOrgPlan,
  renderPlanMessage,
  renderTeamPhaseSection,
} from '../core/collab/prompts.js';
import { ReviewRoundStore } from '../core/collab/review-round-store.js';
import {
  createReviewRound,
  formatReviewRoundBrief,
  formatReviewSummaryRequest,
  isActiveReviewRoundStatus,
  needsReviewSummary,
  type ReviewRound,
  type ReviewRoundParticipant,
  type ReviewRoundReply,
} from '../core/collab/review-round.js';
// v2.3.7 · 团队成员 → 专属子代理定义（每个成员一份 AGENT.md，而不是统一 Research）
import {
  MEMBER_AGENT_UNBOUNDED_TURNS,
  MEMBER_AGENT_TOOLS,
  MEMBER_EXCLUSIVE_DENY,
  buildMemberAgentSpecs,
  isLegacyMemberAgentName,
  memberAgentName,
  memberAgentSystemPrompt,
  memberIndexFromAgentName,
  type MemberAgentSpec,
} from '../core/collab/member-agent.js';
import {
  inspectMemberAgentDefinition,
  writeMemberAgentDefinition,
  type MemberAgentDefinitionAudit,
} from '../core/collab/member-agent-definition.js';
// v2.8.3 · 团队成员 = 专家模式成员：与主智能体同一套 L0/L1/L2 提示词组装
import { composeMemberSystemPrompt } from '../core/collab/member-prompt.js';
import { MemberRuntimeManager, type MemberTask, type MemberTaskResult, type MemberRuntime } from '../core/collab/member-runtime.js';
import { TeamTestLock, isHeavyTestCommand } from '../core/collab/team-test-lock.js';
import {
  MemberTaskStore,
  type MemberDescriptor,
  type MemberTaskRow,
  type TaskReview,
} from '../core/collab/member-task-store.js';
import { CompactionCheckpointStore, type CompactionCheckpoint } from '../core/collab/compaction-checkpoint-store.js';
import { CompactionEventStore, type CompactionEvent } from '../core/collab/compaction-event-store.js';
import { SessionEventStore } from '../core/collab/session-event-store.js';
import { validateSessionSnapshot, mergeReplayMessages } from '../core/session/session-integrity.js';
import {
  findWriteScopeConflicts,
  validateTaskDependencies,
} from '../core/collab/task-graph.js';
import { SqliteWriteReservationTable, WriteScopeReservationTable, type WriteReservationStore } from '../core/collab/write-reservation.js';
import { analyzeBashWrites, isDependencyWriteTarget } from '../core/collab/bash-write-analyzer.js';
import { GitWorktreeManager, type WorktreeHandle } from '../core/collab/worktree-manager.js';
import {
  isDelegateBlockedFor,
  type DelegateContext,
} from '../core/subagent/toolset-resolver.js';
// v2.3.8 · 窗口键反解（用户在某窗口发言时决定投给谁）
import { parseThreadKey, peerOf } from '../core/collab/thread-route.js';
// v2.4.0 · 窗口缓冲落盘（重载秒开；权威数据仍在 SQLite）
// v2.4.2 · 异步写 + 块读 + 阈值压缩 + 回收
import {
  appendSpill,
  gcSpill,
  migrateDefaultSpillDir,
  purgeSpill,
  readTail,
  sessionSpillDir,
  spillRootDir,
  threadSpillPath,
} from '../core/collab/thread-spill.js';
import { UsageJsonlStore } from '../core/cost/usage-store.js';
import { createOnce } from '../core/util/once.js';
import {
  SessionStore,
  extractTitleFromMessages,
  newSessionId,
  type StoredSession,
} from '../core/session/store.js';
import {
  openSqliteDatabase,
  defaultSqlitePath,
  SqliteSessionStore,
  SqliteUsageStore,
  runLegacyMigrationIfNeeded,
  type SqliteDatabaseLike,
  InMemoryDb,
} from '../core/storage/index.js';
import { runSessionMaintenance } from '../core/storage/session-maintenance.js';
import { TaskLoop, type CompactionCheckpointDraft } from '../core/task/loop.js';
import { resolveAgentSampling, resolveOutputReserve } from '../core/task/agent-defaults.js';
import { ToolRegistry, ToolRunner } from '../core/tools/registry.js';
import { effectiveSafetyLevel, approvalMemoryKey } from '../core/tools/safety-level.js';
import { checkCommandParseComplete } from '../core/tools/bash.js';
import { classifyCommand } from '../core/tools/safety-classifier.js';
import {
  ReadFileTool,
  TranslatePdfTool,
  ListDirTool,
  WriteFileTool,
  ApplyPatchTool,
  AppendFileTool,
  DeleteFileTool,
  SearchReplaceTool,
  BashTool,
  SearchCodebaseTool,
  SearchKnowledgeTool,
  GoToDefinitionTool,
  FindReferencesTool,
  DocumentSymbolTool,
  WorkspaceSymbolTool,
  GoToImplementationTool,
  CallHierarchyTool,
  LspTool,
  GetProblemsTool,
  UpdateMemoryTool,
  SearchMemoryTool,
  FetchRulesTool,
  SkillTool,
  CreateSkillTool,
  CreateAgentTool,
  SwitchModeTool,
  CreatePlanTool,
  UpdatePlanTool,
  MemoryTool,
  SearchWebTool,
  FetchContentTool,
  ReadUrlTool,
  RunPreviewTool,
  type PreviewRequest,
  GitStatusTool,
  GitDiffTool,
  GitLogTool,
  AgentTool,
  TraceErrorTool,
  GrepCodeTool,
  GetRepoMapTool,
  SecurityScanTool,
  TodoWriteTool,
  ReportProgressTool,
} from '../core/tools/index.js';
import { FileSandboxAuditSink } from '../core/tools/sandbox.js';
// M7-5 · 交接门：push/publish/deploy 审批前置本地密钥扫描
import { matchHandoffCommand } from '../core/security/handoff.js';
import { scanDiff } from '../core/security/secret-scan.js';
import { defaultGitRunner } from '../core/tools/git.js';
import {
  AskUserQuestionTool,
  type AskUserQuestionResponse,
} from '../core/tools/ask_user_question.js';
import { makeUnifiedDiff, truncateUnifiedDiff } from '../core/tools/diff-utils.js';
import { VscodeTerminalManager, TerminalRegistry } from '../core/tools/vscode-terminal.js';
import { GetTerminalOutputTool } from '../core/tools/get_terminal_output.js';
import { BrowserController, createBrowserTools } from '../core/tools/browser.js';
import {
  CodebaseIndex,
  Bm25CodebaseIndex,
  HybridLexicalController,
  DashScopeEmbedder,
  OpenAICompatibleEmbedder,
  OllamaEmbedder,
  QwenEmbedder,
  OPENAI_DEFAULT_BASE,
  QWEN_DEFAULT_BASE,
  WorkerEmbedder,
  localModelEmbedderParams,
  defaultIndexStorePath,
  defaultBm25IndexStorePath,
  hasIgnoredDirSegment,
  type CodebaseIndexLike,
  type Embedder,
  type IndexProgress,
} from '../core/index/index.js';
import {
  maybeAutoReindex,
  AUTO_INDEX_MARKER_KEY,
  explicitEmbedDimension,
  resolveEffectiveEmbedProvider,
  reconcileExistingIndex,
} from '../core/index/auto-indexer.js';
import { probeLocalOnnx, describeLocalOnnxFallback } from '../core/index/embed-capability.js';
import { FusionSearcher, createSymbolQueryExpander, type SearchSource } from '../core/index/fusion-searcher.js';
import { GraphIndex, GraphSearchSource } from '../core/index/graph-index.js';
import {
  GraphFileSync,
  buildGraphIndex,
  reconcileGraphFromScan,
  writeGraphManifest,
} from '../core/index/graph-sync.js';
import { buildRepoMap } from '../core/index/repo-map.js';
import { scanWorkspace } from '../core/index/scanner.js';
import { defaultIndexSqlitePath, getStorageFallbackReason } from '../core/storage/sqlite-db.js';
import {
  buildInflightProgress,
  buildInflightTask,
  buildResumePrompt,
  clearInflightTask,
  inflightPromptMessage,
  readInflightTask,
  shouldPromptInflight,
  withInflightProgress,
  writeInflightTask,
  type InflightTask,
} from '../core/session/inflight.js';
import { KnowledgeIndex } from '../core/knowledge/index.js';
import { VSCodeLspBridge, type LspBridge } from '../core/lsp/index.js';
import { VSCodeProblemsBridge, type ProblemsBridge } from '../core/problems/index.js';
import { MemoryManager, MemoryStore, BuiltinMemoryProvider, enhanceWithVectorMatch, renderTaskContextSection, buildFrozenSnapshot, PrefetchEngine } from '../core/memory/index.js';
import { McpManager } from '../core/mcp/index.js';
import { writeTaskContinuity } from '../core/memory/task-continuity.js';
import {
  clearAllSedimentedSeqs,
  clearSedimentedSeq,
  flushThreadMemory,
} from '../core/collab/thread-memory.js';
// v2.3.1 · 认领「没有会话时创建的团队/线程」（否则它们在侧栏永不出现）
import { adoptOrphanCollabData, resolveCollabSessionId } from '../core/collab/session-adopt.js';
import { buildMemoryTreeBlock } from '../core/memory/explore-inject.js';
import { buildCodeHintsBlock, buildKnowledgeHintsBlock, type HintHit } from '../core/index/context-hints.js';
import { HintsCooldown } from '../core/index/hint-cooldown.js';
import { expandHits, formatExpansionBlock } from '../core/index/hit-expansion.js';
import { buildTaskPlanBlock } from '../core/prompts/task-plan.js';
import type { MemoryExtractorFn } from '../core/memory/index.js';
import { formatApprovedPlanXml, appendPlanToSystemPrompt, formatSpecXml, formatSpecTasksXml } from '../core/task/plan-injector.js';
import { SpecManager, type SpecDocument } from '../core/task/spec-manager.js';
import { createOrchestratorState, advancePhase, type OrchestratorState } from '../core/task/plan-orchestrator.js';
import { SendMessageTool } from '../core/tools/send_message.js';
import { AssignTaskTool, type AssignTaskOutcome } from '../core/tools/assign_task.js';
import { SetMemberScopeTool, type SetMemberScopeOutcome } from '../core/tools/set_member_scope.js';
import { ListAgentsTool, type ListAgentsOutcome } from '../core/tools/list_agents.js';
import { WaitAgentTool, type WaitAgentOutcome } from '../core/tools/wait_agent.js';
import { InterruptAgentTool, type InterruptAgentOutcome } from '../core/tools/interrupt_agent.js';
import {
  RequestClarificationTool,
  type RequestClarificationOutcome,
} from '../core/tools/request_clarification.js';
import { ConfirmTaskTool, type ConfirmTaskOutcome } from '../core/tools/confirm_task.js';
import {
  ReportTaskEvidenceTool,
  type ReportTaskEvidenceOutcome,
} from '../core/tools/report_task_evidence.js';
import { SubmitReviewTool, type SubmitReviewOutcome } from '../core/tools/submit_review.js';
import {
  TeamTaskListTool,
  TeamTaskGetTool,
  TeamTaskUpdateTool,
  type TeamTaskListOutcome,
  type TeamTaskGetOutcome,
  type TeamTaskUpdateOutcome,
} from '../core/tools/team_task.js';
import {
  ReportTeamBriefTool,
  type ReportTeamBriefOutcome,
} from '../core/tools/report_team_brief.js';
import { VerifyTaskTool, type VerifyTaskOutcome } from '../core/tools/verify_task.js';
import {
  RefreshMemberAgentsTool,
  type RefreshMemberAgentsOutcome,
} from '../core/tools/refresh_member_agents.js';
import {
  StartGroupReviewTool,
  type StartGroupReviewOutcome,
} from '../core/tools/start_group_review.js';
import {
  PublishReviewTasksTool,
  type PublishReviewTasksOutcome,
  type ReviewTaskDraft,
} from '../core/tools/publish_review_tasks.js';
import { GroupCreateTool } from '../core/tools/group_create.js';
import { GroupAddMemberTool } from '../core/tools/group_add_member.js';
import { GroupRenameTool } from '../core/tools/group_rename.js';
import { continuableRegistry } from '../core/subagent/index.js';
import { doesTaskNeedPlanning, type PlanDecision } from '../core/modes/decision-tree.js';
import type { PlanWrittenOutcome } from '../core/tools/create_plan.js';
import type { MemoryRecord } from '../core/memory/index.js';
import { RuleLoader, selectForPrompt } from '../core/rules/index.js';
import type { Rule } from '../core/rules/index.js';
import { SkillLoader, BUILTIN_SKILLS, SkillDedupTracker, isSkillFilePath, resolveGlobalSkillsDir } from '../core/skills/index.js';
import type { Skill } from '../core/skills/index.js';
import { AgentLoader } from '../core/agents/index.js';
import { HookManager, createDefaultManager, loadHookConfig } from '../core/hooks/index.js';
import type { HookSpec } from '../core/hooks/index.js';
import { ContextManager, TokenUsageCalibrator, estimateTokens } from '../core/context/index.js';
import { TokenCalibrationStore } from '../core/context/token-calibration-store.js';
import type { ToolApprovalGate } from '../core/tools/registry.js';
import { FileApprovalAuditSink } from '../core/tools/approval-audit.js';
import { loadApprovalPolicy, loadPolicyYaml, getDefaultPolicyPath, writeApprovalPolicy } from '../core/tools/approval-policy-loader.js';
import { DEFAULT_POLICY } from '../core/tools/approval-policy.js';
import { isEditTool, getBlockedMessage } from '../core/tools/debug-mode-gate.js';
import {
  normalizeVerificationConfig,
  type GraphIndexLike,
} from '../core/verification/index.js';
import {
  ModeManager,
  MODE_INFO,
  ALL_MODES,
  isToolAllowedInMode,
  type Mode,
  type ToolsetProfile,
} from '../core/modes/index.js';
import {
  TavilyProvider,
  BochaProvider,
  BingProvider,
  DuckDuckGoProvider,
  ApiKeyPool,
  type ISearchProvider,
  type SearchProviderId,
  type ProviderRegistry as WebSearchRegistry,
} from '../core/web/index.js';
import type { SubagentRunnerDeps, SubagentInvocation, SubagentResult } from '../core/subagent/index.js';
import { runSubagent, createSubagentRegistry } from '../core/subagent/index.js';
import { PromptBuilder, buildEnvironmentBlock, buildGitContextBlock, buildFrameworkContext, buildVlmOcrBlock, buildToolContracts, buildRetrievalQuery, defaultGitCtxRunner, type OpenTabInfo } from '../core/prompts/index.js';
import { clampImages } from '../core/image/image-clamp.js';
import { IndexFileWatcher } from '../core/index/watcher.js';
import { setIndexStatusBar } from '../ui/index-status-bar.js';
import { coalesceTaskEvents } from './task-event-coalescer.js';
import {
  CheckpointCoordinator,
  CheckpointStore,
  TRACKED_WRITE_TOOLS,
  type CheckpointMeta,
  type RevertResult,
} from '../core/checkpoints/index.js';
import { SqliteCheckpointStore } from '../core/storage/sqlite-checkpoint-store.js';
import { getLogger } from '../infra/logger.js';
import { perfProbe } from '../infra/perf-probe.js';
import { getNickname as readNickname, updateNickname } from '../infra/nickname.js';
import { isFirstRun as checkFirstRun, ONBOARDING_COMPLETED_KEY } from '../infra/onboarding.js';
import { getLocale as readI18nLocale } from '../infra/i18n.js';
import { AgentError, toAgentError, ErrorCodes, classifyErrorCode, FAILOVER_STRATEGY, type FailoverReason } from '../core/errors/index.js';
import { InlineEditHistory } from '../core/inline-edit/history.js';
import { getPrimaryRootPath } from '../core/workspace/roots.js';

const log = getLogger('webview.panel');

const VIEW_TYPE = 'devSeeker.chat';
const PREFERRED_PROVIDER_KEY = 'devSeeker.preferredProvider.v1';
/** context_overflow 同级压缩重试上限（防止压缩后仍溢出时无限递归重跑） */
const MAX_CONTEXT_OVERFLOW_RETRIES = 2;
// W7d3 · 记录上次 reindex 扫到的文件数（用于黄条识别"空工作区"）
const LAST_REINDEX_FILES_SCANNED_KEY = 'devSeeker.index.lastFilesScanned.v1';
// W7e4 · todo 列表持久化（workspaceState 天然绑定工作区，切换自动隔离）
const TODO_LIST_KEY = 'devSeeker.todoList.v1';
// B-P1-13 · M10.1 首轮标记：workspace_tree 仅在会话首轮注入，避免循环占用 token。
const HAS_EMITTED_WORKSPACE_TREE_KEY = 'devSeeker.hasEmittedWorkspaceTree.v1';

// P3 接线补全 · 参与索引监听的扩展名集合（源码 + 配置文件 + 文档）：
// fsWatcher 增量监听与 graph 全量构建共用同一判定
const CODE_INDEX_EXTS = new Set([
  '.ts','.tsx','.js','.jsx','.mjs','.cjs','.py','.go','.rs','.java',
  '.kt','.kts','.c','.h','.cpp','.hpp','.cc','.cs','.swift','.m','.mm',
  '.rb','.php','.scala','.lua','.dart',
  '.vue','.svelte','.html','.css','.scss','.less','.json','.yml','.yaml',
  '.toml','.md','.sh','.ps1',
]);

/** 判定相对路径是否属于可索引文件（扩展名白名单 + 排除噪声目录） */
function isIndexableCodeFile(relPath: string): boolean {
  const ext = relPath.slice(relPath.lastIndexOf('.')).toLowerCase();
  if (!CODE_INDEX_EXTS.has(ext)) return false;
  // 排除噪声目录（node_modules/.git/dist/out 等，与全量扫描的 DEFAULT_IGNORE_DIRS 对齐）。
  // 此前只看扩展名 → npm install 期间 node_modules/** 的 .js 变更全量进入增量索引，
  // 曾造成 embed 队列过载与 17 分钟 7944 条失败日志洪水。
  return !hasIgnoredDirSegment(relPath);
}

/**
 * 索引 watcher 错误去重器：同一错误仅记首条 + 之后每 60s 记一条汇总。
 * 故障期（如 worker 退出后）watcher 会逐文件失败，逐条 warn 会刷屏数千行。
 */
function makeDedupedWatcherErrorHandler(tag: string) {
  let lastMsg: string | undefined;
  let suppressed = 0;
  let lastLogAt = 0;
  return (err: unknown, file: string, op: 'update' | 'remove'): void => {
    const msg = String(err);
    const now = Date.now();
    if (msg !== lastMsg) {
      if (suppressed > 0) {
        log.warn({ err: lastMsg, suppressed }, `${tag} op failed (suppressed)`);
        suppressed = 0;
      }
      lastMsg = msg;
      lastLogAt = now;
      log.warn({ err: msg, file, op }, `${tag} op failed`);
      return;
    }
    suppressed++;
    if (now - lastLogAt >= 60_000) {
      log.warn({ err: msg, suppressed, sample: file }, `${tag} op failed (suppressed)`);
      suppressed = 0;
      lastLogAt = now;
    }
  };
}

// W3.6 · DEFAULT_SYSTEM_PROMPT 已迁移到 src/core/prompts/layers/identity.ts（L0 层）
// 原地拼接逻辑由 PromptBuilder 负责，下方 buildSystemPrompt() 仅做数据采集。

/**
 * FR-10.2 · 暂停期积压消息的落库前缀。
 *
 * 暂停态如果只活在内存里，宿主重启就等于用户说过的话凭空消失（且没有任何痕迹）。
 * 所以入队即写进会话、带可见前缀；继续/终止时再改写为正常消息或「已降级」。
 */
const PAUSED_QUEUE_PREFIX = '[暂停中｜未消费]';
const DEGRADED_MESSAGE_PREFIX = '[已降级｜任务已终止，该消息未被消费]';
const PAUSED_ORPHAN_PREFIX = '[已降级｜暂停已结束，该消息未被消费]';

/** 会话库保留清理 + VACUUM：24h 最多一次，面板打开后延迟执行 */
const STORAGE_MAINTENANCE_AT_KEY = 'devseeker.storageMaintenanceAt';
const STORAGE_MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STORAGE_MAINTENANCE_DELAY_MS = 30_000;
const STORAGE_MAINTENANCE_RETRY_MS = 60_000;
const STORAGE_MAINTENANCE_MAX_RETRIES = 10;

// 旧版会话 messages JSON → session_messages 归一化表的一次性后台分批迁移
const LEGACY_MESSAGES_MIGRATED_KEY = 'devseeker.legacyMessagesMigrated.v1';
const LEGACY_MIGRATION_DELAY_MS = 10_000;
const LEGACY_MIGRATION_RETRY_MS = 60_000;
const LEGACY_MIGRATION_NEXT_BATCH_MS = 1_000;
const LEGACY_MIGRATION_BATCH = 5;
const LEGACY_MIGRATION_MAX_RETRIES = 10;

/** 把一条积压输入渲染成可落库/可注入的文本（图片不随队列重放，必须显式说明） */
function queuedMessageText(item: { readonly text: string; readonly images?: readonly string[] }): string {
  const n = item.images?.length ?? 0;
  if (n === 0) return item.text;
  const note = `[暂停期间附带 ${n} 张图片：图片不会随积压队列重放，请在继续后重新发送]`;
  return item.text ? `${item.text}\n\n${note}` : note;
}

export class DualMindChatPanel {
  static current: DualMindChatPanel | undefined;
  /** 编辑器内联差异装饰 + 文件级回滚控制器（由 extension.ts 注入） */
  static inlineDiffController: import('../ui/inline-diff-decorator.js').InlineDiffController | undefined;
  /** 共享 SQLite 连接（由 extension.ts 打开后注入，避免双重加载 ~35MB WASM 内存） */
  static sharedSqliteDb: SqliteDatabaseLike | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly context: vscode.ExtensionContext;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly toolRegistry: ToolRegistry;
  private readonly router: ModelRouter;
  private readonly costTracker: CostTrackerRef;
  private readonly sessionStore: SqliteSessionStore;
  private readonly usageStore: SqliteUsageStore;
  private sqliteDb: SqliteDatabaseLike;
  /** 团队存储（惰性初始化：initDb 完成前不建实例） */
  private teamStoreInstance: TeamStore | null = null;
  /**
   * 团队流程内部强制 team 语义。
   *
   * 为什么需要：用户配置的默认 mode 可能是 qa/expert，但「审批通过后创建子智能体」
   * 必然是 team 行为；不覆盖会被 `canSpawn=false` 拦住。
   */
  private collabModeOverride: 'qa' | 'expert' | 'team' | null = null;
  /**
   * v1.6 · 收尾兜底续跑标记：每个用户轮次最多为“未读成员消息”续跑一次，
   * 防止模型反复给 Leader 发消息把任务拖成无限循环。
   */
  private mailboxResumeUsed = false;
  /** v3.2.0 · 团队任务板收口兜底只续一次，避免未验收任务无限自唤醒 */
  private teamPendingResumeUsed = false;
  /**
   * v2.1.2 · 运行中的协作模式（设计 §8.2 `collab_mode_switch`）。
   *
   * 优先级：`collabModeOverride`（团队创建等内部流程）> `runtimeCollabMode`（UI 选择）
   * > `readCollabConfig().mode`（配置默认值，恒为 'qa'）。
   *
   * 为什么必须存在：`readCollabConfig()` 是纯函数，`mode` 没有对应配置项，
   * 不补这条链路的话所有 `can()` 判定永远跑在 `qa`（只读）。
   */
  private runtimeCollabMode: 'qa' | 'expert' | 'team' | null = null;
  /** v2.1.2 · 发送频率计数器（设计 §7.3 守卫③），按 sender id 统计 60s 窗口 */
  private readonly outboundCounter = new OutboundRateCounter();
  /** v2.1.3 · 防震荡状态机（设计 §6.6） */
  private readonly antiOscillation = new AntiOscillation();
  /** v2.1.3 · 上下文预算打包（设计 §6.7）：聊天消息 → 尾部注入块 */
  private readonly contextBudgeter = new ContextBudgeter();
  /** v2.1.4 · 义务扫描上次执行时间（30s 节流，不注册定时器） */
  private lastObligationSweepAt = 0;
  /**
   * v2.1.7 · 团队进度的「上次已推送快照」（设计 §6.11）。
   *
   * 只用来喂 `shouldPublish()` 做节流与摘要变化判定；不落库。
   */
  private readonly lastProgress = new Map<string, ProgressReport>();
  /** v2.1.7 · 本轮任务是否已有 Leader 主动上报过进度 */
  private progressReportedForTask = false;
  /** v2.3.11 · startTask 已发起但 taskLoop 尚未创建（防并发起两轮） */
  private taskStarting = false;
  /**
   * v2.6 · FR-10.1 R1 · 待生效的「打断」。
   *
   * 打断的语义是**本轮结束后暂停**：正在写的文件必须写完，工作区不留半成品
   * （AC-10.1.1）。所以这里只记下要暂停的 loop，等 `onTurnEnd`（工具结果已进
   * history 的边界）再真正 abort；直接 abort 会连工具一起中断。
   */
  private pauseRequestedForLoop?: TaskLoop;
  /**
   * v2.6 · 团队成员的同文件写锁（设计 §7.2）。
   *
   * Q-8=A 串行调度下很少真正互斥，但接上后「同一轮两个成员写同一文件」
   * 会得到明确拒绝原因而不是后写覆盖前写。切会话时清空（旧会话的锁不该生效）。
   */
  private readonly writeLocks = new WriteLockTable();
  /** v3.6.4 · 任务级写作用域 reservation（团队内内存态）。 */
  private writeReservationStore?: WriteReservationStore;
  private writeReservationCrossProcessWarned = false;
  private worktreeManager?: GitWorktreeManager;
  private mergeQueue: Promise<void> = Promise.resolve();
  /**
   * v2.8.5 · 团队常驻成员运行时（按 member.id 归属）。
   *
   * 与旧「每次任务起一个子代理」不同：成员有自己的 TaskLoop 与任务队列，
   * 上下文跨任务保留；Leader 通过 `assign_task` 投递，成员完成后写回 Leader 邮箱。
   */
  private readonly memberRuntimes = new MemberRuntimeManager();
  /** v3.4.0 · 团队级测试互斥：避免多个成员同时跑 vitest/jest 拖慢/误判卡住 */
  private readonly teamTestLocks = new TeamTestLock();
  /**
   * v2.8.8 · 成员运行时签名（agentName + scope + AGENT.md mtime）。
   *
   * 运行时构造时捕获了 systemPrompt / writeScope；scope 或定义文件变化后
   * 必须销毁重建，否则改 scope / 手写 AGENT.md 永远不会生效。
   */
  private readonly memberRuntimeSignatures = new Map<string, string>();
  /** v2.8.10 · 同一成员的运行时创建去重（异常恢复与新任务可能并发触发） */
  private readonly memberRuntimePromises = new Map<string, Promise<MemberRuntime>>();
  /** v2.8.10 · 成员上下文最近落盘时间（节流，避免每个安全点都写库） */
  private readonly memberContextSavedAt = new Map<string, number>();
  /**
   * v3.1.0 · 成员澄清等待：memberId -> 结束函数。
   * 成员调用 request_clarification 后暂停；Leader 用 send_message 答复时唤醒。
   */
  private readonly pendingClarifications = new Map<
    string,
    { readonly finish: (answer?: string, timedOut?: boolean, aborted?: boolean) => void }
  >();
  /**
   * v3.9.3 · Leader 直接成功写入的文件与时间（按 session）。
   * verify_task 用它自动豁免「Leader 代改」导致的 scope=fail，避免 verify/accept 空转。
   * 仅豁免任务创建之后（row.createdAt 起）的 Leader 写入，避免同会话旧写入被无限复用。
   */
  private readonly leaderEditedPathsBySession = new Map<string, Map<string, number>>();
  /** v3.1.1 · 本次成员任务里 report_task_evidence 的失败原因，用于完成门诊断 */
  private readonly memberEvidenceErrors = new Map<string, string>();
  /** v3.4.0 · 成员 AGENT.md 过期检测结果（teamId -> 审计列表） */
  private readonly memberAgentAudits = new Map<string, MemberAgentDefinitionAudit[]>();
  /** v3.4.0 · 成员 id -> 最近一次定义审计（失败诊断/list_agents 用） */
  private readonly memberAgentAuditByAgent = new Map<string, MemberAgentDefinitionAudit>();
  /** v2.8.6 · 成员任务队列持久化（懒初始化；sqlite 未就绪时跳过，不阻断派发） */
  private memberTaskStore?: MemberTaskStore;
  /** v3.5.0 · 群聊评审轮次持久化（懒初始化） */
  private reviewRoundStore?: ReviewRoundStore;
  /** v3.6.1 · 会话压缩检查点持久化（懒初始化） */
  private compactionCheckpointStore?: CompactionCheckpointStore;
  /** v3.6.2 · 追加式压缩事件（回放用，懒初始化） */
  private compactionEventStore?: CompactionEventStore;
  /** v3.6.4 · 会话 turn 事件（压缩后回放用，懒初始化） */
  private sessionEventStore?: SessionEventStore;
  /** 每个 session 已写入 session_events 的历史长度。 */
  private readonly sessionEventCursors = new Map<string, number>();
  /** v3.6.2 · 按 provider 共享的 token 校准器（跨 loop 保留）。 */
  private readonly tokenCalibrators = new Map<string, TokenUsageCalibrator>();
  /** v3.6.4 · 校准器持久化（懒初始化）。 */
  private tokenCalibrationStore?: TokenCalibrationStore;
  /** 校准写回 debounce（key = providerId::model）。 */
  private readonly tokenCalibrationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** v3.5.0 · 进行中的评审派发任务（roundId -> 后台 promise，防重复启动） */
  private readonly reviewRoundRuns = new Map<string, Promise<void>>();
  /**
   * v2.6 · 团队成员的可续跑回调（按会话归属）。
   *
   * 为什么不只用 `continuableRegistry`：它有 5 分钟窗口且是全局的 —— 团队跑久了，
   * 「成员↔成员」「用户↔成员」的消息就会因为找不到 resumer 而发不出去，
   * 这正是「成员通信只支持对方正在运行」的成因。成员在团队存续期内应始终可达。
   * 容量上限 128（每次派发都会产生新 agentId），删团队时按成员 id 清理。
   */
  private readonly memberResumers = new Map<
    string,
    {
      readonly sessionId: string;
      readonly description: string;
      readonly resume: (message: string) => Promise<{ summary: string; toolCalls: number }>;
    }
  >();
  /**
   * v2.3.11 · 本轮应由哪些 DM 窗口回写回复（决定 mirror 是否生效）。
   *
   * v2.6 · 单槽改队列并按会话归属：单槽时「先给 A 窗口发一句、再给 B 窗口发一句」
   * 会直接覆盖 A 的目标，A 永远等不到镜像回复；不带会话还会镜到别的会话去。
   */
  private pendingLeaderDmMirrors: Array<{ readonly sessionId: string; readonly threadKey: string }> = [];
  /**
   * v2.7.3 · 群聊派发的串行队列（按 threadKey）。
   *
   * `group_send` 必须立即返回（Leader 的回合不能被成员的工作卡住），
   * 但同一群的多批任务不能并发跑（会互相踩写作用域/线程顺序），所以排队串行。
   */
  private readonly groupDispatchQueues = new Map<string, Promise<void>>();
  /** v2.1.9 · 上次推送的 Leader 待处理数（-1 = 未推过），用于去重避免每轮刷 */
  private lastInboxTotal = -1;
  /**
   * v2.4.2 · 缓存写入计数。每 500 次触发一次预算 GC。
   *
   * 为什么不用定时器：契约 C6 不注册常驻定时器；写入计数是天然的事件驱动节流。
   * 只在启动 GC 的话，长期不重启的窗口永远不会做 200MB 预算淘汰。
   */
  private spillWriteCount = 0;
  private get teamStore(): TeamStore | null {
    if (!this.sqliteDb) return null;
    if (!this.teamStoreInstance) this.teamStoreInstance = new TeamStore(this.sqliteDb);
    return this.teamStoreInstance;
  }
  /** initDb() 失败后的降级标记：会话库不可用，历史/成本不落盘（P1-2 可见化） */
  private storageDegraded = false;
  /** 会话库保留清理 + VACUUM 的延迟定时器 */
  private storageMaintenanceTimer: ReturnType<typeof setTimeout> | undefined;
  private storageMaintenanceRunning = false;
  /** 旧版会话消息归一化迁移的延迟定时器 */
  private legacyMessageMigrationTimer: ReturnType<typeof setTimeout> | undefined;
  private legacyMessageMigrationRunning = false;
  /** usage 热路径成本摘要推送节流（300ms 合并） */
  private costSummaryPushTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly terminalManager: VscodeTerminalManager;
  /** M7-2 · 懒建：首个 browser_* 调用才拉起受控浏览器；dispose 时回收 */
  private readonly browserControllers = new Map<string, BrowserController>();

  private taskLoop: TaskLoop | null = null;
  /**
   * M5-C1 · 事件节流器实例（每轮新建，旧实例必须 dispose，否则定时器与缓冲在长会话里累积）
   */
  private eventCoalescer: { dispose(): void } | null = null;
  /**
   * P0-8 · 启动窗口期收到的 abort 预约。
   * 从 send_user_input 到 `this.taskLoop = loop` 之间有大量 await（构建 prompt、
   * 加载 hook/policy、Vision SubAgent 等），此期间 taskLoop 为 null，
   * `this.taskLoop?.abort()` 是空操作 —— 第一次点击会被静默丢弃。
   * 用该标志记住请求，待 TaskLoop 就绪后立即兑现。
   */
  private pendingAbort = false;
  /**
   * v2.1 · 本任务是否还需要写「在飞任务标记」。
   *
   * `runWithProvider` 在 Provider 降级时会自己调自己（多次），而标记与
   * 早期落库都应该只做一次 —— 否则同一轮用户输入会被写多遍。
   * `startTask` 在真正发车前置 true，首次写入后立即复位。
   */
  private inflightPending = false;
  /**
   * v2.6 · 下一次写「在飞标记」时要用的**原始任务头**。
   *
   * 续跑时本轮 user 消息是 `buildResumePrompt` 生成的系统指令；若直接当任务头，连续
   * 中断几次后标记里的“原任务”会变成一串“上一次任务被中断…”，原始目标丢失。故续跑
   * 时把会话首条 user 消息盖进来。
   *
   * 放在同一个“待处理”槽里（`{originHead?}` / null）而不单独存一个字段：这样
   * `startTask` 提前返回（无 Provider / 图片过大）或下一条新消息发车时都会自然覆盖，
   * 不会把旧任务的头带到新任务上。
   */
  private pendingInflight: { readonly originHead?: string } | null = null;
  /**
   * v2.6 · 轮级落库的串行化状态（中断恢复）。
   *
   * `onTurnEnd` 是同步回调，而 `saveSession` 是 async：直接用 async 写会在
   * 多轮并发时互相覆盖（后完成的旧快照会把新快照盖回去）。所以这里用
   * “dirty + 单飞行”模式：同一时刻最多一个写者，写期间又来的轮次合并成
   * 一次补写，保证最后落库的一定是最新快照。
   *
   * 不做时间节流：sql.js 落盘确实贵（整库 export + 同步写文件），但节流会让
   * 「中断最多丢一轮」的承诺不成立——节流窗口内完成的轮次既没进 DB，progress
   * 却已经跳到后面，崩溃后两者对不上。宁可每轮付一次写盘，也不接受丢进度。
   */
  private turnPersistRunning = false;
  private turnPersistDirty = false;
  /** v2.6 · 本轮次待写的 loop（补写时必须用它，不能沿用闭包里捕获的旧 loop） */
  private turnPersistPendingLoop?: TaskLoop;
  /**
   * v2.6 · 一次逻辑任务的稳定身份（会话 + 任务 id），绑在 loop 上。
   *
   * 为什么不在面板上放单字段：旧任务的收尾是异步的，读到时字段可能已被新任务的
   * `startTask` 覆盖 —— 那就会把旧任务的快照写进新会话。
   * 为什么还要 taskId：Provider 降级会重建 loop（taskId 随之变化），但"在飞标记"
   * 属于整个逻辑任务，必须用同一个 id 才能既不误删、也不漏清。
   */
  private readonly loopIdentities = new WeakMap<
    TaskLoop,
    { readonly sessionId: string; readonly taskId: string }
  >();
  /** v2.6 · `startTask` 留给下一个 `runWithProvider` 的任务身份 */
  private pendingIdentity?: { readonly sessionId: string; readonly taskId: string };
  /**
   * M5-O1 · 启动窗口期内已注入的代码检索提示次数。
   *
   * codeHints 由 Panel 在构建 system prompt 时生成，而那一步早于
   * `this.taskLoop = loop`，直接调 `this.taskLoop?.noteCodeHintsHit()` 会落空。
   * 先记在这里，loop 就绪后一次性补记到本次运行的 metrics。
   */
  private pendingCodeHintsHits = 0;
  /** 当前 session：未开始时 undefined；第一次 send 时创建 */
  private currentSession: StoredSession | undefined;
  /** 暂停上下文：暂停时保存，继续时消费 */
  private pausedContext: {
    userInput: string;
    priorMessages: Message[];
    providerId: string;
    modelOverride?: string;
    /** v2.6 · 被暂停任务的原始任务头（续跑时写入在飞标记用，避免写成「[用户暂停后继续]」） */
    originHead?: string;
    /**
     * FR-10.2 R3 · 暂停期间积压的用户输入。
     *
     * 暂停态下不再发车（否则等于把“暂停”变成了“换一条消息继续跑”），
     * 消息只入队；继续时按序并进历史并由下一轮消费（R1），终止时统一标记已降级（R2）。
     */
    queue: Array<{ readonly text: string; readonly images?: readonly string[] }>;
  } | null = null;
  /** B-P1-10 · 选区右键「Ask」积累的待注入片段；每次 buildSystemPrompt 读出后由调用方决定是否清空 */
  private pendingSelectedCodes: Array<{
    filePath: string;
    startLine: number;
    endLine: number;
    text: string;
  }> = [];
  /** B-P1-11 · 外部命令预先收集的 git 上下文块（已格式化） */
  private pendingGitContext: string | undefined;
  /** P1-4 · 最近一次 debug 探测（T6）判定的证据分档；非 debug 场景为 undefined */
  private debugTier: DebugTier | undefined;
  /** P1-4 · debugTier 是否来自最近一轮探测：仅在下一次注入时有效，消费/跨轮/手动切模式后失效 */
  private debugTierFresh = false;
  /** P0-3 · debug 信号命中轮预注入标记：buildSystemPrompt 消费一次后清除 */
  private debugCollectPending = false;
  /** P2-7 · 会话级语义探测节流：同一会话最多触发一次 detectDebugNeedSemantic */
  private semanticDebugProbeDone = false;
  /** 当前任务所用 provider（Router 选出） */
  private activeProviderId: ProviderId | undefined;
  /** 代码库语义索引（懒加载） */
  private codebaseIndex: CodebaseIndexLike | undefined;
  private codebaseIndexPromise: Promise<CodebaseIndexLike> | undefined;
  /** W14.1 · 私有知识库索引（懒加载；与 codebase 分库） */
  private knowledgeIndex: KnowledgeIndex | undefined;
  private knowledgeIndexPromise: Promise<KnowledgeIndex> | undefined;
  /** M8-1 · BM25 词法融合分量（懒建；主索引为向量档时启用与 codebase 互补） */
  private hybridLexical: HybridLexicalController | undefined;
  /** Phase 2 · codeHints 检索失败冷却，避免 embedding 故障时每轮白等 3s */
  private readonly codeHintsCooldown = new HintsCooldown();
  /** P3 补齐 · GraphIndex 实例（懒加载，与 codebase 共用同一 SQLite 文件） */
  private graphIndex: GraphIndex | undefined;
  private graphIndexPromise: Promise<GraphIndex> | undefined;
  /** P3 接线补全 · 图全量构建 promise（防重入；构建失败清空后后续轮可重试） */
  private graphBuildPromise: Promise<void> | undefined;
  /** P3 接线补全 · 首次初始化失败后置位：graph 源本会话禁用，避免每次搜索重试打开数据库 */
  private graphIndexFailed = false;
  /** P3 接线补全 · 首次全量构建尝试后置位：空图/失败只尝试一次，避免每次搜索触发全库扫描 */
  private graphBuildAttempted = false;
  /** LSP 桥接器（依赖 VSCode 工作区；未打开工作区时为 undefined） */
  private lspBridge: LspBridge | undefined;
  /** Problems 桥接器（依赖 VSCode workspaceRoot；未打开工作区时为 undefined） */
  private problemsBridge: ProblemsBridge | undefined;
  /** 分类记忆管理器（懒加载） */
  private memoryManager: MemoryManager | undefined;
  /** WP-11 · MCP 生命周期管理器（.devseeker/mcp.json；支持热重载） */
  private mcpManager: McpManager | undefined;
  private mcpReloadTimer: ReturnType<typeof setTimeout> | undefined;
  /** WP-09 · 自动记忆提炼调用计数（按会话重置，用于成本上限） */
  private readonly memoryExtractionCallsBySession = new Map<string, number>();
  /** 记忆提炼的会话归属（onSessionEnd/syncTurn 异步执行时 currentSession 可能已切换） */
  private readonly extractionSessionContext = new AsyncLocalStorage<string>();
  /** 项目规则加载器（懒加载） */
  private ruleLoader: RuleLoader | undefined;
  /** 项目技能加载器（懒加载） */
  private skillLoader: SkillLoader | undefined;
  private globalSkillsWatcher: vscode.Disposable | undefined;
  /** 技能设置写入串行链：防止「失焦保存 → 立即打开目录/重载」读到旧配置 */
  private skillsConfigUpdateChain: Promise<void> = Promise.resolve();
  /** W14.4 · 项目自定义 agents 加载器（懒加载） */
  private agentLoader: AgentLoader | undefined;
  /** W9.11 · ALREADY LOADED 防抖跟踪器（60s），会话生存期内单例 */
  private readonly skillDedup = new SkillDedupTracker();
  /** Hook 管理器（懒加载；W5） */
  private hookManager: HookManager | undefined;
  /** 会话内授权过的 external 工具名（审批门记忆） */
  private readonly approvedExternalTools = new Set<string>();
  /** Checkpoint 协调器（懒加载；W5b2b） */
  private checkpointCoordinator: CheckpointCoordinator | undefined;
  /** W12.1 · prefill 单调序号，用于 Composer 区分「这是新的一次 prefill」 */
  private prefillNonceSeq = 0;
  /** W15.4c · 下次 send 时是否应用 Inline Edit 约束（一次性消费） */
  private pendingInlineEdit = false;
  /** W15.4b · Inline Edit 历史（懒初始化，依赖 context.globalState） */
  private inlineEditHistory: InlineEditHistory | undefined;
  /** Mode 管理器（W6b1） */
  private readonly modeManager = new ModeManager();
  /** P1 · Spec 工作流状态跟踪 */
  private specState: {
    orchestrator: OrchestratorState;
    feature: string;
    /** 缓存的 Spec XML（每轮刷新） */
    cachedXml: string;
  } | undefined;
  /** P1 · SpecManager 实例（懒初始化） */
  private specManager: SpecManager | undefined;
  /** Debug Mode 强制取证门禁：本轮是否有取证操作记录 */
  private debugModeEvidence = false;
  /** Tavily 多 Key 池（单例，首次搜索时创建，配置变更时重建） */
  private tavilyKeyPool: ApiKeyPool | undefined;
  /** Bocha 多 Key 池（单例，首次搜索时创建，配置变更时重建） */
  private bochaKeyPool: ApiKeyPool | undefined;
  /** 上次创建 Pool 时用的 apiKeys 配置快照（用于检测配置变更） */
  private tavilyApiKeysSnapshot = '';
  private bochaApiKeysSnapshot = '';
  /** W7b4b · ask_user_question pending：requestId → resolve/reject */
  private readonly askPending = new Map<
    string,
    {
      resolve: (r: AskUserQuestionResponse) => void;
      reject: (e: Error) => void;
      onAbort: () => void;
      signal: AbortSignal;
      /** 重放用：原始推送载荷（webview 重载后需原样重发） */
      payload: { requestId: string; questions: AskQuestionItem[] };
    }
  >();
  /** 审批内联卡片 pending：requestId → resolve */
  private readonly approvalPending = new Map<
    string,
    {
      resolve: (r: { approved: boolean; remember?: boolean; redirected?: boolean }) => void;
      toolName: string;
      /** 审批"记住"的键（聚合工具含 operation；见 tools/safety-level.ts） */
      memoryKey: string;
      command?: string;
      cwd?: string;
      /** 用户点 Stop 时解除挂起（与 askPending 同构，避免 TaskLoop 永久挂死） */
      onAbort?: () => void;
      signal?: AbortSignal;
      /** 重放用：原始推送载荷（webview 重载后需原样重发） */
      payload: ApprovalRequestPayload;
    }
  >();
  /**
   * 最近一次 startTask 构造 system prompt 时用的参数。
   * 运行期切换模式后要用同样的参数重建 prompt 交给活跃 TaskLoop。
   */
  private lastPromptContext:
    | { hasVision?: boolean; userQuery?: string; retrievalQuery?: string; modelId?: string; providerType?: string; extraConstraint?: string }
    | undefined;
  /** 用户终端：用于「终端运行」/「↪终端」，整个会话只创建一个，复用 sendText */
  // 用户终端管理已移至 VscodeTerminalManager.runCommandOnUserTerminal
  /** W7b4b · 写类工具 diff 生成：toolCallId → { relPath, before, checkpoint promise } */
  private readonly pendingDiffs = new Map<
    string,
    Array<{
      relPath: string;
      absPath: string;
      /** 工具执行前的 before 快照；undefined 表示文件不存在（create 场景） */
      before: string | undefined;
      checkpointPromise: Promise<string | undefined>;
    }>
  >();
  /** Phase3 · 已恢复 diff 的 key 集合，防止 restoreDiffsForSession 重复推送 */
  private readonly restoredDiffKeys = new Set<string>();
  /**
   * Phase3 · 恢复代数：会话切换 / 新建 / 清空历史时递增。
   * 进行中的 restoreDiffsForSession 在 await 边界后校验代数，
   * 过期即中止，避免旧会话快照混入新会话的变更清单。
   */
  private restoreGeneration = 0;
  /** Plan 模式中 plan 已就绪，用户尚未切回 Agent（UI 头部展示"切换到 Agent"按钮） */
  private planReadyForSwitch = false;

  static async createOrShow(context: vscode.ExtensionContext): Promise<void> {
    // 优先在主编辑器列（当前活动编辑器所在列）打开，而非 Beside 侧边列。
    // 用户点击侧边栏图标期望进入当前对话窗口，而非分离的侧边面板。
    const column =
      vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.Active;

    if (DualMindChatPanel.current) {
      DualMindChatPanel.current.panel.reveal(column);
      return;
    }

    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'DevSeeker', column, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out', 'webview')],
    });

    DualMindChatPanel.current = new DualMindChatPanel(panel, context);
    // v1.4.0 · sql.js 是异步初始化的（加载 WASM），在构造后异步完成 DB 初始化
    await DualMindChatPanel.current.initDb();
    // M4-B4 · D8：激活期后台预热图索引（不阻塞 UI），使首轮 <repo_map> 更可能就绪
    DualMindChatPanel.current.warmupGraphOnce();
  }

  private constructor(panel: vscode.WebviewPanel, context: vscode.ExtensionContext) {
    this.panel = panel;
    this.context = context;
    this.toolRegistry = new ToolRegistry();
    const sandboxCfg = vscode.workspace.getConfiguration('devSeeker');
    this.terminalManager = new VscodeTerminalManager({
      onFallback: (reason) => {
        this.taskLoop?.noteTerminalFallback();
        log.info({ reason }, 'terminal shell integration fallback to child_process');
      },
      // WP-10 · OS 级沙箱配置（默认 auto：有后端启用，无后端回退）
      sandboxMode: sandboxCfg.get<'off' | 'auto' | 'enforce'>('sandbox.mode', 'auto'),
      sandboxAllowNetwork: sandboxCfg.get<boolean>('sandbox.allowNetwork', false),
    });
    // 图片 PDF（扫描件）视觉识别：注入运行时解析的 Runner（provider 与配置每次调用时解析，设置变更即时生效）
    this.toolRegistry.register(
      new ReadFileTool({
        getVisionOcr: () =>
          createVisionOcrRunner({
            getProvider: () => getProviderRegistry().getDefaultProvider('vllm'),
            getConfig: () => {
              const cfg = vscode.workspace.getConfiguration('devSeeker');
              return {
                enabled: cfg.get<boolean>('pdf.visionOcr.enabled', true),
                scale: cfg.get<number>('pdf.visionOcr.scale', 1.5),
                quality: cfg.get<number>('pdf.visionOcr.quality', 80),
                maxPages: cfg.get<number>('pdf.visionOcr.maxPages', 0),
              };
            },
          }),
      }),
    );
    // PDF 版面保留翻译（英文→中文）：provider/字体/配置每次调用时解析
    this.toolRegistry.register(
      new TranslatePdfTool({
        getTranslator: () =>
          createPdfTranslator({
            getProvider: () =>
              getProviderRegistry().getDefaultProvider('llm') ??
              getProviderRegistry().getDefaultProvider('vllm'),
            resolveFontPath: () => {
              const cfg = vscode.workspace.getConfiguration('devSeeker');
              const custom = (cfg.get<string>('pdf.translate.fontPath', '') || '').trim();
              if (custom) return custom;
              return vscode.Uri.joinPath(
                this.context.extensionUri,
                'fonts',
                'NotoSansSC-Regular.ttf',
              ).fsPath;
            },
            getConfig: () => {
              const cfg = vscode.workspace.getConfiguration('devSeeker');
              return {
                segmentsPerRequest: cfg.get<number>('pdf.translate.segmentsPerRequest', 12),
              };
            },
          }),
      }),
    );
    this.toolRegistry.register(new ListDirTool());
    this.toolRegistry.register(new WriteFileTool());
    this.toolRegistry.register(new ApplyPatchTool());
    this.toolRegistry.register(new AppendFileTool());
    this.toolRegistry.register(new DeleteFileTool());
    this.toolRegistry.register(new SearchReplaceTool());
    {
      const sandboxRoot = getPrimaryRootPath();
      this.toolRegistry.register(
        new BashTool({
          terminalManager: this.terminalManager,
          // 沙箱升级（required_permissions='all'）必须经过用户明确确认；
          // 旧实现从未注入此 gate，模型收到“审批门未配置”后还会反复重试。
          sandboxGate: async ({ command, commandNames, cwd }) => {
            const choice = await vscode.window.showWarningMessage(
              'DevSeeker 请求在沙箱外执行命令',
              {
                modal: true,
                detail: `命令：${command}\n${cwd ? `cwd：${cwd}\n` : ''}${commandNames.length ? `命令名：${commandNames.join(', ')}` : ''}`,
              },
              '允许一次',
            );
            return choice === '允许一次'
              ? { approved: true }
              : { approved: false, reason: '用户拒绝沙箱升级' };
          },
          ...(sandboxRoot ? { sandboxAudit: new FileSandboxAuditSink(sandboxRoot) } : {}),
        }),
      );
    }
    this.toolRegistry.register(
      new GetTerminalOutputTool({ terminalManager: this.terminalManager }),
    );
    // M7-2 · 真实浏览器工具链（external 安全级，纳入审批门）。懒建 controller，
    // 首个 browser_* 调用才拉起本机 headless 浏览器；探测不到则由工具回 capability-missing。
    for (const tool of createBrowserTools((agentId) => this.getBrowserController(agentId))) {
      this.toolRegistry.register(tool);
    }
    // search_codebase 工具注入闭包，以便动态获取当前索引
    // P3 · 融合搜索：优先走 FusionSearcher，降级到单路语义搜索
    // T1 · 提升为实例字段：search_codebase 工具与 <code_hints> 注入共用同一实例
    this.fusionSearcher = new FusionSearcher({
      // WP-07 · 确定性符号查询扩展：仅当查询含显式代码标识符时追加一个短查询变体
      queryExpander: createSymbolQueryExpander(),
      // 向量/图命中不持久化 text：在 rerank 前读盘补全，避免关键词重排只看路径
      hydrateText: async (hits) => {
        const root = getPrimaryRootPath();
        if (!root) return hits;
        return Promise.all(hits.map(async (h) => {
          if (h.text && h.text.length > 80) return h;
          try {
            const text = await readHintText(path.join(root, h.filePath), h.startLine, h.endLine);
            return text ? { ...h, text } : h;
          } catch {
            return h;
          }
        }));
      },
    });
    // 注册 codebase 搜索源（语义向量）
    this.fusionSearcher.registerSource({
      name: 'codebase',
      search: async (query, topK) => {
        const idx = this.codebaseIndex;
        if (!idx || idx.size() === 0) return [];
        try { return await idx.search(query, topK); } catch { return []; }
      },
      size: () => this.codebaseIndex?.size() ?? 0,
    });
    // P3 补齐 · 注册 graph 搜索源（代码调用关系图）
    this.fusionSearcher.registerSource({
      name: 'graph',
      search: async (query, topK) => {
        const gIdx = await this.getGraphIndex();
        if (!gIdx || gIdx.size() === 0) return [];
        try {
          const src = new GraphSearchSource(gIdx);
          return await src.search(query, topK);
        } catch { return []; }
      },
      size: () => this.graphIndex?.size() ?? 0,
    });
    // P3 补齐 · 注册 knowledge 搜索源（私有知识库 BM25）
    this.fusionSearcher.registerSource({
      name: 'knowledge',
      search: async (query, topK) => {
        try {
          const kIdx = await this.getKnowledgeIndex();
          if (!kIdx || kIdx.size() === 0) return [];
          return await kIdx.search(query, topK);
        } catch { return []; }
      },
      size: () => this.knowledgeIndex?.size() ?? 0,
    });
    // M8-1 · 注册 bm25 词法融合源：主索引为向量档时，独立 BM25 索引与 codebase
    // 语义路互补（精确标识符/符号名召回 + 语义漂移兜底）；主索引已是 bm25（无向量档）
    // 时让路（size=0），避免与 codebase 源重复命中、重复计入 RRF。
    this.hybridLexical = new HybridLexicalController({
      isVectorPrimary: () => this.isVectorEmbedPrimary(),
      buildIndex: () => this.buildHybridLexicalIndex(),
      reconcileIndex: async (idx) => {
        const root = getPrimaryRootPath();
        if (!root) return 'skipped';
        return await reconcileExistingIndex(idx, root, log);
      },
    });
    this.fusionSearcher.registerSource(this.hybridLexical.asSource());
    this.toolRegistry.register(
      new SearchCodebaseTool({
        getIndex: () => this.codebaseIndex,
        getFusionSearcher: () =>
          this.fusionSearcher && this.fusionSearcher.getReadySourceCount() > 0
            ? this.fusionSearcher
            : undefined,
      }),
    );
    // T2 · get_repo_map 工具：代码骨架地图（P2 图索引 → Repo Map 渲染器）
    this.toolRegistry.register(
      new GetRepoMapTool({
        getGraphIndex: () => this.getGraphIndex(),
      }),
    );
    // M7-5 · security_scan 工具：本地只读安全扫描（密钥/静态提示/依赖 CVE），交接前置
    this.toolRegistry.register(new SecurityScanTool());
    // W14.2 · search_knowledge 工具：懒加载私有知识库（.devseeker/knowledge/**/*.md）
    this.toolRegistry.register(
      new SearchKnowledgeTool({
        getIndex: () => this.getKnowledgeIndex(),
      }),
    );
    // LSP 工具：懒获取 bridge（打开工作区时才可用）
    const getLspBridge = () => this.getLspBridge();
    this.toolRegistry.register(new GoToDefinitionTool({ getBridge: getLspBridge }));
    this.toolRegistry.register(new FindReferencesTool({ getBridge: getLspBridge }));
    this.toolRegistry.register(new DocumentSymbolTool({ getBridge: getLspBridge }));
    this.toolRegistry.register(new WorkspaceSymbolTool({ getBridge: getLspBridge }));
    // W7e3 · LSP 高级操作：implementation + call hierarchy
    this.toolRegistry.register(new GoToImplementationTool({ getBridge: getLspBridge }));
    this.toolRegistry.register(new CallHierarchyTool({ getBridge: getLspBridge }));
    // B-P2-5 · 聚合 lsp 入口（分发到以上 6 个内部实现）
    this.toolRegistry.register(new LspTool({ getBridge: getLspBridge }));
    // S1 · trace_error 高层错误追溯工具（Debug Mode 优化；P0-2 附带诊断节）
    // getProblemsBridge 需在 GetProblemsTool 注册前准备，供两者共用
    const getProblemsBridge = () => this.getProblemsBridge();
    this.toolRegistry.register(new TraceErrorTool({ getBridge: getLspBridge, getProblemsBridge }));
    // D5 · grep_code 工具：精确文本搜索（开箱即用，不需 LSP/索引）
    this.toolRegistry.register(new GrepCodeTool());
    // Problems 工具（W7e1）：懒获取 bridge（打开工作区时才可用）
    this.toolRegistry.register(new GetProblemsTool({ getBridge: getProblemsBridge }));
    // 分类记忆工具：懒获取 manager（Phase 5 Phase A Step 3）
    const getMemoryManager = () => this.getMemoryManager() as any;
    this.toolRegistry.register(new UpdateMemoryTool({ getStore: getMemoryManager }));
    // Phase 5 Phase B · 新 memory 工具（替代 update_memory）
    this.toolRegistry.register(new MemoryTool({ getStore: getMemoryManager }));
    const getEmbedder = () => this.getCachedEmbedder();
    this.toolRegistry.register(new SearchMemoryTool({ getStore: getMemoryManager, getEmbedder }));
    // 项目规则工具：懒获取 loader
    const getRuleLoader = () => this.getRuleLoader();
    this.toolRegistry.register(new FetchRulesTool({ getLoader: getRuleLoader }));
    // 项目技能工具：懒获取 loader
    const getSkillLoader = () => this.getSkillLoader();
    this.toolRegistry.register(new SkillTool({ getLoader: getSkillLoader, dedup: this.skillDedup }));
    // W14.3 · create_skill：把对话沉淀为 .devseeker/skills/<slug>/SKILL.md
    this.toolRegistry.register(
      new CreateSkillTool({
        getWorkspaceRoot: () => getPrimaryRootPath(),
        // 用户级目录（默认 ~/.devseeker/skills，可被 skills.globalDir 覆盖）——scope="global" 时落盘于此
        getGlobalSkillsRoot: () => this.globalSkillsRoot(),
        // 默认落盘范围由设置控制：auto（默认）跟随 enableGlobal，用户级目录可用即 global
        getDefaultScope: () => this.resolveSkillsDefaultScope(),
        onSkillCreated: (_absPath, _slug) => {
          // 刷新 SkillLoader 缓存，使下一次 skill 调用命中新创建的 skill
          this.skillLoader?.invalidate();
          void this.pushSkillList();
        },
      }),
    );
    // W14.4 · create_agent：把对话沉淀为 .devseeker/agents/<slug>/AGENT.md
    this.toolRegistry.register(
      new CreateAgentTool({
        getWorkspaceRoot: () => getPrimaryRootPath(),
        onAgentCreated: (_absPath, _slug) => {
          // 刷新 AgentLoader 缓存，使下一次 Agent 调用命中新创建的 agent
          this.agentLoader?.invalidate();
        },
      }),
    );
    // switch_mode 工具（W6b1）：请求切到 Plan 模式，用户批准后才生效
    this.toolRegistry.register(
      new SwitchModeTool({
        requestApproval: async ({ targetMode, explanation }) =>
          this.approveSwitchMode(targetMode, explanation),
        // 协作模式（qa 除外）下 Plan 可直接切回 agent；plan 内 target 限 agent
        getCurrentMode: () => this.modeManager.getCurrent(),
      }),
    );
    // create_plan 工具（W6b2）：Plan 模式下产出计划文档
    this.toolRegistry.register(
      new CreatePlanTool({
        getWorkspaceRoot: () => getPrimaryRootPath(),
        getPlanDoc: () => this.modeManager.snapshot().planDoc,
        onPlanWritten: (absPath) => this.onPlanWritten(absPath),
      }),
    );
    // update_plan 工具（Phase 5 Phase A）：更新 plan 步骤状态
    this.toolRegistry.register(
      new UpdatePlanTool({
        getWorkspaceRoot: () => getPrimaryRootPath(),
      }),
    );
    // W6b3 联网工具：search_web / fetch_content / read_url
    //   ProviderRegistry 每次调用从最新 config 读 key，配置变更无需重启
    const getWebSearchRegistry = (): WebSearchRegistry => this.buildWebSearchRegistry();
    const getFetchDeps = () => this.buildFetchContentDeps();
    this.toolRegistry.register(new SearchWebTool({ getRegistry: getWebSearchRegistry }));
    this.toolRegistry.register(new FetchContentTool(getFetchDeps()));
    this.toolRegistry.register(new ReadUrlTool(getFetchDeps()));

    // W11.4 · run_preview：将本机 dev server URL 转给 webview，由用户点按钮打开
    this.toolRegistry.register(
      new RunPreviewTool({
        sink: (req) => this.pushPreviewRequest(req),
        requireLocalhost: true,
      }),
    );

    // W11.8 · Git 只读工具（status/diff/log）
    this.toolRegistry.register(new GitStatusTool());
    this.toolRegistry.register(new GitDiffTool());
    this.toolRegistry.register(new GitLogTool());

    // W6b4 Agent 工具：派生子代理（Browser/Research/Guide/Verify + 用户自定义）
    //   每次执行动态取当前 Provider 与 toolRegistry；子代理白名单不含 Agent → 天然防嵌套
    //   W14.4 · getRegistry 注入内置+自定义合成 registry
    this.toolRegistry.register(
      new AgentTool({
        getRunnerDeps: (): SubagentRunnerDeps => {
          const deps = this.buildSubagentRunnerDeps();
          // 协作开关关闭时不传 ctx —— `isDelegateBlockedFor` 完全走旧逻辑（契约 C2）
          const cfg = readCollabConfig();
          if (!cfg.enabled) return deps;
          return {
            ...deps,
            delegateContext: {
              mode: this.effectiveCollabMode(),
              // v2.1.2 · 这份 ctx 是给**子代理**过滤工具用的（runner.ts 调它）。
              // 之前写 role='main' + depth=0，等于把每个子代理都当成 Leader：
              // 在 team 模式期间它们会被放行 create_agent / group_create（可递归派生）。
              // 改成 worker + depth=1：send_message 仍可用（FR-4），但派生/建群被拦。
              role: 'worker',
              depth: 1,
              maxDepth: MAX_DELEGATION_DEPTH,
            },
          };
        },
        getRegistry: () => this.getSubagentRegistry(),
        // v2.1 · 子代理真正开跑时拿到稳定 agentId →
        // ① 把团队成员从 pending 回写成真实 id（否则组织架构树永远停在「计划中」）；
        // ② 登记为「可继续」，否则 `send_message` 发给团队成员会报「未找到子代理」。
        onSpawned: ({ agentId, description, resume }) => {
          if (!readCollabConfig().enabled) return;
          this.claimPendingMember(agentId, description);
          continuableRegistry.register(agentId, resume, description, false);
          // v2.6 · 另存一份会话内的成员续跑表（不随 5 分钟窗口过期）
          const sid = this.currentSession?.id;
          if (sid) {
            this.memberResumers.set(agentId, { sessionId: sid, description, resume });
            // 每次派发都生成新 agentId，长会话里会无界增长：超上限时淘汰最旧的
            while (this.memberResumers.size > 128) {
              const oldest = this.memberResumers.keys().next().value;
              if (!oldest) break;
              this.memberResumers.delete(oldest);
            }
          }
        },
        // v2.1.2 · 数量守卫（FR-12.2 / §7.5.3）：超 maxSubAgents 拒派
        // v2.6 · 必须透传 subagentType：丢参数会让「专家模式拒绝 Implement」
        // 与「暂停成员不得派发」两道闸都拿不到目标类型，等于永不生效。
        guardSpawn: (info) => this.guardCollabSpawn(info),
        // v1.6 · 成员受限写：按 subagentType / description 反查该成员的作用域
        resolveWriteScope: (info) => this.resolveMemberWriteScope(info),
        // v2.6 · 团队成员标记：读面 deny-list + 同文件写锁（只读成员同样适用）
        isTeamMember: (info) => this.resolveTeamMemberRecord(info) !== undefined,
      }),
    );

    // ★ GroupCreateTool（FR-3.4）：Leader 可建群
    this.toolRegistry.register(
      new GroupCreateTool({
        onCreateGroup: ({ name, memberIds }) => this.createGroup(name, memberIds),
      }),
    );

    // ★ GroupAddMemberTool（AC-3.4.3）：往已有群加人
    this.toolRegistry.register(
      new GroupAddMemberTool({
        onAddMembers: ({ groupId, memberIds }) => this.addGroupMembers(groupId, memberIds),
      }),
    );

    // ★ GroupRenameTool（AC-3.4.2）：群改名，threadKey 不变
    this.toolRegistry.register(
      new GroupRenameTool({
        onRenameGroup: ({ groupId, newName }) => this.renameGroup(groupId, newName),
      }),
    );

    // Phase 5 Phase D · SendMessageTool：与子代理继续通信
    this.toolRegistry.register(
      new SendMessageTool({
        findRunningAgent: (agentId, fromAgentId) => {
          // v2.8.5 · 常驻成员优先：运行中注入（下一轮生效）；空闲则作为新任务执行并等待。
          // 允许 Leader 用成员名/角色寻址（Chat 窗口与 assign_task 都用名字更自然）。
          const fromIsLeader = !fromAgentId
            || fromAgentId === 'leader'
            || fromAgentId === 'main';
          let runtime = this.memberRuntimes.get(agentId);
          if (!runtime) {
            const team = this.teamStore
              ?.list(this.currentSession?.id ?? 'default')
              .find((t) => (t.members ?? []).length > 0 && t.phase === 'executing');
            const hit = team?.members?.find(
              (m) => m.name === agentId || m.role === agentId,
            );
            if (hit) runtime = this.memberRuntimes.get(hit.id);
          }
          if (runtime) {
            return {
              description: runtime.displayName,
              agentId: runtime.agentId,
              resume: async (msg: string) => {
                if (runtime.snapshot().state === 'running') {
                  if (this.resolvePendingClarification(runtime.agentId, msg)) {
                    return { summary: '已答复成员澄清，成员将继续执行。', toolCalls: 0 };
                  }
                  if (runtime.steer(msg)) {
                    return { summary: '已注入当前任务（下一个轮边界生效）。', toolCalls: 0 };
                  }
                }
                const task: MemberTask = {
                  id: `mmsg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  prompt: fromIsLeader
                    ? `[Leader 消息] ${msg}`
                    : `[同伴咨询 · 来自 ${fromAgentId ?? 'member'}] ${msg}`,
                  kind: 'message',
                  createdAt: Date.now(),
                  delivery: 'caller',
                  // v3.2.0 · 成员私聊空闲同伴只允许只读咨询，避免绕过任务板直接改代码。
                  ...(!fromIsLeader
                    ? { meta: { readOnly: true, origin: 'peer-message', from: fromAgentId ?? 'member' } }
                    : {}),
                };
                const sid = this.currentSession?.id ?? 'default';
                const team = this.teamStore
                  ?.list(sid)
                  .find((t) => (t.members ?? []).some((m) => m.id === runtime.agentId));
                if (team) {
                  const persisted = this.persistMemberTask({
                    task,
                    sessionId: sid,
                    teamId: team.teamId,
                    agentId: runtime.agentId,
                    memberName: runtime.displayName,
                    ...(task.meta ? { meta: task.meta } : {}),
                  });
                  if (!persisted.ok) {
                    throw new Error(persisted.message ?? '成员任务登记失败');
                  }
                }
                const r = await runtime.submitAndWait(task);
                if (r.needsClarification) {
                  return { summary: r.error ?? '成员需要澄清并已暂停，请等待其问题后答复。', toolCalls: 0 };
                }
                return {
                  summary: r.ok ? r.summary || '（成员未返回摘要）' : `成员执行失败：${r.error ?? '未知错误'}`,
                  toolCalls: 0,
                };
              },
            };
          }
          const entry = this.findMemberResumer(agentId);
          if (entry) {
            return { resume: entry.resume, description: entry.description };
          }
          // ★ 主子通道：子 agent 向主 agent 发消息（FR-2.5 / AC-2.6）
          //
          // 为什么必须在这里：`continuableRegistry` 只登记子代理，
          // 主 agent 不在里面 —— 不补这个分支，子 agent 发给 leader 会直接
          // 报「未找到可继续子代理」，请示链路完全断掉。
          //
          // v2.1.3 · 投递方式改为**邮箱 + SP-1**（设计 §6.2/§6.3）：
          // 消息由 `onMessageSent` 写入 `mailboxes`，主 loop 在下一个轮边界
          // 由安全点消费。不再直接 `steerUser`，否则同一条消息会被投两次。
          if (agentId === 'leader' || agentId === 'main' || agentId === '主智能体') {
            return {
              description: '主智能体',
              resume: async () => ({
                summary: '已投递到主智能体邮箱，将在下一个轮边界处理',
                toolCalls: 0,
              }),
            };
          }
          return undefined;
        },
        // v2.1.6 · 已删除 `registerContinuableAgent` / `unregisterContinuableAgent`：
        // 真正的注册与 agentId 回写都发生在 `AgentTool.onSpawned`
        // （那两个回调全仓零调用点，留着只会让人误以为还有第二条链路）。
        // v2.1.2 · 发送守卫（设计 §7.3）：频率 / 长度 / 作用域 / 子直连用户
        guardSend: ({ from, to, message }) => this.guardCollabSend(from, to, message),
        // 消息落库（P5）：把 agent 间对话写进 ThreadStore，侧栏窗口才有数据源。
        // 协作关闭时不写（开关关闭直接返回）。
        onMessageSent: ({ from, to, message }): boolean | void => {
          if (!readCollabConfig().enabled) return;
          const db = this.sqliteDb;
          if (!db) return;

          const sessionId = this.currentSession?.id ?? 'default';
          // v2.3.8 · 群聊：to = `group--<gid>`，写入群线程并扇出到全部成员
          // v2.3.9 · 返回 false = 群不存在/已归档（工具层据此报错，不再谎报成功）
          if (to.startsWith('group--')) {
            const now = Date.now();
            const threads = new ThreadStore(db);
            const thread = threads.getThread(to);
            if (!thread || thread.archived) return false;

            const senderIsLeader = from === 'leader' || from === 'main';
            const team = this.teamStore?.list(sessionId).find(
              (t) => (t.members ?? []).some((mm) => thread.participants.some((p) => p.id === mm.id)),
            );
            const senderName = senderIsLeader
              ? (team?.name ?? from)
              : ((team?.members ?? []).find((mm) => mm.id === from)?.name ?? from);

            // @ 提及：与私聊一致，要建回复义务（FR-4.1/4.2）
            const mentions = [...message.matchAll(/@([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*)/g)]
              .map((m) => m[1])
              .filter((n): n is string => !!n);
            const messageId = `msg-g-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`;

            threads.appendMessage({
              threadKey: to,
              messageId,
              ts: now,
              sender: {
                id: from,
                name: senderName,
                type: 'agent',
                role: senderIsLeader ? 'main' : 'worker',
              },
              // 成员邮箱只由主 loop 消费，此处不写 recipient 行（避免永不结算的死行）
              recipientIds: [],
              kind: 'text',
              content: { text: message, ...(mentions.length > 0 ? { mentions } : {}) },
              delivery: { priority: 'P2', requiresReply: mentions.length > 0 },
            });

            // v3.5.0 · 评审轮次进行中：群消息只记为评审 comment，
            // 不单独唤醒 Leader、不触发普通群任务派发（汇总只在轮次完成时发一次）。
            const activeReview = this.getReviewRoundStore()?.listActiveByThread(to)[0];
            if (activeReview) {
              this.recordReviewComment(activeReview.roundId, from, senderName, message);
              // 评审中的队友 @ 讨论：只投邮箱给非参与者，不唤醒 Leader、不额外派发任务
              if (!senderIsLeader && mentions.length > 0) {
                const participantIds = new Set(activeReview.participants.map((p) => p.id));
                const mailbox = new Mailbox(db, true);
                for (const name of mentions) {
                  const rec = (team?.members ?? []).find((m) => m.name === name);
                  if (!rec || rec.id === from || participantIds.has(rec.id)) continue;
                  mailbox.enqueue({
                    agentId: rec.id,
                    messageId,
                    threadKey: to,
                    priority: 'P2',
                    queuedAt: now,
                  });
                }
              }
              this.pushThreads(sessionId);
              this.handleGetThreadMessages(to);
              return true;
            }

            // v2.3.11 · 群聊不建 @ 义务（成员邮箱只按显式 @ 投递，避免全员广播）。
            // v3.1.0 · 成员在群里 @ 的队友会收到一条 P2 邮箱消息，用于按域评审。
            this.pushThreads(sessionId);
            // v2.7.3 · 群聊派发：Leader 在群里发任务 → 串行唤醒群内成员执行，
            // 成员回报写回同一群窗口；群任务跑完后回执 Leader（邮箱 + 空闲唤醒）。
            // 成员在群里发言：只通知 Leader（不扇出给其他成员，避免群内互刷）。
            if (senderIsLeader) {
              this.scheduleGroupDispatch(sessionId, to, message, messageId);
            } else {
              this.enqueueLeaderSteering(
                sessionId,
                to,
                messageId,
                `群聊消息（来自 ${senderName}）：${message}`,
                now,
              );
              this.wakeLeaderIfIdle('群聊窗口有新消息，请查看并处理。');
              // v3.1.0 · 成员按域评审：被 @ 的队友也能收到群消息（不广播全员）。
              if (mentions.length > 0) {
                const team = this.teamStore?.list(sessionId).find(
                  (t) => (t.members ?? []).some((m) => mentions.includes(m.name)),
                );
                const mailbox = new Mailbox(db, true);
                for (const name of mentions) {
                  const rec = (team?.members ?? []).find((m) => m.name === name);
                  if (!rec || rec.id === from) continue;
                  mailbox.enqueue({
                    agentId: rec.id,
                    messageId,
                    threadKey: to,
                    priority: 'P2',
                    queuedAt: now,
                  });
                }
              }
            }
            return true;
          }

          // v2.1.3 · 真实发送者（主 loop = leader，子代理 = agent-<hex>）
          const senderId = from;
          const senderIsLeader = senderId === 'leader' || senderId === 'main';
          const threadKey = deriveThreadKey({ kind: 'agent-agent', participantIds: [senderId, to] });
          const now = Date.now();
          // v1.6 · 窗口里显示成员名，而不是 agent-<hex>
          const teamForSender = this.teamStore?.list(sessionId).find(
            (t) => senderIsLeader || (t.members ?? []).some((mm) => mm.id === senderId),
          );
          const senderDisplayName = senderIsLeader
            ? (teamForSender?.name ?? senderId)
            : ((teamForSender?.members ?? []).find((mm) => mm.id === senderId)?.name ?? senderId);
          const sender = {
            id: senderId,
            name: senderDisplayName,
            type: 'agent' as const,
            role: senderIsLeader ? ('main' as const) : ('worker' as const),
          };
          const receiverIsLeader = to === 'leader' || to === 'main' || to === '主智能体';
          const receiverName = receiverIsLeader
            ? (teamForSender?.name ?? to)
            : ((teamForSender?.members ?? []).find((m) => m.id === to)?.name ?? to);
          const receiver = {
            id: to,
            name: receiverName,
            type: 'agent' as const,
            // 子→主时收件人是 Leader，不能一律记 worker
            role: receiverIsLeader ? ('main' as const) : ('worker' as const),
          };

          const threads = new ThreadStore(db);
          threads.ensureThread({
            threadKey, sessionId, kind: 'agent-agent', mode: 'team',
            participants: [sender, receiver], now,
          });

          // ★ @ 提及投递（FR-4.1）：正文里的 @name 映射到真实 agentId，
          // 除主收件人外额外投一份。此时 team.members 已被 claimPendingMember
          // 回写成真 agentId，映射才成立。
          const mentions = [...message.matchAll(/@([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*)/g)]
            .map((m) => m[1])
            .filter((n): n is string => !!n);
          const team = this.teamStore
            ?.list(sessionId)
            .find((t) => (t.members ?? []).some((mm) => mentions.includes(mm.name)));
          const mentionIds = mentions
            .map((n) => team?.members?.find((mm) => mm.name === n)?.id)
            .filter((id): id is string => !!id && id !== to && id !== senderId);
          // 主收件人已由 send_message 的 resume/steer 显式投递；这里只补充 @ 提及对象的邮箱，
          // 否则同一消息会在成员下一个安全点被再次注入，导致重复确认/重复执行。
          const recipientIds = Array.from(new Set(mentionIds));
          const messageId = `msg-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

          // v2.1.3 · 先判影响再定优先级：需要裁决/改计划的消息必须是 P1，
          // 否则会被 P2 消费配额限制（每 10 轮 3 次）而延迟到下一个窗口。
          const prelimImpact = classifyImpact(message);
          const needsDecision = prelimImpact.kind === 'blocked' || prelimImpact.kind === 'replan';

          threads.appendMessage({
            threadKey,
            messageId,
            ts: now,
            sender,
            recipientIds,
            kind: 'text',
            content: { text: message, ...(mentions.length > 0 ? { mentions } : {}) },
            delivery: {
              priority: needsDecision ? 'P1' : 'P2',
              requiresReply: mentions.length > 0,
            },
          });

          // ★ @ 回复义务（FR-4.2）：每被 @ 一人就欠一条回应，60s 未回则上报
          const obligations = new MentionObligationStore(db);
          for (const n of mentions) {
            const mentionedId = team?.members?.find((mm) => mm.name === n)?.id;
            if (!mentionedId) continue;
            obligations.create({
              obligationId: makeObligationId(messageId, mentionedId),
              threadKey,
              messageId,
              mentionedAgentId: mentionedId,
              issuerId: senderId,
              createdAt: now,
              timeoutMs: MENTION_TIMEOUT_MS,
            });
          }
          // 发送者在该线程的 pending 义务 → 视为已回应（AC-4.2.1）
          obligations.markAnswered(senderId, threadKey, messageId);

          // 写完立即刷新侧栏窗口列表和当前打开的对话窗口，否则 leader→成员/成员→leader
          // 的消息只有等重开面板才可见（send_message 已落库但 UI 不刷新）。
          this.pushThreads(sessionId);
          this.handleGetThreadMessages(threadKey);

          // v1.6 · 成员 → Leader：写进邮箱（SP-1 唯一消费点）+ 空闲时唤醒一轮（FR-2.4 R5）
          if (to === 'leader' || to === 'main' || to === '主智能体') {
            this.enqueueLeaderSteering(sessionId, threadKey, messageId, message, now);
            this.wakeLeaderIfIdle('团队成员发来一条消息，请在下一轮处理。');
          }

          // v2.1.3 · 防震荡机制⑤：对聊刹车。
          // 只有**纯回执**（no-op）不计数；其余往返一律计数。
          // 之前用「无 @ 就当回执」会让绝大多数往返不计数，EX-12 实际不可达。
          const alreadyPaused = this.antiOscillation.isPairPaused(senderId, to, now);
          const pingPong = this.antiOscillation.recordPairMessage({
            fromId: senderId,
            toId: to,
            isAck: prelimImpact.kind === 'no-op',
            now,
          });
          if (pingPong.exceeded && !alreadyPaused) {
            // 真正挂起这对 agent（5 分钟），之后两者的消息会被 guardCollabSend 拒掉
            this.antiOscillation.pausePair(senderId, to, now);
            this.post({
              type: 'team_feedback_result',
              payload: {
                teamId: '',
                action: 'hold',
                reason: `${senderId} 与 ${to} 已连续往返 ${pingPong.count} 次，双方对话已挂起 5 分钟；请给出明确指令再继续`,
              },
            });
            this.recordWorkEvent(sessionId, 'blocker', {
              teamId: '',
              kind: 'ping_pong',
              from: senderId,
              to,
              count: pingPong.count,
            });
          }

          // ★ 阻塞升级与裁决路由（FR-2.5）
          // 判定用与 CollabBridge 一致的规则（同一个 classifyImpact）。
          let impact = prelimImpact;

          // ★ AC-4.2.3：no-op 强制转 blocked
          // 被 @ 者的判定结果不得为 no-op；若模型仍返回 no-op，系统自动生成兜底回复。
          // 检查本线程是否有尚未回应的 @ 义务（排除 sender 自己）。
          if (impact.kind === 'no-op') {
            const pendingObs = obligations.pendingInThread(threadKey, senderId);
            if (pendingObs.length > 0) {
              impact = { kind: 'blocked', summary: '[AC-4.2.3 兜底] 被 @ 者回应为空泛确认，系统强制转为待处理' };
              // 自动写一条兜底回复（代替被 @ 者表态）
              const fallbackId = `msg-fallback-${now.toString(36)}`;
              const mentionedNames = pendingObs
                .map((o) => team?.members?.find((mm) => mm.id === o.mentionedAgentId)?.name)
                .filter((n): n is string => !!n);
              threads.appendMessage({
                threadKey,
                messageId: fallbackId,
                ts: now + 1,
                sender: receiver,
                recipientIds: [senderId],
                kind: 'text',
                content: { text: `[系统兜底] ${mentionedNames.join('、') || '被 @ 者'}已收到请示，将在下一轮给出实质性回应。` },
                delivery: { priority: 'P1', requiresReply: false },
              });
              // 标记这些义务为已回应（兜底也算回应，避免重复触发）
              for (const o of pendingObs) {
                obligations.markAnswered(o.mentionedAgentId, threadKey, fallbackId);
              }
            }
          }

          if (impact.kind === 'blocked') {
            const routing = routeDecision(message);

            // v2.1.3 · 不再调 `steerUser`：这条消息刚刚已经写进 `mailboxes`，
            // 主 loop 会在下一个轮边界由 SP-1 消费。再 steer 一次 = 同一条投两次。
            // 这里只负责审计（AC-2.5.2：裁决人/问题/结论/依据）。
            this.recordWorkEvent(sessionId, 'decision', buildDecisionPayload({
              decidedBy: 'leader',
              question: impact.summary,
              conclusion: '已转入主智能体邮箱，将在下一个轮边界裁决',
              basis: routing.reason || `分类：${routing.kind}，由主智能体全权处理`,
            }));
          } else if (impact.kind === 'replan') {
            // v2.1.3 · 防震荡机制④：replan 配额（10 分钟 3 次）。
            // 超限降级为「记录」而不是改计划（EX-11），避免计划被反复推翻。
            if (this.antiOscillation.tryConsumeReplan(senderId, now)) {
              this.recordWorkEvent(sessionId, 'plan_change', {
                teamId: '',
                from: senderId,
                summary: impact.summary,
              });
            } else {
              this.recordWorkEvent(sessionId, 'decision', {
                teamId: '',
                from: senderId,
                summary: `[改计划配额已用尽，已降级为记录] ${impact.summary}`,
              });
              this.post({
                type: 'team_feedback_result',
                payload: {
                  teamId: '',
                  action: 'hold',
                  reason: `${senderId} 改计划次数已达上限（10 分钟内 3 次），本次仅作记录`,
                },
              });
            }
          }
        },
      }),
    );

    // v2.8.5 · 团队常驻成员：assign_task（默认非阻塞，成员完成后写回 Leader 邮箱）
    this.toolRegistry.register(
      new AssignTaskTool({ assign: (req) => this.handleAssignTask(req) }),
    );

    // v2.8.8 · 主智能体设置成员写作用域（成员不可用，见 MEMBER_EXCLUSIVE_DENY）
    this.toolRegistry.register(
      new SetMemberScopeTool({ setScope: (req) => this.handleSetMemberScope(req) }),
    );

    // v2.10.0 · Leader 监督控制面：列出成员 / 等待进度 / 中断当前任务
    this.toolRegistry.register(
      new ListAgentsTool({ list: (req) => this.handleListAgents(req) }),
    );
    this.toolRegistry.register(
      new WaitAgentTool({ wait: (req) => this.handleWaitAgent(req) }),
    );
    this.toolRegistry.register(
      new InterruptAgentTool({ interrupt: (req) => this.handleInterruptAgent(req) }),
    );
    this.toolRegistry.register(
      new RequestClarificationTool({ request: (req) => this.handleRequestClarification(req) }),
    );
    this.toolRegistry.register(
      new ConfirmTaskTool({ confirm: (req) => this.handleConfirmTask(req) }),
    );
    this.toolRegistry.register(
      new ReportTaskEvidenceTool({ report: (req) => this.handleReportTaskEvidence(req) }),
    );
    this.toolRegistry.register(
      new SubmitReviewTool({ submit: (req) => this.handleSubmitReview(req) }),
    );
    this.toolRegistry.register(
      new TeamTaskListTool({ list: (req) => this.handleTeamTaskList(req) }),
    );
    this.toolRegistry.register(
      new TeamTaskGetTool({ get: (req) => this.handleTeamTaskGet(req) }),
    );
    this.toolRegistry.register(
      new TeamTaskUpdateTool({ update: (req) => this.handleTeamTaskUpdate(req) }),
    );
    this.toolRegistry.register(
      new ReportTeamBriefTool({ report: (req) => this.handleReportTeamBrief(req) }),
    );
    this.toolRegistry.register(
      new VerifyTaskTool({ verify: (req) => this.handleVerifyTask(req) }),
    );
    this.toolRegistry.register(
      new RefreshMemberAgentsTool({ refresh: (req) => this.handleRefreshMemberAgents(req) }),
    );
    this.toolRegistry.register(
      new StartGroupReviewTool({ start: (req) => this.handleStartGroupReview(req) }),
    );
    this.toolRegistry.register(
      new PublishReviewTasksTool({ publish: (req) => this.handlePublishReviewTasks(req) }),
    );

    // W7b4b · ask_user_question：工具 await bridge，panel 推消息 + 等 response
    this.toolRegistry.register(
      new AskUserQuestionTool({
        bridge: (id, qs, sig) => this.requestAskQuestion(id, qs, sig),
      }),
    );

    // W7e4 · todo_write：workspaceState 持久化 + pushTodoList 通知 webview
    this.toolRegistry.register(
      new TodoWriteTool({
        getTodos: () => this.getTodos(),
        setTodos: (todos) => this.setTodosAndPush(todos),
      }),
    );

    // v2.1.7 · report_progress（设计 §6.11 / FR-7）：进度是**主智能体的总结**，
    // 宿主拿不到语义，只能由 Leader 在关键节点主动上报。
    this.toolRegistry.register(
      new ReportProgressTool({
        onReport: ({ percent, summary }) => this.reportTeamProgress(percent, summary),
      }),
    );

    // Provider Registry 初始化
    const config = vscode.workspace.getConfiguration('devSeeker');
    const registry = getProviderRegistry();
    registry.initFromConfig(config);

    // Router + CostTracker + SessionStore + UsageStore (W7b3)
    // B-P1-16 · 全线切换到 SQLite：一个 DB 连接 + 两个 Store + 一次性迁移
    // v1.4.0 · 构造时先用 InMemoryDb 占位，异步 initDb() 后替换为真实 sql.js 实例
    this.sqliteDb = new InMemoryDb();
    this.sessionStore = new SqliteSessionStore({ db: this.sqliteDb });
    this.usageStore = new SqliteUsageStore({ db: this.sqliteDb, dbPath: '' });
    // A′ · 全局门面：initDb() 用 `carryOver()` 替换内部实例（并**继承当前累计**），
    // 不再强写 readonly 字段。这里刻意**不做** swap：面板开启前补全/Wiki 摘要已经
    // 记过账（那段没有 sink，DB 里查不回来），一 swap 就全丢了。
    this.costTracker = getCostTrackerRef();
    // 异步回填今日用量移至 initDb() 中
    this.router = new ModelRouter({
      providers: registry.list(),
      // 3 级降级链：defaultProviderId 不再需要，L1 即默认
      // 但保留旧 defaultProvider 兼容性，映射到 LLM L1
      defaultProviderId: undefined,
    });

    // Webview 内容
    const nonce = genNonce();
    this.panel.webview.html = getWebviewHtml(this.panel.webview, context.extensionUri, nonce);

    this.panel.webview.onDidReceiveMessage(
      (m: unknown) => {
        // M6-4 · D-12：webview 是不可信边界，结构不合法的消息直接丢弃
        if (!isInboundMessage(m)) {
          log.warn({ kind: typeof m }, 'webview message dropped: missing string type');
          return;
        }
        this.onWebviewMessage(m as WebviewInboundMessage);
      },
      undefined,
      this.disposables,
    );

    // 配置变更 → 重建 Provider Registry + Router（防抖 300ms，避免 ModelConfigPanel 连续写入时 Registry 风暴）
    let configDebounceTimer: ReturnType<typeof setTimeout> | undefined;
    // 索引配置变更 → 推送 webview + 防抖 3s 后触发一次自动重索引（嵌入引擎/维度切换后旧向量已失效）
    let embedReindexTimer: ReturnType<typeof setTimeout> | undefined;
    vscode.workspace.onDidChangeConfiguration(
      (e) => {
        if (!e.affectsConfiguration('devSeeker')) return;
        if (e.affectsConfiguration('devSeeker.codebaseIndex')) {
          // C-0 · 嵌入引擎配置已变：旧 embedder 缓存（codebase/memory 共享实例）必须失效，
          // 否则自动重建仍用旧 provider 实例重建索引，会话内切换配置永不生效
          this._embedderCache = undefined;
          // 旧 CodebaseIndex 捕获了旧 embedder / 旧向量维度：不丢弃的话，手动「重建索引」
          // 和聊天检索会继续走旧引擎（甚至把新索引覆盖回旧维度）。释放连接后再重建。
          this.invalidateCodebaseIndex();
          // C-0 补全 · MemoryManager/PrefetchEngine 在构造时捕获 embedder 引用，不重建会继续用旧
          // provider/旧 key 做记忆向量化与检索；MemoryStore 写盘即时，重建无数据丢失
          this.memoryManager = undefined;
          this.prefetchEngine = undefined;
          // M8-1 · 嵌入档切换可能改主档类别（向量↔bm25）：失效词法融合分量，
          // 下次使用按最新 isVectorPrimary 重新决定启用/让路并按需重建。
          this.hybridLexical?.invalidate();
          this.pushEmbedConfig();
          if (embedReindexTimer) clearTimeout(embedReindexTimer);
          embedReindexTimer = setTimeout(() => {
            void this.triggerReindexOnEmbedChange();
            embedReindexTimer = undefined;
          }, 3000);
        }
        if (e.affectsConfiguration('devSeeker.skills')) {
          // 技能开关/目录变化：下次按最新设置重建（用户级 + 工作区两级），并回推设置页
          this.skillLoader = undefined;
          this.refreshGlobalSkillsWatcher();
          this.pushSkillsConfig();
          void this.pushSkillList();
        }
        if (e.affectsConfiguration('devSeeker.maxTurns')) {
          const nextMaxTurns = readMaxTurns(vscode.workspace.getConfiguration('devSeeker'));
          this.taskLoop?.setMaxTurns(nextMaxTurns);
          this.pushMaxTurns();
        }
        if (e.affectsConfiguration('devSeeker.sandbox')) {
          const sb = vscode.workspace.getConfiguration('devSeeker');
          this.terminalManager.configureOsSandbox({
            mode: sb.get<'off' | 'auto' | 'enforce'>('sandbox.mode', 'auto'),
            allowNetwork: sb.get<boolean>('sandbox.allowNetwork', false),
          });
        }
        if (configDebounceTimer) clearTimeout(configDebounceTimer);
        configDebounceTimer = setTimeout(() => {
          const cfg = vscode.workspace.getConfiguration('devSeeker');
          const reg = getProviderRegistry();
          reg.initFromConfig(cfg);
          this.router.update({
            providers: reg.list(),
            defaultProviderId: undefined,
          });
          this.pushProviderStatus();
          this.pushModelConfig();
          configDebounceTimer = undefined;
        }, 300);
      },
      undefined,
      this.disposables,
    );

    this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);

    // 注册文件保存监听器（增量索引）
    this.registerFileWatcher();

    // WP-11 · MCP 服务接线（.devseeker/mcp.json；异步启动，不阻塞面板初始化）
    void this.initMcpServers();
  }

  /**
   * WP-11 · 初始化 MCP 服务：加载 `<workspaceRoot>/.devseeker/mcp.json`，
   * 启动 stdio / sse / http server 并把工具注册进主 ToolRegistry。
   * 配置文件缺失时静默跳过；配置变化自动热重载（防抖 500ms）。
   */
  private async initMcpServers(): Promise<void> {
    this.setupMcpWatcher();
    await this.reloadMcpServers();
  }

  private getMcpManager(): McpManager | undefined {
    if (this.mcpManager) return this.mcpManager;
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) return undefined;
    this.mcpManager = new McpManager({
      workspaceRoot,
      // 与 hooks / approval-policy 同一安全口径：未信任工作区不得从 .devseeker 拉起本地命令
      isTrusted: () => (vscode.workspace as unknown as { isTrusted?: boolean }).isTrusted !== false,
      onWarning: (message, meta) => log.warn({ ...(meta ?? {}) }, message),
    });
    return this.mcpManager;
  }

  private async reloadMcpServers(): Promise<void> {
    const mgr = this.getMcpManager();
    if (!mgr) return;
    try {
      const res = await mgr.reload(this.toolRegistry);
      if (res.servers > 0 || res.tools > 0) {
        log.info(
          {
            servers: res.servers,
            tools: res.tools,
            statuses: res.statuses.map((s) => `${s.name}:${s.state}`),
          },
          'MCP servers reloaded',
        );
      } else if (res.skippedReason) {
        log.debug({ reason: res.skippedReason }, 'MCP skipped');
      }
    } catch (e) {
      log.warn({ err: String(e) }, 'MCP reload failed');
    }
  }

  private scheduleMcpReload(): void {
    if (this.mcpReloadTimer) clearTimeout(this.mcpReloadTimer);
    this.mcpReloadTimer = setTimeout(() => {
      this.mcpReloadTimer = undefined;
      void this.reloadMcpServers();
    }, 500);
    this.mcpReloadTimer.unref?.();
  }

  private setupMcpWatcher(): void {
    try {
      const createWatcher = vscode.workspace.createFileSystemWatcher;
      if (typeof createWatcher !== 'function') return;
      const watcher = createWatcher.call(vscode.workspace, '**/.devseeker/mcp.json');
      watcher.onDidChange(() => this.scheduleMcpReload());
      watcher.onDidCreate(() => this.scheduleMcpReload());
      watcher.onDidDelete(() => this.scheduleMcpReload());
      this.disposables.push(watcher);
      // 受限模式先打开面板时 MCP 会被安全跳过；用户随后授予信任时必须重新加载，
      // 否则 .devseeker/mcp.json 直到配置变更/重开面板都不会生效。
      const onGrant = (vscode.workspace as unknown as {
        onDidGrantWorkspaceTrust?: (cb: () => void) => { dispose(): void };
      }).onDidGrantWorkspaceTrust;
      if (typeof onGrant === 'function') {
        this.disposables.push(
          onGrant.call(vscode.workspace, () => {
            void this.reloadMcpServers();
          }),
        );
      }
    } catch {
      /* 测试环境/旧版 VS Code 无 watcher，忽略 */
    }
  }

  /**
   * v1.4.0 · 异步初始化 SQLite 数据库（加载 sql.js WASM）
   * 构造函数先用 InMemoryDb 占位，此方法完成后替换为真实的 sql.js 实例
   * 优先使用 extension.ts 已打开的共享连接（避免双重加载 ~70MB WASM 内存）
   */
  private async initDb(): Promise<void> {
    try {
      const workspaceRootForSqlite =
        getPrimaryRootPath() ??
        this.context.globalStorageUri.fsPath;
      const dbPath = defaultSqlitePath(workspaceRootForSqlite);

      let db: SqliteDatabaseLike;
      if (DualMindChatPanel.sharedSqliteDb) {
        db = DualMindChatPanel.sharedSqliteDb;
      } else {
        // 启动优化：会话库改为面板打开时懒加载。未打开面板的会话不再读取
        // 100MB+ 的 devseeker.sqlite（激活阶段只保留索引/GC 的非阻塞调度）。
        db = await openSqliteDatabase({ dbPath });
        DualMindChatPanel.sharedSqliteDb = db;
      }
      // sql.js 不可用 → defaultFactory 返回内存库；此时历史/团队看起来“消失”，
      // 必须像激活期一样显式告警（降级原因由存储层记录）。
      if (db.backend === 'memory') {
        const fallbackReason = getStorageFallbackReason() ?? '';
        this.storageDegraded = true;
        const lockedOrUnsafe = /native sqlite open failed|not a regular file/i.test(fallbackReason);
        log.error({ fallbackReason }, 'storage degraded to in-memory db (history will look empty)');
        void vscode.window.showErrorMessage(
          lockedOrUnsafe
            ? 'DevSeeker 无法打开会话数据库（可能被其它窗口/进程占用或文件异常）。为避免覆盖数据，当前窗口不会保存历史；请关闭其它 DevSeeker 窗口后重新打开面板。'
            : 'DevSeeker 无法加载本地数据库模块（sql.js），已降级为内存库：历史会话与团队不会显示，新数据也不会保存。'
              + '请重新安装完整的平台安装包（内含依赖），而不是 --no-dependencies 打的单文件包。',
        );
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this as any).sqliteDb = db;
      // 之前可能已用内存 reservation 兜底；切到 SQLite 后重建租约表。
      this.writeReservationStore = undefined;

      // 替换 store 为真实 SQLite 实例
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this as any).sessionStore = new SqliteSessionStore({ db: this.sqliteDb });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this as any).usageStore = new SqliteUsageStore({ db: this.sqliteDb, dbPath });
      // v2.3.5 · 关键：协作 store 是惰性 memoize 的，可能在 initDb 完成前就被
      // get_teams 创建并绑定到占位 InMemoryDb 上。不重置的话，本场会话后续所有
      // 团队读写都打在一个没有表的内存库上 → “团队永远不出现”。
      this.teamStoreInstance = null;
      this.lastInboxTotal = -1;
      // v2.4.2 · 缓存维护：清压缩残留 / 按预算淘汰 / 把 'default' 孤儿目录并入真实会话
      this.maintainSpillCache();
      // 继承面板开启前的累计：这些记录当时没有 sink，只能靠合并进 initialTotal 保留。
      const carried = this.costTracker.carryOver({
        base: this.sessionStore.loadTotalCost(),
        sink: this.usageStore,
      });

      // 从旧 memento + JSONL 迁移一次（幂等，已打标记则跳过）
      void runLegacyMigrationIfNeeded({
        db: this.sqliteDb,
        legacyMemento: this.context.workspaceState,
        legacyJsonlPath: new UsageJsonlStore().getFilePath(),
      }).catch(() => {
        /* 迁移失败不阻断启动 */
      }).finally(() => {
        // 旧会话消息归一化：首屏与旧数据迁移完成后再延迟分批后台执行
        this.scheduleLegacyMessageMigration();
      });

      // 异步回填今日用量
      void this.usageStore.readAll().then(async (records) => {
        await this.costTracker.hydrateTodayFrom(records);
        // hydrate 会先把 today 清零再按 DB 记录重算，面板开启前的基准要补回来
        this.costTracker.addToday(carried.today);
        this.pushCostSummary();
      });

      // 保留清理 + VACUUM：延迟到首屏之后、且任务空闲时执行
      this.scheduleStorageMaintenance();
    } catch (err) {
      // DB 初始化失败不崩溃，保留 InMemoryDb（功能受限但 UI 可用）。
      // 但降级必须**可见**：不提示的话用户只会看到「历史会话没了 / 成本归零」（P1-2）。
      this.storageDegraded = true;
      log.error({ err: String(err) }, 'SQLite initDb failed, staying with InMemoryDb');
      vscode.window.setStatusBarMessage(
        '$(warning) DevSeeker：会话库不可用，本次会话的历史与成本不会保存',
        10_000,
      );
    }
  }

  /**
   * 会话库保留清理调度：24h 最多一次；延迟到面板首屏完成后执行。
   * 若此时正在跑任务，则 60s 后重试（最多 10 次），避免 VACUUM 与工具写库抢锁。
   */
  private scheduleStorageMaintenance(attempt = 0): void {
    if (this.storageMaintenanceTimer) return;
    if (this.sqliteDb.backend === 'memory') return;
    if (attempt === 0) {
      const last = this.context.workspaceState.get<number>(STORAGE_MAINTENANCE_AT_KEY);
      if (typeof last === 'number' && Date.now() - last < STORAGE_MAINTENANCE_INTERVAL_MS) return;
    }
    const timer = setTimeout(() => {
      this.storageMaintenanceTimer = undefined;
      void this.runStorageMaintenance(attempt);
    }, attempt === 0 ? STORAGE_MAINTENANCE_DELAY_MS : STORAGE_MAINTENANCE_RETRY_MS);
    timer.unref?.();
    this.storageMaintenanceTimer = timer;
  }

  private async runStorageMaintenance(attempt: number): Promise<void> {
    if (DualMindChatPanel.current !== this) return;
    if (this.taskLoop?.isRunning() || this.taskStarting || this.legacyMessageMigrationRunning) {
      if (attempt < STORAGE_MAINTENANCE_MAX_RETRIES) this.scheduleStorageMaintenance(attempt + 1);
      return;
    }
    if (this.sqliteDb.backend === 'memory') return;

    this.storageMaintenanceRunning = true;
    try {
      const result = runSessionMaintenance(this.sqliteDb);
      if (result.vacuumAttempted && !result.vacuumed) {
        // 清理已完成但 VACUUM 被锁：不写 24h marker，稍后重试（保留清理是幂等的）
        log.info(result, 'session storage cleanup done; VACUUM busy, will retry');
        if (attempt < STORAGE_MAINTENANCE_MAX_RETRIES) this.scheduleStorageMaintenance(attempt + 1);
        return;
      }
      await this.context.workspaceState.update(STORAGE_MAINTENANCE_AT_KEY, Date.now());
      if (
        result.removedCheckpoints > 0
        || result.removedSessionEvents > 0
        || result.removedCompactionEvents > 0
        || result.slimmedCompactionEvents > 0
        || result.vacuumed
      ) {
        log.info(result, 'session storage maintenance completed');
      }
    } catch (err) {
      log.warn({ err: String(err), attempt }, 'session storage maintenance failed');
      // 失败不写 marker，下次面板打开或 24h 后重试
    } finally {
      this.storageMaintenanceRunning = false;
    }
  }

  /**
   * 旧版会话消息归一化迁移调度：面板空闲时延迟启动，分批处理避免阻塞主线程。
   * 任务运行/存储维护期间暂停并退避重试；全部迁移完成后写一次性标记。
   */
  private scheduleLegacyMessageMigration(attempt = 0, delayMs?: number): void {
    if (this.legacyMessageMigrationTimer) return;
    if (DualMindChatPanel.current !== this) return;
    if (this.sqliteDb.backend === 'memory') return;
    if (this.context.workspaceState.get<boolean>(LEGACY_MESSAGES_MIGRATED_KEY) === true) return;
    const delay = delayMs ?? (attempt === 0 ? LEGACY_MIGRATION_DELAY_MS : LEGACY_MIGRATION_RETRY_MS);
    const timer = setTimeout(() => {
      this.legacyMessageMigrationTimer = undefined;
      void this.runLegacyMessageMigration(attempt);
    }, delay);
    timer.unref?.();
    this.legacyMessageMigrationTimer = timer;
  }

  private async runLegacyMessageMigration(attempt: number): Promise<void> {
    if (DualMindChatPanel.current !== this) return;
    if (this.taskLoop?.isRunning() || this.taskStarting || this.storageMaintenanceRunning) {
      if (attempt < LEGACY_MIGRATION_MAX_RETRIES) this.scheduleLegacyMessageMigration(attempt + 1);
      return;
    }
    if (this.sqliteDb.backend === 'memory') return;

    this.legacyMessageMigrationRunning = true;
    try {
      if (this.sessionStore.countLegacySessions() <= 0) {
        await this.context.workspaceState.update(LEGACY_MESSAGES_MIGRATED_KEY, true);
        return;
      }
      const res = await this.sessionStore.migrateLegacySessions(LEGACY_MIGRATION_BATCH);
      if (res.migrated > 0) {
        log.info(res, 'legacy session messages migrated to normalized table');
      }
      if (res.remaining <= 0) {
        await this.context.workspaceState.update(LEGACY_MESSAGES_MIGRATED_KEY, true);
      } else if (res.migrated === 0) {
        if (attempt < LEGACY_MIGRATION_MAX_RETRIES) this.scheduleLegacyMessageMigration(attempt + 1);
      } else {
        this.scheduleLegacyMessageMigration(0, LEGACY_MIGRATION_NEXT_BATCH_MS);
      }
    } catch (err) {
      log.warn({ err: String(err), attempt }, 'legacy session message migration failed');
      if (attempt < LEGACY_MIGRATION_MAX_RETRIES) this.scheduleLegacyMessageMigration(attempt + 1);
    } finally {
      this.legacyMessageMigrationRunning = false;
    }
  }

  private post(msg: WebviewOutboundMessage): void {
    try {
      const result = this.panel.webview.postMessage(msg);
      // postMessage 返回 Thenable<boolean>，需要 catch reject
      if (result && typeof result === 'object' && typeof result.then === 'function') {
        void result.then(undefined, () => { /* Webview disposed, ignore */ });
      }
    } catch {
      // Webview 已销毁，静默忽略（用户关闭了面板等场景）
    }
  }

  // ─────────── 昵称 ───────────

  /** 获取用户自定义昵称（内存快照，默认 "DevSeeker"） */
  private getNickname(): string {
    return readNickname();
  }

  /** v3.1.0 · 每个 agent 独立浏览器 controller（页面/tab/console 不串）。 */
  private getBrowserController(agentId?: string): BrowserController {
    const key = agentId?.trim() || 'leader';
    const existing = this.browserControllers.get(key);
    if (existing) return existing;
    const controller = new BrowserController({
      executableOverride: () =>
        vscode.workspace.getConfiguration('devSeeker').get<string>('browser.executablePath', '') || undefined,
    });
    this.browserControllers.set(key, controller);
    return controller;
  }

  private closeBrowserController(agentId?: string): void {
    const key = agentId?.trim() || 'leader';
    const controller = this.browserControllers.get(key);
    if (!controller) return;
    this.browserControllers.delete(key);
    void controller.close().catch(() => undefined);
  }

  /** v3.1.0 · 成员销毁/重建时释放其独立终端与浏览器。 */
  private releaseMemberResources(agentId: string): void {
    this.terminalManager.releaseAgent(agentId);
    this.closeBrowserController(agentId);
    this.getWriteReservations().releaseAgentAllTeams(agentId);
  }

  /** 推送昵称到 webview */
  private pushNickname(): void {
    this.post({ type: 'nickname', nickname: this.getNickname() });
  }

  /** 公开方法：供命令面板调用后推送最新昵称到 webview */
  pushNicknamePublic(): void {
    this.pushNickname();
    // 运行中的任务：重建 system prompt，使模型立即用新昵称自称（失败不阻断）
    const loop = this.taskLoop;
    if (loop) {
      void (async () => {
        try {
          const rebuilt = await this.buildSystemPrompt({ ...(this.lastPromptContext ?? {}) });
          const extra = this.lastPromptContext?.extraConstraint;
          loop.replaceSystemPrompt(extra ? rebuilt + '\n\n' + extra : rebuilt);
          loop.appendSystemNote(
            `[Nickname Updated] 当前助手昵称已更新为「${this.getNickname()}」，后续回复请以此名称称呼自己。`,
          );
          log.info({ nickname: this.getNickname() }, 'active TaskLoop system prompt resynced after nickname change');
        } catch (e) {
          log.warn({ err: String(e) }, 'nickname resync to active loop failed (non-fatal)');
        }
      })();
    }
  }

  /**
   * 设置页「通用」提交昵称变更：规范化后持久化到 globalState，
   * 并复用 pushNicknamePublic 完成 webview 推送 + 运行中任务 prompt 重建。
   */
  private async handleSetNickname(nickname: string): Promise<void> {
    const finalNickname = await updateNickname(this.context.globalState, nickname);
    log.info({ nickname: finalNickname }, 'nickname updated from settings page');
    this.pushNicknamePublic();
  }

  // ─────────── 首启向导（Onboarding） ───────────

  /**
   * 首启判定：从未完成向导且从未设置过昵称（详见 infra/onboarding.ts）。
   * 判定源统一在 extension 侧 globalState，不再依赖 webview localStorage。
   */
  private isFirstRun(): boolean {
    return checkFirstRun(this.context.globalState);
  }

  /** 推送首启状态（回应 webview 的 get_first_run_status，供 App 顶层决定是否显示向导） */
  private pushFirstRunStatus(): void {
    this.post({ type: 'first_run_status', isFirstRun: this.isFirstRun() });
  }

  /**
   * 首启向导完成/跳过：昵称规范化持久化（空串回退默认名）+ 写入完成标记，
   * 并复用 pushNicknamePublic 广播昵称（完成向导后主界面挂载即可拿到）。
   */
  private async handleCompleteOnboarding(nickname: string): Promise<void> {
    const finalNickname = await updateNickname(this.context.globalState, nickname);
    await this.context.globalState.update(ONBOARDING_COMPLETED_KEY, true);
    log.info({ nickname: finalNickname }, 'onboarding completed from webview');
    this.pushNicknamePublic();
  }

  // ─────────── Provider 选择 + 状态推送 ───────────

  private getPreferredProviderId(): ProviderId | null {
    const v = this.context.workspaceState.get<string | null>(PREFERRED_PROVIDER_KEY, null);
    return v ?? null;
  }

  private async setPreferredProviderId(id: string | null): Promise<void> {
    await this.context.workspaceState.update(PREFERRED_PROVIDER_KEY, id);
  }

  private pushProviderStatus(): void {
    const registry = getProviderRegistry();
    const available = registry.listWithDisplayNames();
    const grouped = registry.listGroupedByTrack();
    const preferred = this.getPreferredProviderId();

    if (available.length === 0) {
      this.post({
        type: 'provider_status',
        payload: {
          ok: false,
          errorMessage:
            '未配置任何 Provider。请在 VSCode 设置中填入 devSeeker.models.llm.level1.apiKey',
          availableProviders: [],
          groupedProviders: { llm: [], vllm: [] },
          preferredProvider: preferred,
        },
      });
      return;
    }

    // 预览当前偏好对无 user 输入场景的选择
    const decision = this.router.pick({
      messages: [{ role: 'user', content: '' }],
      hint: preferred ? { preferredProvider: preferred } : undefined,
    });
    this.post({
      type: 'provider_status',
      payload: {
        ok: true,
        providerId: decision?.provider.id,
        availableProviders: available,
        groupedProviders: grouped,
        preferredProvider: preferred,
        routeReason: decision?.reason,
      },
    });
  }

  // ─────────── 设置 → 通用 →「能力开关」 ───────────
  // 逻辑全在 `ui/general-prefs.ts`（panel 已 6800+ 行，不再堆新逻辑）

  private pushGeneralPrefs(): void {
    const config = vscode.workspace.getConfiguration('devSeeker');
    this.post({ type: 'general_prefs', payload: readGeneralPrefs(config) });
  }

  private pushMaxTurns(): void {
    const config = vscode.workspace.getConfiguration('devSeeker');
    this.post({ type: 'max_turns', maxTurns: readMaxTurns(config) });
  }

  private async handleUpdateGeneralPref(field: unknown, value: unknown): Promise<void> {
    const config = vscode.workspace.getConfiguration('devSeeker');
    const res = await applyGeneralPref({ field, value }, config);
    if (!res.ok) {
      log.warn({ field: String(field), err: res.error }, 'update_general_pref rejected');
    }
    // 不论成败都回推当前真值：webview 的 Switch 只信任这里（不做乐观 UI）
    this.post({ type: 'general_prefs', payload: res.prefs });
  }

  private async handleSetMaxTurns(value: unknown): Promise<void> {
    const config = vscode.workspace.getConfiguration('devSeeker');
    const res = await applyMaxTurns(value, config);
    if (!res.ok) {
      log.warn({ value: String(value), err: res.error }, 'set_max_turns rejected');
    }
    this.taskLoop?.setMaxTurns(res.maxTurns);
    this.post({ type: 'max_turns', maxTurns: res.maxTurns });
  }

  private scheduleCostSummaryPush(): void {
    if (this.costSummaryPushTimer) return;
    this.costSummaryPushTimer = setTimeout(() => {
      this.costSummaryPushTimer = undefined;
      if (DualMindChatPanel.current !== this) return;
      this.pushCostSummary();
    }, 300);
    this.costSummaryPushTimer.unref?.();
  }

  private pushCostSummary(): void {
    const s = this.costTracker.summary();
    const today = this.costTracker.todayCost();
    const payload: CostSummaryPayload = {
      session: { ...s.session },
      total: { ...s.total },
      today: { CNY: today.CNY, USD: today.USD },
      byProvider: s.byProvider.map((x) => ({ ...x })),
    };
    this.post({ type: 'cost_summary', payload });
    if (this.storageDegraded) {
      // 一次性警告：本期数字不落盘，避免用户把「归零」当成真实消耗
      this.post({
        type: 'cost_persist_warning',
        message: '会话库不可用：本次会话的成本与历史不会保存',
      });
    }
  }

  // ─────────── 模型配置读写 ───────────

  /** 读取当前 VS Code 配置并推送给 Webview */
  private pushModelConfig(): void {
    const config = vscode.workspace.getConfiguration('devSeeker');
    const registry = getProviderRegistry();

    // UI 回显基于 inspect 语义。与 readModelsConfigPublic 不同，这里不走
    // PROVIDER_DEFAULTS 自动填充逻辑，避免「用户显式清空后重新打开又变回默认值」。
    // 但选了 provider 时 model / baseUrl / reasoningModel 不允许为空：
    // 用 || 而非 ?? —— 空字符串和 undefined 一样，都兜底为 defaultModel。
    const toPayload = (raw: RawLevelSettings, track: 'llm' | 'vllm', level: ModelLevel): ModelLevelConfigPayload => {
      const provider = raw.provider ?? '';
      // 自定义 Provider 不在 PROVIDER_DEFAULTS 中，索引结果可能为 undefined
      const defaults = provider
        ? (PROVIDER_DEFAULTS[provider as ProviderType] as typeof PROVIDER_DEFAULTS[ProviderType] | undefined)
        : undefined;
      const defaultModel = defaults
        ? (track === 'vllm' && defaults.vllmModel ? defaults.vllmModel : defaults.model)
        : '';
      // 生效上下文窗口：用户显式配置 > 模型映射表推断 > Provider 默认（registry 已应用三级决策）
      const registered = provider ? registry.get(`${provider}:${track}:L${level}`) : undefined;
      return {
        provider,
        // 选 Provider 后 model 不允许为空；空字符串和 undefined 一律兜底
        model: raw.model || (provider ? defaultModel : ''),
        apiKeySet: !!(raw.apiKey ?? '').trim() || (raw.apiKeys?.length ?? 0) > 0,
        baseUrl: raw.baseUrl || (provider ? defaults?.baseUrl ?? '' : ''),
        reasoningModel: raw.reasoningModel || (provider ? defaults?.reasoningModel ?? '' : ''),
        apiKeysCount: raw.apiKeys?.length ?? 0,
        contextWindow: raw.contextWindow && raw.contextWindow > 0 ? String(raw.contextWindow) : '',
        contextWindowEffective: registered?.contextWindow ?? 0,
      };
    };

    /** L2/L3 可选：用户从未写入任何字段时不下发（保持旧面板"未配置则不显示"的行为） */
    const optionalLevel = (track: 'llm' | 'vllm', level: ModelLevel): ModelLevelConfigPayload | undefined => {
      const raw = registry.readRawLevelSettings(config, track, level);
      const touched = Object.values(raw).some((v) => v !== undefined);
      return touched ? toPayload(raw, track, level) : undefined;
    };

    const providerDefaults: ModelConfigPayload['providerDefaults'] = {};
    const providerModels: ModelConfigPayload['providerModels'] = {};
    const providerReasoningModels: ModelConfigPayload['providerReasoningModels'] = {};
    for (const pt of PROVIDER_TYPES) {
      const def = PROVIDER_DEFAULTS[pt];
      providerDefaults[pt] = {
        model: def.model,
        reasoningModel: def.reasoningModel,
        baseUrl: def.baseUrl,
      };
      providerModels[pt] = PROVIDER_MODELS[pt] ?? [];
      providerReasoningModels[pt] = PROVIDER_REASONING_MODELS[pt] ?? [];
    }

    const payload: ModelConfigPayload = {
      llm: {
        level1: toPayload(registry.readRawLevelSettings(config, 'llm', 1), 'llm', 1),
        level2: optionalLevel('llm', 2),
        level3: optionalLevel('llm', 3),
      },
      vllm: {
        level1: toPayload(registry.readRawLevelSettings(config, 'vllm', 1), 'vllm', 1),
        level2: optionalLevel('vllm', 2),
        level3: optionalLevel('vllm', 3),
      },
      providerTypes: [...PROVIDER_TYPES],
      providerDefaults,
      providerModels,
      providerReasoningModels,
      activeProviderId: this.activeProviderId,
      activeProviderOk: registry.get(this.activeProviderId ?? '') !== undefined,
    };

    this.post({ type: 'model_config', payload });
  }

  /**
   * 选择配置写入 scope。
   * 一律写 Global 会被已存在的 workspace / workspaceFolder 值遮蔽（读取时工作区优先），
   * 表现为「改了设置但读回来还是旧值」。因此若该键已在工作区层配置，就写回同一层。
   */
  private pickConfigTarget(config: vscode.WorkspaceConfiguration, key: string): vscode.ConfigurationTarget {
    // 规则已抽到 `ui/general-prefs.ts`（设置开关与模型配置共用同一套 scope 判定）
    return pickConfigTarget(config, key);
  }

  /**
   * 彻底删除一个配置键（所有已存在的 scope）。
   * 只删当前生效层会让下层的旧值重新暴露（如删了 workspace 后回退到 global 旧值），
   * 表现为「清空后又冒出旧内容」。仅对实际存在的 scope 调 update，避开无工作区时写 Workspace 抛错。
   */
  private async clearConfigKey(config: vscode.WorkspaceConfiguration, key: string): Promise<void> {
    const info = config.inspect(key);
    const targets: vscode.ConfigurationTarget[] = [];
    if (info?.globalValue !== undefined) targets.push(vscode.ConfigurationTarget.Global);
    if (info?.workspaceValue !== undefined) targets.push(vscode.ConfigurationTarget.Workspace);
    if (info?.workspaceFolderValue !== undefined) targets.push(vscode.ConfigurationTarget.WorkspaceFolder);
    for (const t of targets) {
      await config.update(key, undefined, t);
    }
  }

  /** 即改即写：单个字段变更写入 VS Code 配置 */
  private handleUpdateModelConfig(
    track: 'llm' | 'vllm',
    level: 1 | 2 | 3,
    field: 'provider' | 'apiKey' | 'model' | 'baseUrl' | 'reasoningModel' | 'apiKeys' | 'contextWindow',
    value: string | string[],
  ): void {
    const config = vscode.workspace.getConfiguration('devSeeker');
    const prefix = `models.${track}.level${level}`;
    const key = `${prefix}.${field}`;
    const write = (k: string, v: unknown): Promise<void> =>
      Promise.resolve(config.update(k, v, this.pickConfigTarget(config, k)));
    log.info({ track, level, field, valueType: typeof value }, 'Updating model config');

    // 切换 provider 时，同步更新 model 为新 provider 的默认值（区分 LLM/VLLM）
    if (field === 'provider' && typeof value === 'string') {
      const newProvider = value.trim();
      const currentProvider = (
        getProviderRegistry().readRawLevelSettings(config, track, level).provider ?? ''
      ).trim();

      // Provider 清空 → 删除该级所有键（含 contextWindow）。
      // 用 undefined 删除而非写 ''：写 '' 会让该级永远处于「已配置但为空」状态，
      // 面板据此渲染空表单而非「+ 添加」占位，用户无法回到未配置态，settings.json 也会堆积空值。
      if (!newProvider) {
        const keys = ['provider', 'model', 'baseUrl', 'reasoningModel', 'apiKey', 'apiKeys', 'contextWindow'];
        (async () => {
          for (const k of keys) {
            await this.clearConfigKey(config, `${prefix}.${k}`);
          }
        })()
          .then(() => {
            this.pushModelConfig();
          })
          .catch((err: unknown) => {
            log.error({ err: String(err), key }, 'Failed to clear provider config');
          });
        return;
      }

      // Provider 未发生变化 → 只做幂等写入，绝不联动重置。
      // 否则「重新确认同名自定义 Provider」或「下拉里重选当前 Provider」会把用户
      // 自己填的 API 端点与模型名覆盖成默认值（自定义 Provider 更会被覆盖成空）。
      if (newProvider === currentProvider) {
        write(key, newProvider)
          .then(() => {
            this.pushModelConfig();
            this.fetchProviderModels(track, level);
          })
          .catch((err: unknown) => {
            log.error({ err: String(err), key }, 'Failed to update model config (same provider)');
          });
        return;
      }

      // 自定义 Provider（如 zhipu）不在 PROVIDER_DEFAULTS 中，必须保护索引，否则抛 TypeError
      const defaults = PROVIDER_DEFAULTS[newProvider as ProviderType] as typeof PROVIDER_DEFAULTS[ProviderType] | undefined;
      const defaultModel = defaults
        ? (track === 'vllm' && defaults.vllmModel ? defaults.vllmModel : defaults.model)
        : '';
      const defaultBaseUrl = defaults?.baseUrl ?? '';

      // 链式写入：provider → model → baseUrl → 清理旧 Provider 遗留的 reasoningModel / contextWindow。
      // contextWindow 必须清：它会 override 新 Provider 的真实上下文窗口，导致上下文裁剪按错误的窗口计算。
      // reasoningModel 仅 LLM 轨在 package.json 声明（vllm 无该配置项）：对 vllm 写入会抛
      // CodeExpectedError 并中断整条链（contextWindow 清理 / UI 刷新 / 模型列表拉取全部被跳过）。
      write(key, newProvider)
        .then(() => write(`${prefix}.model`, defaultModel))
        .then(() => write(`${prefix}.baseUrl`, defaultBaseUrl))
        .then(() => (track === 'llm'
          ? write(`${prefix}.reasoningModel`, defaults?.reasoningModel ?? '')
          : undefined))
        .then(() => this.clearConfigKey(config, `${prefix}.contextWindow`))
        .then(() => {
          this.pushModelConfig();
          // Provider 切换后自动拉取新 Provider 的模型列表
          this.fetchProviderModels(track, level);
        })
        .catch((err: unknown) => {
          log.error({ err: String(err), key }, 'Failed to update model config (provider switch)');
        });
      return;
    }

    if (field === 'contextWindow' && typeof value === 'string') {
      const raw = value.trim();
      if (!raw) {
        // 空输入 → 删除该键，恢复自动推断（模型映射表 / Provider 默认）
        this.clearConfigKey(config, key)
          .then(() => {
            this.pushModelConfig();
          })
          .catch((err: unknown) => {
            log.error({ err: String(err), key }, 'Failed to clear contextWindow');
          });
        return;
      }
      const parsed = parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        // 非法输入（非数字或 ≤0）→ 不写入，仅回推当前状态
        log.warn({ track, level, value: raw }, 'Ignoring invalid contextWindow input');
        this.pushModelConfig();
        return;
      }
      write(key, parsed).then(
        () => {
          this.pushModelConfig();
        },
        (err: unknown) => {
          log.error({ err: String(err), key }, 'Failed to update model config');
        },
      );
      return;
    }

    if (field === 'apiKey' && typeof value === 'string') {
      // 剥离 UI 掩码字符：用户在 '••••••••' 后继续输入时，不能把掩码一起写进配置
      let next = value.replace(/\u2022/g, '').trim();
      if (!next) {
        // 原内容全是掩码 → 用户并未真正修改，保持原 Key 不变
        if (value.trim()) {
          this.pushModelConfig();
          return;
        }
        // 完全空 → 用户显式清空，允许写入空值
      } else {
        // 非空时防御：过滤非 ASCII 字符（中文引号、全角字符等会导致 header 非法）
        const asciiOnly = next.replace(/[^\x00-\xFF]/g, '');
        if (asciiOnly.length !== next.length) {
          log.warn(
            { removedChars: next.length - asciiOnly.length },
            'API Key contains non-ASCII characters, they have been stripped',
          );
        }
        if (!asciiOnly) {
          // 过滤后为空（全是非法字符），不写入
          this.pushModelConfig();
          return;
        }
        next = asciiOnly;
      }
      value = next;
    }

    // 允许空值持久化（不转换为 undefined），这样用户可以清空字段
    write(key, value).then(
      () => {
        this.pushModelConfig();
      },
      (err: unknown) => {
        log.error({ err: String(err), key }, 'Failed to update model config');
      },
    );
  }

  /**
   * 连接测试：对某级 Provider 发一次真实探测。
   * 不能在 Webview 侧靠 API Key 的字符串形态判断可用性 —— 宿主不回传明文，
   * 且「格式像 sk-」与「真的能用」是两件事。
   */
  private async handleTestProvider(track: 'llm' | 'vllm', level: 1 | 2 | 3): Promise<void> {
    const config = vscode.workspace.getConfiguration('devSeeker');
    const registry = getProviderRegistry();
    const providerName = (registry.readRawLevelSettings(config, track, level).provider ?? '').trim();

    if (!providerName) {
      this.post({ type: 'provider_test_result', track, level, ok: false, error: '未选择 Provider' });
      return;
    }

    const provider = registry.get(`${providerName}:${track}:L${level}`);
    if (!provider) {
      this.post({
        type: 'provider_test_result',
        track,
        level,
        ok: false,
        error: '该级未注册（请检查 API 端点与模型名是否完整）',
      });
      return;
    }

    try {
      const r = await provider.probe();
      this.post({
        type: 'provider_test_result',
        track,
        level,
        ok: r.ok,
        latencyMs: r.latencyMs,
        error: r.ok ? undefined : (r.error?.message ?? '探测失败'),
      });
    } catch (e) {
      this.post({ type: 'provider_test_result', track, level, ok: false, error: String(e) });
    }
  }

  // ─── 动态模型列表获取 ───
  /** 模型列表缓存：key = `${track}:${level}:${provider}:${baseUrl}:v1`, value = { models, fetchedAt }
   *  v1 后缀是缓存 schema 版本号——修改模型名映射逻辑后递增此版本，使旧缓存自动失效。 */
  private readonly providerModelsCache = new Map<string, { models: Array<{ id: string; name: string }>; fetchedAt: number }>();
  private static readonly PROVIDER_MODELS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟

  /**
   * 从 Provider 的 /v1/models 端点动态获取可用模型列表。
   * 成功后通过 provider_models_fetched 消息推送到 webview，更新本地模型列表。
   */
  private async fetchProviderModels(track: 'llm' | 'vllm', level: 1 | 2 | 3): Promise<void> {
    const config = vscode.workspace.getConfiguration('devSeeker');
    // 必须走 readRawLevelSettings（inspect 语义）：package.json 给这些键配了 default，
    // 用 config.get 会在用户未配（或刚清空）时拿到 deepseek / dashscope 等默认值，
    // 导致向用户从未配置的第三方端点发请求，或拿 deepseek 的模型列表当作 openai 的候选项。
    const raw = getProviderRegistry().readRawLevelSettings(config, track, level);
    const provider = (raw.provider ?? '').trim();
    if (!provider) {
      log.debug({ track, level }, '[fetchProviderModels] skipped: provider not configured');
      return;
    }

    // baseUrl 兼容回退与 pushModelConfig / resolveBaseUrl 保持一致：
    // 用户未填时用该 Provider 自己的默认端点，而不是配置项的全局默认值。
    const providerDefaults = PROVIDER_DEFAULTS[provider as ProviderType] as typeof PROVIDER_DEFAULTS[ProviderType] | undefined;
    const baseUrl = ((raw.baseUrl ?? '').trim() || (providerDefaults?.baseUrl ?? '')).replace(/\/+$/, '');
    // 仅配了 Key 池（apiKeys）的用户也应能拉到模型列表，否则请求会因未鉴权而失败
    const apiKey = (raw.apiKey ?? '').trim() || (raw.apiKeys?.[0] ?? '').trim();

    if (!baseUrl) {
      log.debug({ track, level, provider }, '[fetchProviderModels] skipped: missing baseUrl');
      return;
    }

    if (!URL.canParse(baseUrl)) {
      log.debug({ baseUrl }, '[fetchProviderModels] skipped: invalid baseUrl');
      return;
    }

    // 检查缓存（cacheKey 包含 schema 版本号，使旧格式缓存自动失效）
    const CACHE_SCHEMA_VERSION = 'v1';
    const cacheKey = `${track}:${level}:${provider}:${baseUrl}:${CACHE_SCHEMA_VERSION}`;
    const cached = this.providerModelsCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < DualMindChatPanel.PROVIDER_MODELS_CACHE_TTL_MS) {
      log.debug({ cacheKey, modelCount: cached.models.length }, '[fetchProviderModels] cache hit');
      this.post({
        type: 'provider_models_fetched',
        track, level, provider,
        models: cached.models,
      });
      return;
    }

    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }

      // Qwen / 百炼（DashScope）：OpenAI 兼容的 /compatible-mode/v1/models 只返回
      // Qwen 自家模型，不包含平台上托管的三方模型（DeepSeek/GLM/Kimi/MiniMax 等）。
      // DashScope 原生 GET /api/v1/models 可以返回全部模型，但该端点在中国站需要
      // WorkspaceId、在国际站使用不同域名，无法从 compatible-mode 的 baseUrl 可靠推导。
      // 因此统一走兼容端点 + 静态列表合并的方式，保证三方模型始终可见。
      const url = `${baseUrl}/models`;
      log.info({ url, provider }, '[fetchProviderModels] fetching models');

      const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) {
        log.warn({ url, status: response.status, statusText: response.statusText }, '[fetchProviderModels] request failed');
        // 即使 API 拉取失败，也推送静态模型列表，让用户至少能看到可选模型
        const staticModels = PROVIDER_MODELS[provider as ProviderType];
        if (staticModels && staticModels.length > 0) {
          const models = staticModels.map((m) => ({ id: m.id, name: m.label }));
          this.providerModelsCache.set(cacheKey, { models, fetchedAt: Date.now() });
          this.post({ type: 'provider_models_fetched', track, level, provider, models });
        }
        return;
      }

      const data = await response.json() as { data?: Array<{ id?: string }> };
      const modelsArray = data?.data?.map((m) => m.id).filter((id): id is string => !!id) ?? [];
      let uniqueIds = [...new Set(modelsArray)];

      // DeepSeek 的 /v1/models 端点仍返回旧模型名（deepseek-chat/deepseek-reasoner），
      // 这些旧名已于 2026-07-24 停服。映射到 V4 模型名，并确保 V4 模型始终在列表中。
      if (provider === 'deepseek') {
        const mapped = uniqueIds.map((id) => DEEPSEEK_LEGACY_MODEL_MAP[id] ?? id);
        // 补充静态 V4 模型（API 可能不返回 V4 新名，导致下拉框无 V4 选项）
        const staticV4Ids = (PROVIDER_MODELS['deepseek'] ?? []).map((m) => m.id);
        uniqueIds = [...new Set([...mapped, ...staticV4Ids])];
      }

      // Qwen（百炼/DashScope）的 /models 端点只返回 Qwen 自家模型，不包含
      // 平台上托管的三方模型（DeepSeek/GLM/Kimi/MiniMax 等）。需要补充静态列表。
      if (provider === 'qwen') {
        const staticIds = (PROVIDER_MODELS['qwen'] ?? []).map((m) => m.id);
        uniqueIds = [...new Set([...uniqueIds, ...staticIds])];
      }

      if (uniqueIds.length === 0) {
        log.debug({ url }, '[fetchProviderModels] no models returned');
        return;
      }

      const models = uniqueIds.map((id) => ({ id, name: id }));

      // 仅当模型列表有变化时才推送 webview，避免每次切 provider 都触发不必要的重渲染。
      // 比较规则：模型 ID 集合的排序字符串一致即视为无变化（单 provider 下列表极少增减）。
      const oldFingerprint = cached?.models.map((m) => m.id).sort().join(',') ?? '';
      const newFingerprint = [...uniqueIds].sort().join(',');
      if (oldFingerprint === newFingerprint) {
        // 列表未变，仅刷新缓存时间戳，不推 webview
        this.providerModelsCache.set(cacheKey, { models: cached!.models, fetchedAt: Date.now() });
        log.debug({ provider, modelCount: models.length }, '[fetchProviderModels] models unchanged, cache refreshed');
        return;
      }

      // 更新缓存
      this.providerModelsCache.set(cacheKey, { models, fetchedAt: Date.now() });

      log.info({ provider, modelCount: models.length }, '[fetchProviderModels] success');
      this.post({
        type: 'provider_models_fetched',
        track, level, provider,
        models,
      });
    } catch (e) {
      log.warn({ err: String(e), provider, baseUrl }, '[fetchProviderModels] error');
    }
  }

  // ─── 联网搜索配置：推送 & 更新 ───

  /** 推送当前联网搜索配置到 webview */
  private pushSearchConfig(): void {
    const cfg = vscode.workspace.getConfiguration('devSeeker.webResearch');
    const tavilyKeys = cfg.get<string[]>('tavily.apiKeys') ?? [];
    const bochaKeys = cfg.get<string[]>('bocha.apiKeys') ?? [];
    const defaultProvider = cfg.get<string>('defaultProvider')?.trim() ?? 'auto';
    this.post({
      type: 'search_config',
      payload: { tavilyKeys, bochaKeys, defaultProvider },
    });
  }

  /** 处理 webview 发来的联网搜索配置单字段变更 */
  private handleUpdateSearchConfig(
    field: 'tavilyKeys' | 'bochaKeys' | 'defaultProvider',
    value: string | string[],
  ): void {
    const cfg = vscode.workspace.getConfiguration('devSeeker.webResearch');
    let configKey: string;
    let writeValue: unknown;

    switch (field) {
      case 'tavilyKeys':
        configKey = 'tavily.apiKeys';
        writeValue = Array.isArray(value)
          ? value.flatMap((v) => v.split('\n')).map((k) => k.trim()).filter(Boolean)
          : String(value).split('\n').map((k) => k.trim()).filter(Boolean);
        break;
      case 'bochaKeys':
        configKey = 'bocha.apiKeys';
        writeValue = Array.isArray(value)
          ? value.flatMap((v) => v.split('\n')).map((k) => k.trim()).filter(Boolean)
          : String(value).split('\n').map((k) => k.trim()).filter(Boolean);
        break;
      case 'defaultProvider':
        configKey = 'defaultProvider';
        writeValue = String(value).trim() || 'auto';
        break;
      default:
        return;
    }

    log.info({ field, configKey }, 'Updating search config');
    cfg.update(configKey, writeValue, vscode.ConfigurationTarget.Global).then(
      () => {
        this.pushSearchConfig();
      },
      (err: unknown) => {
        log.error({ err: String(err), configKey }, 'Failed to update search config');
      },
    );
  }

  // ─── 索引配置：推送 & 更新 ───

  /** 推送当前索引配置到 webview（显式配置用 inspect 读取，区分 vs package.json 默认值） */
  private pushEmbedConfig(): void {
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const explicit = (key: string): string | undefined =>
      cfg.inspect<string>(`codebaseIndex.${key}`)?.globalValue ??
      cfg.inspect<string>(`codebaseIndex.${key}`)?.workspaceValue;
    const resolved = resolveEffectiveEmbedProvider(cfg, {
      localOnnx: probeLocalOnnx(this.context.extensionPath),
    });
    this.post({
      type: 'embed_config',
      payload: {
        embedProvider: (cfg.get<string>('codebaseIndex.embedProvider', 'local-bert') || 'local-bert').trim(),
        effectiveEmbedProvider: resolved.provider,
        promotedByApiKey: resolved.promotedByApiKey,
        embedApiKeySet: (explicit('embedApiKey') ?? '') !== '',
        embedBaseUrl: explicit('embedBaseUrl') ?? '',
        embedModel: explicit('embedModel') ?? '',
        embedDimension: Number(explicit('embedDimension')) || 0,
        embedBatchSize: Number(explicit('embedBatchSize')) || 0,
        embedTimeoutMs: Number(explicit('embedTimeoutMs')) || 0,
      },
    });
  }

  // ─── 技能配置：推送 & 更新（设置页「技能」Tab） ───

  /**
   * 解析 `skills.defaultScope` 的实际落盘范围。
   *
   * - `auto`（默认）：跟随 `skills.enableGlobal` —— 用户级目录可用即 `global`，否则 `workspace`。
   *   这样「启用用户级技能目录」的用户不再需要额外改一个键，create_skill 才会默认写到用户级目录。
   * - 显式 `workspace` / `global`：原样返回。
   */
  private resolveSkillsDefaultScope(): 'workspace' | 'global' {
    const raw = vscode.workspace
      .getConfiguration('devSeeker')
      .get<string>('skills.defaultScope', 'auto');
    if (raw === 'workspace') return 'workspace';
    // 显式 global 但用户级目录被关闭时回落 workspace（与 CreateSkillTool 同口径）
    return this.globalSkillsRoot() ? 'global' : 'workspace';
  }

  /** 推送技能配置；`resolvedDir` 无论开关是否打开都回显，方便用户定位文件。 */
  private pushSkillsConfig(): void {
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const globalDir = (cfg.get<string>('skills.globalDir') ?? '').trim();
    const rawScope = cfg.get<string>('skills.defaultScope', 'auto');
    const payload: SkillsConfigPayload = {
      enableGlobal: cfg.get<boolean>('skills.enableGlobal', true),
      globalDir,
      defaultScope:
        rawScope === 'workspace' || rawScope === 'global' ? rawScope : 'auto',
      effectiveDefaultScope: this.resolveSkillsDefaultScope(),
      resolvedDir: resolveGlobalSkillsDir(globalDir),
    };
    this.post({ type: 'skills_config', payload });
  }

  /** 单字段更新技能配置（有 workspace 覆盖时写 workspace，否则写 Global，确保立即生效）。 */
  private handleUpdateSkillsConfig(
    field: 'enableGlobal' | 'globalDir' | 'defaultScope',
    value: string | boolean,
  ): void {
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const section = vscode.workspace.getConfiguration('devSeeker.skills');
    let writeValue: unknown;
    if (field === 'enableGlobal') {
      writeValue = value === true || value === 'true';
    } else if (field === 'defaultScope') {
      // auto 也要能落盘（表示"跟随 enableGlobal"），否则会被静默改写成 workspace
      writeValue = value === 'global' ? 'global' : value === 'auto' ? 'auto' : 'workspace';
    } else {
      writeValue = String(value ?? '').trim() || undefined;
    }
    let target = vscode.ConfigurationTarget.Global;
    try {
      const ins = typeof cfg.inspect === 'function' ? cfg.inspect(`skills.${field}`) : undefined;
      if (ins && (ins as { workspaceValue?: unknown }).workspaceValue !== undefined) {
        target = vscode.ConfigurationTarget.Workspace;
      }
    } catch {
      /* inspect 不可用时回退 Global */
    }
    log.info({ field, writeValue, target }, 'Updating skills config');
    const doUpdate = async (): Promise<void> => {
      try {
        await section.update(field, writeValue, target);
        // 目录/开关变化后下一次加载必须按新设置重建
        this.skillLoader = undefined;
        this.refreshGlobalSkillsWatcher();
        this.pushSkillsConfig();
        await this.pushSkillList();
      } catch (err: unknown) {
        log.error({ err: String(err), field }, 'Failed to update skills config');
        this.pushSkillsConfig();
      }
    };
    this.skillsConfigUpdateChain = this.skillsConfigUpdateChain.then(doUpdate, doUpdate);
  }

  private async waitForSkillsConfigUpdate(): Promise<void> {
    try {
      await this.skillsConfigUpdateChain;
    } catch {
      /* 链内已记录错误；等待方只需确保已落盘 */
    }
  }

  private async reloadSkills(): Promise<void> {
    // 先等配置落盘，避免「刚改完目录就点重新加载」仍扫描旧目录
    await this.waitForSkillsConfigUpdate();
    this.skillLoader = undefined;
    this.refreshGlobalSkillsWatcher();
    this.pushSkillsConfig();
    await this.pushSkillList();
    void vscode.window.showInformationMessage('技能目录已重新加载');
  }

  /** 在系统文件管理器中打开用户级技能目录（不存在则先创建）。 */
  private async openSkillsDir(): Promise<void> {
    await this.waitForSkillsConfigUpdate();
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const dir = resolveGlobalSkillsDir(cfg.get<string>('skills.globalDir'));
    try {
      await fs.mkdir(dir, { recursive: true });
      await vscode.env.openExternal(vscode.Uri.file(dir));
    } catch (e) {
      log.warn({ err: String(e), dir }, 'openSkillsDir failed');
      void vscode.window.showErrorMessage(`无法打开技能目录：${dir}`);
    }
  }

  /** 处理 webview 发来的索引配置单字段变更（空串 = 清除显式配置回落引擎默认；数字做合法性校验） */
  private handleUpdateEmbedConfig(
    field:
      | 'embedProvider'
      | 'embedApiKey'
      | 'embedBaseUrl'
      | 'embedModel'
      | 'embedDimension'
      | 'embedBatchSize'
      | 'embedTimeoutMs',
    value: string | number,
  ): void {
    const cfg = vscode.workspace.getConfiguration('devSeeker.codebaseIndex');
    let writeValue: unknown = value;
    if (field === 'embedDimension' || field === 'embedBatchSize' || field === 'embedTimeoutMs') {
      const n = typeof value === 'number' ? value : parseInt(value, 10);
      if (!Number.isFinite(n) || n <= 0) {
        log.warn({ field, value }, 'Ignoring invalid embed config input');
        this.pushEmbedConfig();
        return;
      }
      writeValue = n;
    } else if (typeof value === 'string') {
      writeValue = value.trim() || undefined;
    }
    log.info({ field, writeValue }, 'Updating embed config');
    cfg.update(field, writeValue, vscode.ConfigurationTarget.Global).then(
      () => {
        this.pushEmbedConfig();
      },
      (err: unknown) => {
        log.error({ err: String(err), field }, 'Failed to update embed config');
        this.pushEmbedConfig();
      },
    );
  }

  // ─── 审批策略：推送 & 更新 ───

  /** 推送当前生效审批策略到 webview（设置页「审批」Tab 数据源：默认表 + bash 命令级规则） */
  private pushApprovalPolicyConfig(): void {
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) {
      this.post({ type: 'approval_policy_config', payload: {
        fileExists: false,
        defaults: { ...DEFAULT_POLICY },
        bashRead: false,
        bashWrite: false,
      } });
      return;
    }
    void (async () => {
      let fileExists = true;
      const filePath = getDefaultPolicyPath(workspaceRoot);
      try {
        if (!filePath) {
          fileExists = false;
        } else {
          await vscode.workspace.fs.stat(vscode.Uri.file(filePath));
        }
      } catch {
        fileExists = false;
      }
      const cfg = await loadPolicyYaml(workspaceRoot);
      const defaults = { ...DEFAULT_POLICY, ...(cfg.defaults ?? {}) };
      const overrides = cfg.overrides ?? [];
      // 仅 command_policy=auto 的 UI 生成规则视为「已开启」；手写 deny/confirm 规则不误报为开启
      const bashRead = overrides.some(
        (o) => o.tool === 'bash' && o.command_safety === 'safe' && o.command_policy === 'auto',
      );
      const bashWrite = overrides.some(
        (o) => o.tool === 'bash' && o.command_safety === 'risky' && o.command_policy === 'auto',
      );
      this.post({
        type: 'approval_policy_config',
        payload: { fileExists, defaults, bashRead, bashWrite },
      });
    })().catch((e: unknown) => {
      log.warn({ err: String(e) }, 'pushApprovalPolicyConfig failed');
    });
  }

  // ─────────── 团队组建（FR-2 四阶段） ───────────

  /** 取本会话最后一条 assistant 的纯文本（用于解析组织架构方案） */
  private lastAssistantText(sessionId: string): string | null {
    try {
      const session = this.sessionStore.getSession(sessionId);
      const messages = (session?.messages ?? []) as ReadonlyArray<{
        role?: string;
        content?: unknown;
      }>;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.role !== 'assistant') continue;
        if (typeof m.content === 'string' && m.content.trim()) return m.content;
        // 多模态 content（数组）时取最后一个 text 块
        if (Array.isArray(m.content)) {
          for (let j = m.content.length - 1; j >= 0; j--) {
            const blk = m.content[j] as { type?: string; text?: string };
            if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
              return blk.text;
            }
          }
        }
      }
      return null;
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'lastAssistantText failed');
      return null;
    }
  }

  /** 工作事件类型 → 展示标题 */
  private static readonly WORK_EVENT_LABEL: Record<string, string> = {
    phase_change: '阶段变更',
    plan_change: '方案变更',
    decision: '裁决',
    blocker: '阻塞',
    steering: '追加指令',
    tool_call: '工具调用',
    state_change: '状态变更',
  };

  /** 推送工作事件列表（时间线「工作」泳道） */
  private pushWorkEvents(sessionId: string): void {
    const db = this.sqliteDb;
    if (!db) return;
    try {
      const events = new WorkEventStore(db).list(sessionId, { limit: 200 }).map((e) => ({
        eventId: e.eventId,
        type: e.type,
        ts: e.ts,
        title: DualMindChatPanel.WORK_EVENT_LABEL[e.type] ?? e.type,
        ...(typeof e.payload.to === 'string'
          ? { detail: `${String(e.payload.from ?? '')} → ${e.payload.to}` }
          : Object.keys(e.payload).length > 0
            ? { detail: JSON.stringify(e.payload).slice(0, 80) }
            : {}),
      }));
      this.post({ type: 'work_events_snapshot', sessionId, events });
    } catch (e) {
      log.warn({ err: String(e) }, 'pushWorkEvents failed');
    }
  }

  /** 记录工作事件（双泳道时间线用）。旁路实现：失败不影响主流程。 */
  private recordWorkEvent(
    sessionId: string,
    type: WorkEventType,
    payload: Record<string, unknown> = {},
  ): void {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return;
    try {
      const now = Date.now();
      new WorkEventStore(db).append({
        eventId: makeEventId(type, now),
        sessionId,
        agentId: 'leader',
        type,
        ts: now,
        payload,
      });
    } catch {
      // 记录失败不能影响对话
    }
    // 写完立即刷新时间线
    this.pushWorkEvents(sessionId);
  }

  /**
   * 创建群聊（FR-3.4）。
   *
   * `threadKey = group--<groupId>`：成员变化只改 `participants`，不改 key，
   * 保证历史不断（AC-3.4.2）。
   */
  private createGroup(
    name: string,
    memberIds: readonly string[],
  ): { groupId: string; threadKey: string; memberCount: number } | null {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return null;

    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => t.phase === 'executing');
    if (!team) return null; // 没有执行中的团队 → 不建群

    // 成员必须属于本团队（跨团队建群只会得到空群）
    const valid = new Set((team.members ?? []).map((m) => m.id));
    const members = memberIds.filter((id) => valid.has(id));
    if (members.length === 0) return null;

    const now = Date.now();
    const groupId = `g-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const threadKey = `group--${groupId}`;

    const leader = {
      id: team.leaderId, name: team.name, type: 'agent' as const, role: 'main' as const,
    };
    const participants = [
      leader,
      ...members.map((id) => {
        const rec = (team.members ?? []).find((m) => m.id === id);
        return {
          id, name: rec?.name ?? id, type: 'agent' as const, role: 'worker' as const,
        };
      }),
    ];

    try {
      const threads = new ThreadStore(db);
      threads.ensureThread({
        threadKey,
        sessionId,
        kind: 'group',
        mode: 'team',
        participants,
        group: { groupId, name, ownerId: team.leaderId },
        now,
      });

      // AC-3.4.3：建群本身写一条系统消息（可追溯）
      threads.appendMessage({
        threadKey,
        messageId: `sys-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ts: now,
        sender: leader,
        recipientIds: members,
        kind: 'system',
        content: {
          text: `${team.name} 创建了群聊「#${name}」，邀请：${participants.slice(1).map((p) => p.name).join('、')}`,
        },
        delivery: { priority: 'P3', requiresReply: false },
      });

      this.recordWorkEvent(sessionId, 'state_change', {
        teamId: team.teamId, kind: 'group_created', groupId, name, memberCount: participants.length,
      });
      this.pushThreads(sessionId);

      return { groupId, threadKey, memberCount: participants.length };
    } catch (e) {
      log.warn({ err: String(e), name }, 'createGroup failed');
      return null;
    }
  }

  /**
   * v2.8.8 · 团队评审群：每个团队一个固定群（主 agent + 全部子 agent）。
   *
   * 与用户手动建群的区别：
   *  - groupId 由 teamId 稳定派生（`review-<teamId>`），重开/重载复用同一线程；
   *  - 成员随团队增删自动同步（只纳入已创建成员，pending 不加入）；
   *  - 用户只读（发送在 handleSendThreadMessage 里拒绝）。
   */
  private teamReviewGroupId(teamId: string): string {
    return `review-${teamId}`;
  }

  /** 确保团队评审群存在并同步成员；返回 threadKey。 */
  private ensureTeamReviewGroup(team: TeamSnapshot): string | undefined {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return undefined;
    if (team.phase !== 'executing') return undefined;

    const sessionId = team.sessionId;
    const groupId = this.teamReviewGroupId(team.teamId);
    const threadKey = `group--${groupId}`;
    const members = (team.members ?? []).filter((m) => m.state !== 'pending');
    const leader = {
      id: team.leaderId,
      name: team.name,
      type: 'agent' as const,
      role: 'main' as const,
    };
    const desired = [
      leader,
      ...members.map((m) => ({
        id: m.id,
        name: m.name,
        type: 'agent' as const,
        role: 'worker' as const,
      })),
    ];

    try {
      const threads = new ThreadStore(db);
      const now = Date.now();
      const existing = threads.getThread(threadKey);

      if (!existing) {
        threads.ensureThread({
          threadKey,
          sessionId,
          kind: 'group',
          mode: 'team',
          participants: desired,
          group: { groupId, name: '团队评审', ownerId: team.leaderId },
          now,
        });
        threads.appendMessage({
          threadKey,
          messageId: `sys-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          ts: now,
          sender: leader,
          recipientIds: desired.filter((p) => p.id !== leader.id).map((p) => p.id),
          kind: 'system',
          content: { text: `${team.name} 创建了团队评审群（只读旁观；请通过主智能体表达意见）` },
          delivery: { priority: 'P3', requiresReply: false },
        });
        this.pushThreads(sessionId);
        return threadKey;
      }

      // 成员同步：只保留仍在本团队中的 worker，补齐新成员
      const existingIds = new Set(existing.participants.map((p) => p.id));
      const desiredIds = new Set(desired.map((p) => p.id));
      const added = desired.filter((p) => !existingIds.has(p.id));
      const removed = existing.participants.filter(
        (p) => p.role === 'worker' && !desiredIds.has(p.id),
      );
      if (added.length === 0 && removed.length === 0) return threadKey;

      const existingLeader = existing.participants.find((p) => p.role === 'main') ?? leader;
      const keptWorkers = existing.participants.filter(
        (p) => p.role === 'worker' && desiredIds.has(p.id),
      );
      threads.updateParticipants(threadKey, [existingLeader, ...keptWorkers, ...added], now);

      const parts: string[] = [];
      if (added.length) parts.push(`${added.map((r) => r.name).join('、')} 加入团队评审群`);
      if (removed.length) parts.push(`${removed.map((r) => r.name).join('、')} 退出团队评审群`);
      threads.appendMessage({
        threadKey,
        messageId: `sys-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ts: now,
        sender: existingLeader,
        recipientIds: [],
        kind: 'system',
        content: { text: parts.join('；') },
        delivery: { priority: 'P3', requiresReply: false },
      });
      this.pushThreads(sessionId);
      return threadKey;
    } catch (e) {
      log.warn({ err: String(e), teamId: team.teamId }, 'ensureTeamReviewGroup failed');
      return undefined;
    }
  }

  /** 打开团队评审群（不存在则先创建）。 */
  private handleOpenReviewGroup(sessionId: string, teamId: string): void {
    const sid = this.collabSessionId(sessionId);
    const team = this.teamStore?.list(sid).find((t) => t.teamId === teamId);
    if (!team) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId, action: 'hold', reason: '团队不存在（可能已删除）' },
      });
      return;
    }
    const threadKey = this.ensureTeamReviewGroup(team);
    if (!threadKey) {
      this.post({
        type: 'team_feedback_result',
        payload: {
          teamId,
          action: 'hold',
          reason: team.phase === 'executing' ? '评审群尚未就绪，请稍后重试' : '团队进入执行阶段后才有评审群',
        },
      });
      return;
    }
    this.pushThreads(sid);
    this.post({ type: 'open_thread', threadKey });
    this.handleGetThreadMessages(threadKey);
  }

  /**
   * v2.8.8 · 主智能体设置成员写作用域（空 = 只读）。
   *
   * 作用域属于分工，由 Leader 通过 `set_member_scope` 决定；用户不再手工编辑。
   * 不能靠改 sqlite：宿主持有团队内存快照，下一次落盘会覆盖外部修改。
   * 这里统一走宿主：落库 → 重新物化 AGENT.md（不覆盖手写文件）→ 丢弃旧运行时 → 推送快照。
   */
  private async handleSetMemberScope(req: {
    member: string;
    scope: string[];
    reason?: string;
    callerAgentId?: string;
  }): Promise<SetMemberScopeOutcome> {
    if (!readCollabConfig().enabled || this.effectiveCollabMode() !== 'team') {
      return { ok: false, message: 'set_member_scope 仅在团队模式可用（当前不是团队）' };
    }
    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0);
    if (!team?.members?.length) {
      return { ok: false, message: '当前没有执行中的团队或成员' };
    }
    // 只有 Leader 能调整作用域：成员 / 一次性子代理调用一律拒绝
    const caller = req.callerAgentId?.trim();
    if (caller && caller !== 'leader' && caller !== 'main' && caller !== team.leaderId) {
      return { ok: false, message: '只有主智能体可以设置成员写作用域' };
    }

    const members = team.members;
    const key = req.member.trim().toLowerCase();
    const idx = members.findIndex(
      (m, i) =>
        m.id.toLowerCase() === key ||
        m.name.toLowerCase() === key ||
        m.role.toLowerCase() === key ||
        memberAgentName(team.teamId, i + 1).toLowerCase() === key,
    );
    if (idx < 0) {
      return {
        ok: false,
        message: `未找到成员 "${req.member}"。可用成员：${members.map((m) => m.name).join('、')}`,
      };
    }
    const member = members[idx]!;

    const raw = (req.scope ?? []).flatMap((s) => String(s).split(/[,，\n]/));
    const cleaned = [...new Set(raw.map(normalizeScopeEntry).filter(Boolean))];
    const invalid = cleaned.find(
      (s) =>
        s === '.' ||
        s === '/' ||
        s === '**' ||
        s.startsWith('/') ||
        s.startsWith('../') ||
        s.includes('/../') ||
        /^[a-zA-Z]:\//.test(s),
    );
    if (invalid) {
      return {
        ok: false,
        message: `作用域非法：${invalid}（必须是相对工作区根的目录或 glob，不能是 '**' 或绝对路径）`,
      };
    }

    const nextMembers = members.map((m, i) =>
      i === idx
        ? { ...m, ...(cleaned.length > 0 ? { scope: cleaned } : { scope: undefined }) }
        : m,
    );
    const next = { ...team, members: nextMembers, memberIds: nextMembers.map((m) => m.id) };
    try {
      this.teamStore!.save(next, Date.now());
    } catch (e) {
      return { ok: false, message: `保存失败：${e instanceof Error ? e.message : String(e)}` };
    }

    this.materializeTeamMemberAgents(next);
    this.cancelPendingClarification(member.id);
    this.releaseMemberResources(member.id);
    this.memberRuntimes.dispose(member.id);
    this.memberRuntimeSignatures.delete(member.id);
    this.recordWorkEvent(sessionId, 'decision', {
      teamId: team.teamId,
      member: member.name,
      scope: cleaned.length > 0 ? cleaned.join('、') : '只读',
      reason: req.reason ?? '',
    });
    this.pushTeams(sessionId);

    const scopeText = cleaned.length > 0 ? cleaned.join('、') : '只读';
    return {
      ok: true,
      message: `已将 ${member.name} 的写作用域设为：${scopeText}（立即生效，下一次 assign_task 使用新权限）`,
      scope: cleaned,
    };
  }

  /**
   * 文本触发组建（AC-2.7.5）。
   *
   * @returns `true` = 已当作组建信号处理，调用方不应再走普通消息流程
   */
  private tryStartPlanningByText(text: string | undefined): boolean {
    const raw = (text ?? '').trim();
    if (!raw) return false;
    // 只在「说得很短」时当成指令：长段叙述里的“开始”通常是描述而非指令
    if (raw.length > 30) return false;
    if (!/开始组建|可以组建|组建吧|开始创建|开始吧|开始建团队/.test(raw)) return false;

    const store = this.teamStore;
    if (!store || !readCollabConfig().enabled) return false;
    const sessionId = this.currentSession?.id ?? 'default';
    const team = store.list(sessionId).find((t) => t.phase === 'requirement');
    if (!team) return false;

    this.handleTeamStartPlanning(sessionId, team.teamId);
    return true;
  }

  /**
   * 往已有群加人（AC-3.3.1 / AC-3.4.3）。
   *
   * `threadKey` 不变（`group--<groupId>`），只改 `participants`，
   * 再写一条系统消息让时间线可追溯。
   */
  private addGroupMembers(
    groupId: string,
    memberIds: readonly string[],
  ): { added: readonly string[]; memberCount: number } | null {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return null;

    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore?.list(sessionId).find((t) => t.phase === 'executing');
    if (!team) return null;

    const threadKey = `group--${groupId}`;
    try {
      const threads = new ThreadStore(db);
      const thread = threads.getThread(threadKey);
      if (!thread) return null;

      // 已有参与者 + 本团队成员才可加
      const teamMembers = team.members ?? [];
      const existing = new Set(thread.participants.map((p) => p.id));
      const toAdd = memberIds.filter((id) => {
        if (existing.has(id)) return false;
        return teamMembers.some((m) => m.id === id);
      });
      if (toAdd.length === 0) return null;

      const now = Date.now();
      const addedRecords = toAdd.map((id) => {
        const rec = teamMembers.find((m) => m.id === id);
        return { id, name: rec?.name ?? id, type: 'agent' as const, role: 'worker' as const };
      });
      const participants = [...thread.participants, ...addedRecords];

      threads.updateParticipants(threadKey, participants, now);

      // AC-3.4.3：成员变更写系统消息
      const leader = thread.participants.find((p) => p.role === 'main') ?? thread.participants[0];
      if (leader) {
        threads.appendMessage({
          threadKey,
          messageId: `sys-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          ts: now,
          sender: leader,
          recipientIds: participants.filter((p) => p.id !== leader.id).map((p) => p.id),
          kind: 'system',
          content: {
            text: `${addedRecords.map((r) => r.name).join('、')} 加入群聊`,
          },
          delivery: { priority: 'P3', requiresReply: false },
        });
      }

      this.recordWorkEvent(sessionId, 'state_change', {
        teamId: team.teamId, kind: 'group_members_added',
        groupId, added: addedRecords.map((r) => r.name),
      });
      this.pushThreads(sessionId);

      return { added: addedRecords.map((r) => r.id), memberCount: participants.length };
    } catch (e) {
      log.warn({ err: String(e), groupId }, 'addGroupMembers failed');
      return null;
    }
  }

  /**
   * 群改名（AC-3.4.2 / AC-11.2.2）。
   *
   * `threadKey` 不变（`group--<groupId>`），只改 `group_info.name`，
   * 再写一条系统消息让时间线可追溯。
   */
  private renameGroup(
    groupId: string,
    newName: string,
  ): { oldName: string; newName: string; threadKey: string } | null {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return null;

    const sessionId = this.currentSession?.id ?? 'default';
    const threadKey = `group--${groupId}`;
    try {
      const threads = new ThreadStore(db);
      const oldName = threads.renameGroup(threadKey, newName, Date.now());
      if (!oldName) return null;

      // 写系统消息：「X 将群名改为 Y」
      const thread = threads.getThread(threadKey);
      if (thread) {
        const leader = thread.participants.find((p) => p.role === 'main') ?? thread.participants[0];
        const now = Date.now();
        threads.appendMessage({
          threadKey,
          messageId: `sys-rename-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          ts: now,
          sender: leader,
          recipientIds: thread.participants.filter((p) => p.id !== leader.id).map((p) => p.id),
          kind: 'system',
          content: { text: `群名已从「${oldName}」改为「${newName}」` },
          delivery: { priority: 'P3', requiresReply: false },
        });
      }

      this.recordWorkEvent(sessionId, 'state_change', {
        teamId: '', kind: 'group_renamed', groupId, oldName, newName,
      });
      this.pushThreads(sessionId);

      return { oldName, newName, threadKey };
    } catch (e) {
      log.warn({ err: String(e), groupId, newName }, 'renameGroup failed');
      return null;
    }
  }

  /**
   * 扫描超时的 @ 义务并上报（AC-4.2.2）。
   *
   * 触发时机：侧栏拉数据时（`get_teams`）。这样无需常驻定时器，
   * 且用户打开侧栏就是在“看有没有事发生”，此时上报最合理。
   */
  private sweepExpiredObligations(sessionId: string): void {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return;
    try {
      const expired = new MentionObligationStore(db).escalateExpired(Date.now());
      if (expired.length === 0) return;
      for (const e of expired) {
        this.recordWorkEvent(sessionId, 'blocker', {
          teamId: '',
          kind: 'mention_timeout',
          mentionedAgentId: e.mentionedAgentId,
          threadKey: e.threadKey,
        });
      }
      this.post({
        type: 'team_feedback_result',
        payload: {
          teamId: '',
          action: 'hold',
          reason: `${expired.length} 条 @ 提及超过 60 秒未回应，已上报`,
        },
      });
    } catch (e) {
      log.warn({ err: String(e) }, 'sweepExpiredObligations failed');
    }
  }

  /** 导出协作记录（FR-9.3）：产物在 `<workspaceRoot>/.devseeker/exports/` */
  private async handleExportCollab(sessionId: string): Promise<void> {
    const db = this.sqliteDb;
    const store = this.teamStore;
    if (!db || !store) {
      this.post({ type: 'export_collab_result', ok: false, message: '存储未就绪，无法导出' });
      return;
    }
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) {
      this.post({ type: 'export_collab_result', ok: false, message: '未打开工作区，无法导出' });
      return;
    }

    try {
      const threads = new ThreadStore(db);
      const result = await exportCollab({
        sessionId,
        sessionTitle: this.currentSession?.title ?? sessionId,
        threadStore: threads,
        teamStore: store,
        outRoot: path.join(workspaceRoot, '.devseeker', 'exports'),
        // 影响判定存在 mailboxes.impact 上，按 messageId 反查
        lookupImpact: (messageId) => {
          try {
            const rows = db
              .prepare(`SELECT impact FROM mailboxes WHERE message_id = ? AND impact IS NOT NULL LIMIT 1`)
              .all(messageId) as Array<{ impact: string | null }>;
            return rows[0]?.impact ?? undefined;
          } catch {
            return undefined;
          }
        },
      });
      this.post({
        type: 'export_collab_result',
        ok: true,
        dir: result.dir,
        message: describeExport(result),
      });
    } catch (e) {
      log.warn({ err: String(e) }, 'export_collab failed');
      this.post({
        type: 'export_collab_result',
        ok: false,
        message: `导出失败：${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }

  /** v2.2.1 · 拉取某窗口的消息（FR-8.2：首屏最新一页 / 更早分页 / 空洞补拉） */
  private handleGetThreadMessages(
    threadKey: string,
    opts: { afterSeq?: number; beforeSeq?: number; limit?: number } = {},
  ): void {
    const db = this.sqliteDb;
    if (!db) return;
    try {
      const store = new ThreadStore(db);
      const thread = store.getThread(threadKey);
      if (!thread) {
        this.post({
          type: 'thread_messages',
          payload: {
            threadKey,
            sessionId: this.collabSessionId(),
            mode: 'replace',
            messages: [],
            totalCount: 0,
            hasMoreBefore: false,
          },
        });
        return;
      }

      // 窗口计算抽成纯函数：首屏取「最新一页」，而不是从 seq=1 开始的**最老**一页。
      const win = resolveMessageWindow({
        totalSeq: thread.seq,
        ...(opts.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
        ...(opts.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      });
      const page = store.getPage(threadKey, {
        ...(win.afterSeq !== undefined ? { afterSeq: win.afterSeq } : {}),
        ...(win.beforeSeq !== undefined ? { beforeSeq: win.beforeSeq } : {}),
        limit: win.limit,
      });

      this.post({
        type: 'thread_messages',
        payload: {
          threadKey,
          // v2.4.2 · 带上归属会话，前端丢弃切会话后迟到的回包
          sessionId: thread.sessionId,
          // v2.3.14 · 有游标（afterSeq 增量 / beforeSeq 载入更早）都走 append：
          // 旧实现对 beforeSeq 回 replace，会把缓冲整体换成更早那一页、丢掉新消息。
          mode: (opts.afterSeq !== undefined || opts.beforeSeq !== undefined) ? 'append' : 'replace',
          messages: page.messages.map((m) => ({
            messageId: m.messageId,
            seq: m.seq,
            senderId: m.sender.id,
            senderName: m.sender.name,
            text: m.content.text,
            ts: m.ts,
          })),
          totalCount: thread.seq,
          hasMoreBefore: page.hasMoreBefore,
        },
      });
    } catch (e) {
      log.warn({ err: String(e), threadKey }, 'handleGetThreadMessages failed');
    }
  }

  /** 推送线程列表快照（侧栏窗口列表数据源） */
  private pushThreads(sessionId: string): void {
    const db = this.sqliteDb;
    if (!db) return;
    try {
      const store = new ThreadStore(db);
      // v2.8.8 · 团队模式下不再展示「用户 ↔ 子 agent」的人机私聊（用户只与主 agent 交互）；
      // 历史行保留在库里，但侧栏窗口列表隐藏。专家模式的 人↔专家 不受影响。
      const threads = store
        .listThreads(sessionId)
        .filter(
          (t) =>
            !(
              t.kind === 'user-agent' &&
              t.mode === 'team' &&
              t.participants.some((p) => p.type === 'agent' && p.role === 'worker')
            ),
        )
        .map((t) => {
        // 取最后一条：afterSeq = seq - 1
        const last = store.getMessages(t.threadKey, { afterSeq: Math.max(0, t.seq - 1), limit: 1 })[0];
        const names = t.participants.map((p) => p.name);
        return {
          threadKey: t.threadKey,
          kind: t.kind,
          mode: t.mode,
          title: t.group ? `#${t.group.name}` : names.join(' ↔ '),
          participantNames: names,
          // v2.7.4 · 成员详情页用 id 定位「执行过程」
          participants: t.participants.map((p) => ({
            id: p.id,
            name: p.name,
            role: (p.role ?? 'worker') as 'main' | 'worker' | 'user',
          })),
          messageCount: t.seq,
          lastText: (last?.content.text ?? '').replace(/\s+/g, ' ').slice(0, 60),
          lastTs: last?.ts ?? t.updatedAt,
          // v2.2.1 · 超过一页就标“按需加载”（FR-8.1 R2），不在快照里推全量
          hasMore: t.seq > THREAD_MESSAGE_PAGE,
        };
      });
      this.post({ type: 'threads_snapshot', sessionId, threads });
    } catch (e) {
      log.warn({ err: String(e) }, 'pushThreads failed');
    }
  }

  /**
   * v2.3.1 · 协作数据到底属于哪个会话。
   *
   * UI 在“还没有会话”时会兑底发 `'default'`（见 `App.tsx` 的 `sidebarSessionId`）；
   * 但第一条消息一到，`startTask` 就会新建 `s-xxx` 会话，之后宿主全按新 id 读写，
   * 团队就留在 `'default'` 里——表现就是「点了创建但侧栏什么都不出现」。
   *
   * 所以以**宿主的 currentSession 为准**：只要宿主已有会话，就忽略 UI 传来的 id。
   */
  private collabSessionId(preferred?: string): string {
    if (this.currentSession) return this.currentSession.id;
    // v2.3.5 · 读侧兼顾“重载后还没有当前会话”：
    // 2.3.1 之后协作数据都存在真实会话里，而重载后 `currentSession` 是 undefined，
    // UI 只能发 'default' —— 不兜底最近会话的话，侧栏会一直空到用户手点历史会话。
    // 注意：这里只读，**不**设置 currentSession（不改变“不自动恢复会话”的既有语义）。
    let latest: string | undefined;
    try {
      latest = this.sessionStore.listSessions()[0]?.id;
    } catch {
      latest = undefined;
    }
    return resolveCollabSessionId(undefined, latest ?? preferred);
  }

  /**
   * v2.4.2 · 本地缓冲缓存归属哪个会话。
   *
   * 与 `collabSessionId()` 的差别：缓存消息可能来自**已经切走**的会话
   * （淘汰发生在切会话之前，IPC 在之后才到），所以前端的真实 id 优先；
   * 只有它还是 `'default'`（UI 无会话时的兑底）才回落到宿主当前会话。
   */
  private spillSessionId(preferred?: string): string {
    if (preferred && preferred !== 'default') return preferred;
    return this.collabSessionId(preferred);
  }

  /**
   * v1.6 · 主 loop 的通信工具模式门。
   *
   * 之前 `MODE_CAPABILITIES` 只对子代理与 `guardCollabSend` 生效，
   * 主智能体在专家模式仍能建群/派生群发；这里按同一张矩阵拦住。
   * 关闭协作时直接放行（契约 C8：关闭态零变化）。
   */
  private isCommToolAllowed(name: string): boolean {
    if (!isCommTool(name)) return true;
    if (!readCollabConfig().enabled) return true;
    return canUseCommTool(name, this.effectiveCollabMode(), 'main');
  }

  /** 推送团队列表快照（组织架构视图数据源） */
  private pushTeams(sessionId: string): void {
    const store = this.teamStore;
    if (!store) return; // initDb 未完成，静默跳过

    // 注意：认领（adopt）**不在这里**做。侧栏刷新是高频读路径，
    // 读接口写库会把“另一个窗口正在用的数据”搬走（评审 S3）。
    // 认领只挂在会话生命周期点：ensureCollabSession / startTask 预创建 / handleLoadSession。
    const maxSubAgents = readCollabConfig().maxSubAgents;
    // v2.9.2 · 团队级忙碌状态：汇总成员未完成任务数（queued+running）
    const taskStore = this.getMemberTaskStore();
    const teams = store.list(sessionId).map((t) => {
      const pendingTaskCount =
        t.phase === 'executing' && taskStore
          ? taskStore.countOpenTeam(t.teamId)
          : 0;
      return {
        teamId: t.teamId,
        name: t.name,
        leaderId: t.leaderId,
        phase: t.phase,
        memberIds: t.memberIds,
        maxSubAgents,
        pendingTaskCount,
        ...(t.members
          ? {
              members: t.members.map((m) => ({
                id: m.id,
                name: m.name,
                role: m.role,
                state: m.state,
                ...(m.scope && m.scope.length > 0 ? { scope: m.scope } : {}),
              })),
            }
          : {}),
        ...(t.plan ? { planVersion: t.plan.version } : {}),
      };
    });
    // v2.7.5 · 其它会话里仍在执行的团队：当前会话为空时侧栏给「切回」提示，
    // 避免"重载后第一条消息新建会话 → 旧团队看起来凭空消失"（数据其实还在）。
    let otherExecutingTeams: Array<{
      teamId: string;
      name: string;
      sessionId: string;
      sessionTitle?: string;
    }> = [];
    if (readCollabConfig().enabled) {
      try {
        otherExecutingTeams = store
          .listExecutingAcrossSessions(20)
          .filter((t) => t.sessionId !== sessionId)
          .slice(0, 3)
          .map((t) => {
            const title = this.sessionStore.getSession(t.sessionId)?.title;
            return {
              teamId: t.teamId,
              name: t.name,
              sessionId: t.sessionId,
              ...(title ? { sessionTitle: title } : {}),
            };
          });
      } catch {
        otherExecutingTeams = [];
      }
    }
    this.post({
      type: 'teams_snapshot',
      sessionId,
      teams,
      ...(otherExecutingTeams.length > 0 ? { otherExecutingTeams } : {}),
    });
    // v2.1.8 · 顺带恢复进度区（只在内存里没有该团队时读一次，幂等）
    this.restoreProgressSnapshots(sessionId);
    // v2.1.9 · 收件箱徽标（Leader 待处理数，计数未变则不推）
    this.pushCollabInbox(sessionId);
  }

  /**
   * v2.1.9 · 推送「Leader 待处理消息数」（FR-8.3：侧栏可见、不弹窗）。
   *
   * 场景：Leader 空闲时子代理的请示会堆在 `mailboxes` 里，要等下一次任务
   * 第 1 轮才被消费。没有徽标的话用户完全看不出“有东西卡着”。
   */
  private pushCollabInbox(sessionId: string): void {
    if (!readCollabConfig().enabled) return;
    const db = this.sqliteDb;
    if (!db) return;
    try {
      const inbox = new Mailbox(db, true).pendingByThread('leader');
      if (inbox.total === this.lastInboxTotal) return;
      this.lastInboxTotal = inbox.total;
      this.post({
        type: 'collab_inbox',
        payload: {
          sessionId,
          leaderPending: inbox.total,
          byThread: inbox.byThread,
        },
      });
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'pushCollabInbox failed');
    }
  }

  /**
   * v2.1.2 · 当前生效的协作模式。
   *
   * 优先级：内部覆盖（团队创建）> UI 选择 > 配置默认值。
   * 所有 `can()` / 发送守卫 / `delegateContext` 必须先走这里，
   * 避免各处自行拼 `collabModeOverride ?? cfg.mode` 而漏掉 UI 选择。
   */
  private effectiveCollabMode(): 'qa' | 'expert' | 'team' {
    const cfg = readCollabConfig();
    // v1.6 · override 残留兑底：不再有执行中团队时忽略 team override，
    // 避免团队结束后宿主长期停留在 team 模式。
    const override = this.collabModeOverride === 'team' && !this.hasExecutingTeam()
      ? null
      : this.collabModeOverride;
    return resolveEffectiveCollabMode({
      override,
      runtime: this.runtimeCollabMode,
      enabled: cfg.enabled,
      configMode: cfg.mode,
    });
  }

  /**
   * v1.6 · 当前会话是否有执行中的团队。
   *
   * 用于团队执行期间保留 team override（不让模式收窄把协作链路掐断）。
   * v2.6 · 已不再用它拒绝降级——降级改为把成员转 `paused`（FR-1.4 R2）。
   */
  private hasExecutingTeam(): boolean {
    try {
      const sid = this.currentSession?.id ?? 'default';
      return (this.teamStore?.list(sid) ?? []).some((t) => t.phase === 'executing');
    } catch {
      return false;
    }
  }
  
  /**
   * v2.6 · 是否存在「还有在岗成员」的执行中团队。
   *
   * 与 `hasExecutingTeam` 的区别：切到专家模式后团队仍是 executing，但成员全部 `paused`。
   * 这时再把模式强制回 team 等于把用户的显式选择抹掉（FR-1.4 R2），所以恢复 override
   * 只应发生在「确实还有 active 成员」时。
   */
  private hasRunningTeamMembers(): boolean {
    try {
      const sid = this.currentSession?.id ?? 'default';
      return (this.teamStore?.list(sid) ?? []).some(
        (t) => t.phase === 'executing' && (t.members ?? []).some((m) => m.state === 'active'),
      );
    } catch {
      return false;
    }
  }

  /**
   * v2.6 · 统一解析「可续跑的 agent」：先看全局续跑注册表，再看会话内的成员续跑表。
   *
   * 两处都查是为了让团队成员在团队存续期内始终可达（`continuableRegistry`
   * 只保留 5 分钟，长任务里成员早就过期了）。
   */
  private findMemberResumer(agentId: string): {
    readonly resume: (message: string) => Promise<{ summary: string; toolCalls: number }>;
    readonly description: string;
    readonly agentId?: string;
  } | undefined {
    // v3.1.0 · 常驻成员优先：群聊/线程派发直接走 MemberRuntime，不再依赖旧的
    // continuableRegistry（它只认识 AgentTool.onSpawned 的一次性子代理）。
    const runtime = this.memberRuntimes.get(agentId);
    if (runtime) {
      return {
        description: runtime.displayName,
        agentId: runtime.agentId,
        resume: async (message: string) => {
          const task: MemberTask = {
            id: `mresume-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            prompt: message,
            kind: 'message',
            createdAt: Date.now(),
            delivery: 'caller',
          };
          const r = await runtime.submitAndWait(task);
          if (r.needsClarification) {
            return { summary: r.error ?? '成员需要澄清并已暂停，请等待其问题后答复。', toolCalls: 0 };
          }
          return {
            summary: r.ok ? r.summary || '（成员未返回摘要）' : `成员执行失败：${r.error ?? '未知错误'}`,
            toolCalls: 0,
          };
        },
      };
    }
    const entry = continuableRegistry.find(agentId);
    if (entry) return { resume: entry.resume, description: entry.description, agentId };
    const mine = this.memberResumers.get(agentId);
    if (mine && mine.sessionId === (this.currentSession?.id ?? 'default')) {
      return { resume: mine.resume, description: mine.description, agentId };
    }
    return undefined;
  }

  /** v3.1.0 · 群聊首次派发时按需激活常驻成员运行时。 */
  private async ensureRuntimeForTeamMember(
    team: TeamSnapshot,
    member: TeamMemberRecord,
  ): Promise<MemberRuntime | undefined> {
    const existing = this.memberRuntimes.get(member.id);
    if (existing) return existing;
    const index = (team.members ?? []).findIndex((m) => m.id === member.id);
    if (index < 0) return undefined;
    const agentName = memberAgentName(team.teamId, index + 1);
    this.ensureMemberAgentsFresh(team);
    let def = (await this.getSubagentRegistry())?.resolve(agentName);
    if (!def) {
      this.materializeTeamMemberAgents(team);
      def = (await this.getSubagentRegistry())?.resolve(agentName);
    }
    if (!def) {
      this.agentLoader?.invalidate();
      def = (await this.getSubagentRegistry())?.resolve(agentName);
    }
    if (!def) return undefined;
    try {
      return await this.ensureMemberRuntime(member, agentName, def, team.teamId);
    } catch (e) {
      log.warn({ err: String(e), member: member.name }, 'ensureRuntimeForTeamMember failed');
      return undefined;
    }
  }

  /**
   * v2.6 · FR-1.4 R2：离开团队模式时把成员从 `active` 置为 `paused`（保留记录）。
   *
   * 对所有「执行中」的团队生效：一次可能有多个团队在跑（FR-13 多团队），
   * 用户切走模式意味着它们都该停手。
   *
   * @returns 实际改动的成员数（0 = 无需提示）
   */
  private pauseActiveMembers(sessionId: string): number {
    const store = this.teamStore;
    if (!store) return 0;
    let changed = 0;
    try {
      for (const team of store.list(sessionId)) {
        if (team.phase !== 'executing') continue;
        const r = pauseTeamMembers(team);
        if (r.changed > 0) {
          store.save(r.team, Date.now());
          changed += r.changed;
        }
      }
      if (changed > 0) this.pushTeams(sessionId);
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'pauseActiveMembers failed');
    }
    return changed;
  }
  
  /**
   * v2.6 · FR-1.4 R2 / AC-1.4.2：切回团队时把 `paused` 成员恢复为 `active`。
   *
   * `pending` 成员不动：它们还没被创建过，恢复后仍等 Leader 派发。
   */
  private resumePausedMembers(sessionId: string): number {
    const store = this.teamStore;
    if (!store) return 0;
    let changed = 0;
    try {
      for (const team of store.list(sessionId)) {
        if (team.phase !== 'executing') continue;
        const r = resumeTeamMembers(team);
        if (r.changed > 0) {
          store.save(r.team, Date.now());
          changed += r.changed;
        }
      }
      if (changed > 0) this.pushTeams(sessionId);
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'resumePausedMembers failed');
    }
    return changed;
  }

  /**
   * v2.1.3 · 轮边界安全点（设计 §6.3 SP-1）：消费某 agent 的协作邮箱。
   *
   * 返回尾部注入块（`<chat_injection>` XML，设计 §6.7）；无消息时返回 null。
   *
   * 三道闸在消费时生效：
   * - 机制③：P2 配额用尽 → 本轮只取 P0/P1，其余降级为 digested；
   * - 机制②去重与⑥义务上限在**发送时**已拦，这里不再重复判；
   * - 合并窗口统一取 `AntiOscillation.coalesceWindowMs`（800ms）。
   */
  private drainAgentMailbox(agentId: string, turn: number): string | null {
    try {
      const db = this.sqliteDb;
      if (!db || !readCollabConfig().enabled) return null;

      const now = Date.now();
      // v2.1.4 · 义务超时扫描：挂在安全点上，按 30s 节流（设计 §6.9 的等价实现）。
      // 不注册定时器（契约 C6），但也不再依赖“用户打开侧栏”。
      this.maybeSweepObligations(this.currentSession?.id ?? 'default', now);

      const hasInformQuota = this.antiOscillation.peekInformQuota(agentId, turn);

      // v2.1.4 · 唯一 drain 实现：用 `CollabBridge`（含 context-budget 压缩 + XML 渲染）。
      // panel 不再自己拼注入块，避免两套实现抢同一张表。
      const bridge = new CollabBridge({
        mailbox: new Mailbox(db, true),
        threadStore: new ThreadStore(db),
        maxItems: 6,
        coalesceWindowMs: this.antiOscillation.coalesceWindowMs,
        budgeter: this.contextBudgeter,
      });

      const built = bridge.buildSteering(agentId, turn, {
        allowPriorities: hasInformQuota ? ['P0', 'P1', 'P2'] : ['P0', 'P1'],
      });
      if (!built) return null;

      bridge.markConsumed(
        agentId,
        built,
        built.impact ? serializeImpact(built.impact) : undefined,
      );

      // 真的取到 P2 才扣配额（空批次不扣）
      if (hasInformQuota && built.hasInform) {
        this.antiOscillation.recordInformConsume(agentId, turn);
      }

      // v2.1.9 · 消费后刷新徽标（计数下降 = 用户能看到“已处理”）
      this.pushCollabInbox(this.currentSession?.id ?? 'default');

      return built.text.length > 0 ? built.text : null;
    } catch (e) {
      log.warn({ err: String(e), agentId, turn }, 'drainAgentMailbox failed');
      return null;
    }
  }

  /**
   * v2.1.7 · 推送团队进度（设计 §6.11 / FR-7）。
   *
   * 节流完全交给 `progress.ts` 的 `shouldPublish()`：
   * - 首次 → 推；
   * - `phase_change` / `plan_change` / `agent_blocked` → 推（关键节点无视节流）；
   * - 摘要变化 → 推；
   * - 百分比变化 ≥5 → 推；小于 5 则需距上次 ≥30s。
   *
   * 这里只负责：夹取值、截摘要、存「上次已推」快照。
   */
  private publishProgress(
    sessionId: string,
    teamId: string,
    next: { percent: number; summary: string; reason?: ProgressReason },
  ): void {
    if (!readCollabConfig().enabled) return;
    const report: ProgressReport = {
      sessionId,
      teamId,
      percent: clampPercent(next.percent),
      summary: trimSummary(next.summary),
      updatedAt: Date.now(),
      ...(next.reason ? { reason: next.reason } : {}),
    };

    const prev = this.lastProgress.get(teamId);
    if (!shouldPublish(prev, report)) return;
    this.lastProgress.set(teamId, report);

    // v2.1.8 · 落库（设计 §6.11）：重启后能恢复进度区，而不是退回空白。
    // 复用 `meta` 表（键 `progress.<teamId>`），零 schema 变更。
    const db = this.sqliteDb;
    if (db) {
      try {
        saveProgressSnapshot(db, report);
      } catch (e) {
        log.warn({ err: String(e), teamId }, 'saveProgressSnapshot failed');
      }
    }

    this.post({
      type: 'progress_snapshot',
      payload: {
        teamId: report.teamId,
        percent: report.percent,
        summary: report.summary,
        updatedAt: report.updatedAt,
      },
    });
  }

  /**
   * v2.1.7 · 任务收尾时的进度兜底（设计 §6.11：任务结束应更新）. 
   *
   * 不覆盖 Leader 自己的文案：只要本轮 Leader 调过 `report_progress`，就完全交给它。
   */
  private finalizeTeamProgress(): void {
    if (!readCollabConfig().enabled) return;
    if (this.progressReportedForTask) return;
    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore?.list(sessionId).find((t) => t.phase === 'executing');
    if (!team) return;
    const prev = this.lastProgress.get(team.teamId);
    this.publishProgress(sessionId, team.teamId, {
      percent: prev?.percent ?? 0,
      summary: '本轮任务结束（Leader 未上报进度）',
      reason: 'finished',
    });
  }

  /**
   * v2.1.8 · 从 `meta` 恢复尚未推过的团队进度（重启 / 新窗口场景）。
   *
   * 只在 `lastProgress` 里没有该团队时读一次 —— 已有内存快照就不拿旧数据覆盖。
   */
  private restoreProgressSnapshots(sessionId: string): void {
    if (!readCollabConfig().enabled) return;
    const db = this.sqliteDb;
    if (!db) return;
    try {
      for (const team of this.teamStore?.list(sessionId) ?? []) {
        if (this.lastProgress.has(team.teamId)) continue;
        const saved = readProgressSnapshot(db, team.teamId, sessionId);
        if (!saved) continue;
        this.lastProgress.set(team.teamId, saved);
        this.post({
          type: 'progress_snapshot',
          payload: {
            teamId: saved.teamId,
            percent: saved.percent,
            summary: saved.summary,
            updatedAt: saved.updatedAt,
          },
        });
      }
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'restoreProgressSnapshots failed');
    }
  }

  /**
   * v2.1.7 · `report_progress` 工具的落地实现。
   *
   * 只在「有执行中团队」时接受上报；否则把原因回给模型（不静默丢弃）。
   */
  private reportTeamProgress(
    percent: number,
    summary: string,
  ): { ok: true } | { ok: false; reason: string } {
    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore?.list(sessionId).find((t) => t.phase === 'executing');
    if (!team) {
      return { ok: false, reason: '当前没有执行中的团队，进度上报仅用于团队模式' };
    }
    this.progressReportedForTask = true;
    this.publishProgress(sessionId, team.teamId, { percent, summary, reason: 'manual' });
    return { ok: true };
  }

  /**
   * v2.1.4 · 协作邮箱清理（事件驱动，不注册定时器）。
   *
   * 只在启动与任务收尾两个时机跑：清掉已结算的旧行与长期未消费的 P3，
   * **不动 queued 的 P0/P1/P2**（那是还没被模型看到的消息）。
   */
  private gcCollabMailbox(): void {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return;
    try {
      const res = new Mailbox(db, true).gc({ now: Date.now() });
      const total = res.deletedSettled + res.deletedStaleP3 + res.deletedOverCap;
      if (total > 0) log.info(res, 'collab mailbox gc');
    } catch (e) {
      log.warn({ err: String(e) }, 'gcCollabMailbox failed');
    }
  }

  /**
   * v2.1.4 · 义务超时扫描的节流入口（设计 §6.9 的 30s 语义，但不注册定时器）。
   *
   * 调用点在安全点上（每轮一次），靠时间戳节流到 30s。
   */
  private maybeSweepObligations(sessionId: string, now: number): void {
    if (now - this.lastObligationSweepAt < 30_000) return;
    this.lastObligationSweepAt = now;
    this.sweepExpiredObligations(sessionId);
  }

  /**
   * v2.1.2 · 子智能体数量守卫（FR-12.2 / 设计 §7.5.3）。
   *
   * 只数 `worker`，Leader 不计；已终止但未移除的成员仍计入（防止不断建完再建绕过上限）。
   * 关闭态/非 team 模式一律放行（零变化）。
   */
  private guardCollabSpawn(info?: { readonly subagentType?: string }): { allowed: boolean; reason?: string } {
    try {
      // v3.9.7 · 只读模式/团队 Leader 不得通过可写子代理穿透：
      // Agent→Implement 会绕过 Mode 的工具白名单与 teamLeaderNoEdit。
      if (info?.subagentType && isWriterSubagentType(info.subagentType)) {
        const currentMode = this.modeManager.getCurrent();
        if (currentMode === 'plan' || currentMode === 'ask') {
          return {
            allowed: false,
            reason: `${currentMode === 'ask' ? '问答' : '规划'}模式只读：不能派发可写子代理（Implement）`,
          };
        }
        if (readCollabConfig().enabled && this.effectiveCollabMode() === 'team') {
          return {
            allowed: false,
            reason: '团队模式下 Leader 只负责调度，不能派发可写子代理；请通过 assign_task 交给成员执行',
          };
        }
      }
      if (!readCollabConfig().enabled) return { allowed: true };
      const mode = this.effectiveCollabMode();
      if (mode === 'qa') {
        return { allowed: false, reason: '当前为智能问答模式（只读），如需派发子智能体请切到专家/团队模式' };
      }
      // v2.6 · FR-1.4 R2：已暂停的成员不允许再被派发。
      // 不做这道闸的话，专家模式（canSpawn=true）仍可把 paused 成员重新拉起来干活，
      // 而它明明显示「已暂停」——状态机形同虚设。
      if (info?.subagentType) {
        const rec = this.resolveTeamMemberRecord({ subagentType: info.subagentType, description: '' });
        if (rec?.state === 'paused') {
          return {
            allowed: false,
            reason: `${rec.name} 已暂停（当前不是团队模式），切回团队模式后可继续派发`,
          };
        }
      }
      // v2.8.5 · 团队成员是常驻专家：Agent 一次性派发会让它绕过任务队列与跨任务上下文，
      // 统一改走 assign_task（成员名/id 都可寻址）。
      if (
        mode === 'team' &&
        info?.subagentType &&
        /^team[a-z0-9]+-expert\d+$/i.test(info.subagentType.trim())
      ) {
        return {
          allowed: false,
          reason: '团队成员是常驻专家，请用 assign_task 投递任务（不要用 Agent 一次性派发）',
        };
      }
      // v1.6 · 专家模式只允许临时**只读**子代理：Implement 会取回编辑工具
      if (mode === 'expert' && info?.subagentType && isWriterSubagentType(info.subagentType)) {
        return {
          allowed: false,
          reason: '专家模式只允许派临时只读子代理（Implement 可写，请切到团队模式）',
        };
      }
      const sessionId = this.currentSession?.id ?? 'default';
      const teams = this.teamStore?.list(sessionId) ?? [];
      // 取当前团队（执行中优先，否则最新一个）
      const team = teams.find((t) => t.phase === 'executing') ?? teams[0];
      // v2.1.6 · 计口径分两种：
      // - 团队模式：只数已开启的成员（`active`）；
      // - 专家模式（通常无团队）：用可继续子代理在册数 —— 否则“数量上限”在专家模式形同虚设。
      // v2.6 · paused 成员仍在「已创建」之列，必须计入上限：
      // 只数 active 的话「切专家 → 派满临时子代理 → 切回团队 → 再派满」就能翻倍。
      const currentCount = team
        ? (team.members ?? []).filter((m) => m.state !== 'pending').length
        : continuableRegistry.listActive().length;
      const cfg = readCollabConfig();
      const verdict = guardCreateSubAgent({
        currentCount,
        maxSubAgents: cfg.maxSubAgents,
        // 派发入口只可能是主 loop（Leader）
        requesterRole: 'main',
        depth: 0,
        maxDepth: MAX_DELEGATION_DEPTH,
      });
      return verdict.allowed ? { allowed: true } : { allowed: false, reason: verdict.reason };
    } catch (e) {
      log.warn({ err: String(e) }, 'guardCollabSpawn failed; allow');
      return { allowed: true };
    }
  }

  /**
   * v2.1.2 · 发送守卫（设计 §7.3）。
   *
   * 作用域、频率、长度与优先级降级全走 `collab/send-guard.ts` 的 `guardSend()`，
   * 这里只负责组装上下文（当前模式 / 同团队名单 / 60s 窗口计数）。
   */
  private guardCollabSend(
    from: string,
    to: string,
    message: string,
  ): { allowed: boolean; reason?: string } {
    try {
      if (!readCollabConfig().enabled) return { allowed: true };
      const mode = this.effectiveCollabMode();
      const sessionId = this.currentSession?.id ?? 'default';
      const db = this.sqliteDb;
      const team = this.teamStore?.list(sessionId).find((t) => t.phase === 'executing');
      const memberIds = (team?.members ?? []).map((m) => m.id);
      const senderIsLeader = from === 'leader' || from === 'main' || from === '主智能体';
      // v1.6 · 模式能力门：专家模式 = 单专家、无协作（FR-11.1 R1 / FR-11.2 R1）。
      // 没有这道门，§MODE_CAPABILITIES 的 canDirectMessage/canGroup 只对子代理生效，
      // 主智能体在专家模式仍能建群/互发消息，文档与实现就对不上。
      if (!canUseCommTool('send_message', mode, senderIsLeader ? 'main' : 'worker')) {
        return {
          allowed: false,
          reason: '当前模式不允许智能体间通信（专家模式无协作；如需团队协作请切到团队模式）',
        };
      }
      // v2.3.10 · 群聊目标：仍限 Leader，但**不再提前放行** —— 后面的频率/去重/防震荡照样生效
      const isGroupTarget = to.startsWith('group--');
      if (isGroupTarget && !senderIsLeader) {
        // v2.7.3 · 成员可以在**自己所在的群**发言（FR-11.2 R4），但不能发到别的群
        let isGroupMember = false;
        if (db) {
          try {
            const th = new ThreadStore(db).getThread(to);
            isGroupMember = th?.participants.some((p) => p.id === from) === true;
          } catch { /* 读失败按非成员处理 */ }
        }
        if (!isGroupMember) {
          return {
            allowed: false,
            reason: '只有主智能体或该群成员可以向这个群发言（FR-3.4 / FR-11.2 R4）',
          };
        }
      }
      const sender = {
        id: from,
        role: (senderIsLeader ? 'main' : 'worker') as 'main' | 'worker',
      };
      const now = Date.now();

      // 收件人归一：团队快照里的 Leader 是 `leader-team-xxx`，而工具层
      // （`send_message` 说明 / `findRunningAgent`）统一用字面量 `'leader'`。
      // 不做归一会让作用域校验把每一条「子→主」消息都拒掉。
      const LEADER_ALIASES = new Set(['leader', 'main', '主智能体']);
      if (team) LEADER_ALIASES.add(team.leaderId);
      const isLeaderRecipient = LEADER_ALIASES.has(to);

      // v2.6 · FR-1.4 R2：被暂停的成员不接收新消息。
      // 不拦的话，专家模式下仍能 resume 一个「已暂停」的成员，状态机形同虚设。
      if (isMemberPaused(team, to)) {
        return {
          allowed: false,
          reason: `${to} 已暂停（当前不是团队模式），切回团队模式后可继续派发`,
        };
      }

      // v2.1.3 · 对聊刹车：挂起中的一对直接拒（避免刷屏，设计 §6.6）
      if (!senderIsLeader || !isLeaderRecipient) {
        if (this.antiOscillation.isPairPaused(sender.id, to, now)) {
          return {
            allowed: false,
            reason: `${sender.id} 与 ${to} 的对话已因连续往返过多被挂起，请等待或由 Leader 介入`,
          };
        }
      }

      // v2.1.3 · 防震荡机制⑥：未完成 @ 义务超限 → 不再发新消息
      if (db) {
        try {
          const pending = new MentionObligationStore(db).pendingCount(sender.id);
          if (!this.antiOscillation.allowsNewMessage(pending)) {
            return {
              allowed: false,
              reason: `未完成回复义务已达上限（${pending} 条），请先回应再发新消息`,
            };
          }
        } catch { /* 义务表不可用时忽略该闸 */ }
      }

      const verdict = guardSend({
        sender,
        recipients: [to],
        mode,
        // 有团队时按团队名单做作用域校验；Leader 的所有别名都要算“在团内”
        // v2.3.10 · 群目标把群键自身也算作合法收件人（否则作用域闸会拒掉群发）
        teamMemberIds: team
          ? [...memberIds, sender.id, ...LEADER_ALIASES, ...(isGroupTarget ? [to] : [])]
          : [to, sender.id],
        priority: 'P2',
        textLength: message.length,
        recentOutboundCount: this.outboundCounter.count(sender.id, now),
      });

      if (!verdict.allowed) return { allowed: false, reason: verdict.reason };

      // v2.1.3 · 防震荡机制②：同源去重。
      // **必须放在其他闸之后** —— isDuplicate 会写入 seen 表；
      // 若先判重、后被作用域/频率拒绝，模型换轮重试会被误判为“已发过”。
      if (this.antiOscillation.isDuplicate({
        senderId: sender.id,
        recipientId: to,
        text: message,
        now,
      })) {
        return { allowed: false, reason: '同一条消息 5 分钟内已发过（防刷屏）' };
      }

      this.outboundCounter.record(sender.id, now);
      return { allowed: true };
    } catch (e) {
      log.warn({ err: String(e) }, 'guardCollabSend failed; allow');
      return { allowed: true };
    }
  }

  /**
   * v1.6 · 反查团队成员的写作用域。
   *
   * **首选从 subagentType 反解成员序号**：`memberAgentName` 生成的是
   * `team<key>-expert<N>`，N 就是 `plan.members` 的下标，与物化顺序一致。
   * 用 description 模糊匹配会把 A 的 scope 发给 B（空 role 时 includes('') 恒真），
   * 所以只作为兑底，且要求 name/role 非空、role 长度 ≥ 2。
   *
   * 未匹配 / 成员无 scope → `undefined`（只读）。
   */
  private resolveMemberWriteScope(info: {
    readonly subagentType?: string;
    readonly description?: string;
  }): readonly string[] | undefined {
    const hit = this.resolveTeamMemberRecord(info);
    // v2.6 · 暂停中的成员一律不给写权限（即使派发闸被绕过，也退化为只读）
    if (!hit || hit.state === 'paused') return undefined;
    return hit.scope && hit.scope.length > 0 ? hit.scope : undefined;
  }

  /**
   * v2.6 · 把一次派发解析成「团队成员记录」（成员身份 + 作用域的唯一真源）。
   *
   * 为什么不复用 description 匹配：role 为空串时 `includes('')` 恒真、role 互为子串
   * 时按数组顺序命中，会把 A 的 scope 发给 B。这里只用 `-expert<N>` 反解下标，
   * 且要求团队前缀精确命中；任一步不成立就返回 `undefined`（fail-closed）。
   */
  private resolveTeamMemberRecord(info: {
    readonly subagentType?: string;
    readonly description?: string;
  }): TeamMemberRecord | undefined {
    try {
      const sessionId = this.currentSession?.id ?? 'default';
      const teams = (this.teamStore?.list(sessionId) ?? []).filter((t) => t.phase === 'executing');
      if (teams.length === 0) return undefined;

      const subagentType = String(info.subagentType ?? '').trim();
      const idx = memberIndexFromAgentName(subagentType);
      if (idx === undefined) return undefined;

      const prefix = /^(team[a-z0-9]+)-expert\d+$/i.exec(subagentType)?.[1]?.toLowerCase();
      if (!prefix) return undefined;

      // 必须精确命中团队；**不** fallback 到 teams[0]（否则会把别的团队的 scope 发出去）
      const team = teams.find(
        (t) => memberAgentName(t.teamId, 1).replace(/-expert1$/i, '').toLowerCase() === prefix,
      );
      if (!team) return undefined;
      return (team.members ?? [])[idx];
    } catch {
      return undefined;
    }
  }

  /**
   * 把真实 agentId 回写到一个 `pending` 成员上。
    *
    * 匹配策略（从精确到宽松）：
    * 1. `description` 里含该成员的 `role`（Leader 通常会把职责写进 description）
    * 2. `description` 里含该成员的 `name`
    * 3. 兜底：按顺序认领第一个 pending
    *
    * **宁可认错也不能不认**：认错会导致 @ 投错人，不认则完全投不出去；
    * 且 `org` 树上 pending 虚影会一直挂着，用户会以为创建失败了。
    */
   private claimPendingMember(agentId: string, description: string): void {
     const store = this.teamStore;
     if (!store) return;
     const sessionId = this.currentSession?.id ?? 'default';
   
     try {
       const team = store
         .list(sessionId)
         .find((t) => t.phase === 'executing' && (t.members ?? []).some((m) => m.state === 'pending'));
       if (!team || !team.members) return;
   
       const members = [...team.members];
       // v2.1 · 匹配规则抽成纯函数（`team.ts` 的 `pickPendingMemberIndex`），可单测
       const idx = pickPendingMemberIndex(members, description ?? '');
       if (idx < 0) return;
   
       const hit = members[idx];
       if (!hit) return;
       members[idx] = { ...hit, id: agentId, state: 'active' };
       store.save(
         { ...team, members, memberIds: members.map((m) => m.id) },
         Date.now(),
       );
       // v2.8.8 · 成员激活后同步进团队评审群
       this.ensureTeamReviewGroup({ ...team, members, memberIds: members.map((m) => m.id) });
       this.recordWorkEvent(sessionId, 'state_change', {
         teamId: team.teamId, member: hit.name, agentId, to: 'active',
       });
       this.pushTeams(sessionId);
     } catch (e) {
       log.warn({ err: String(e), agentId }, 'claimPendingMember failed');
     }
   }
   
   /**
   * 新建团队（FR-2.6 原子性：团队与主智能体同时诞生）。
   *
   * 主智能体名称 = 团队名（FR-2.8）；agentId 由团队 id 派生，保证唯一。
   */
  private handleTeamCreate(sessionId: string, name: string): void {
    const store = this.teamStore;
    if (!store) {
      // 不静默失败：用户点了按钮必须知道为什么没反应
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '本地存储未就绪（初始化中），请稍后重试' },
      });
      return;
    }
    const trimmed = (name ?? '').trim();
    if (!trimmed) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '团队名不能为空' },
      });
      return;
    }
    const now = Date.now();
    const teamId = `team-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const leaderId = `leader-${teamId}`;
    try {
      store.create({ teamId, sessionId, name: trimmed, leaderId, now });
    } catch (e) {
      // v2.3.5 · 写失败必须告知（存储降级/占位库时这里会抛），不能静默
      log.warn({ err: String(e), sessionId }, 'team create failed');
      this.post({
        type: 'team_feedback_result',
        payload: {
          teamId: '',
          action: 'hold',
          reason: `创建团队失败：${e instanceof Error ? e.message : String(e)}`,
        },
      });
      return;
    }
    // v2.1.2 · 设计 §6.10「确认后动作」：创建团队必须同时建 `user--leader` 线程
    // 并写入首条 system 消息，否则侧栏窗口无数据源、后续消息无处可投。
    this.ensureLeaderThread(sessionId, leaderId, trimmed, `团队「${trimmed}」已创建，主智能体已就绪。请先描述你的需求，我会先做澄清再出方案。`);
    this.pushTeams(sessionId);
  }

  /**
   * v2.1.2 · 确保 `user--leader` 线程存在，并（可选）追加一条系统消息。
   *
   * 设计 §6.10 要求的“可审计的分工”就落在这种 system 消息上：
   * 团队创建时写引导语，方案批准后写分工表。
   */
  private ensureLeaderThread(
    sessionId: string,
    leaderId: string,
    leaderName: string,
    systemText: string,
  ): void {
    const db = this.sqliteDb;
    if (!db) return;
    // 关闭态零变化（契约 C8）：不建线程、不写消息
    if (!readCollabConfig().enabled) return;
    try {
      const now = Date.now();
      const threadKey = deriveThreadKey({
        kind: 'user-agent',
        participantIds: ['user', leaderId],
      });
      const threads = new ThreadStore(db);
      threads.ensureThread({
        threadKey,
        sessionId,
        kind: 'user-agent',
        mode: this.effectiveCollabMode(),
        participants: [
          { id: 'user', name: '我', type: 'human' },
          { id: leaderId, name: leaderName, type: 'agent', role: 'main' },
        ],
        now,
      });
      threads.appendMessage({
        threadKey,
        messageId: `msg-sys-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        ts: now,
        sender: { id: 'user', name: '我', type: 'human' },
        // v2.1.3 · 收件人必须是 `'leader'`：邮箱消费侧 `drainAgentMailbox` 只 drain
        // 字面量 `'leader'`；写 `leader-team-xxx` 会让这条消息永远停在 queued。
        recipientIds: ['leader'],
        kind: 'system',
        content: { text: systemText },
        delivery: { priority: 'P1', requiresReply: false },
      });
      this.pushThreads(sessionId);
    } catch (e) {
      log.warn({ err: String(e), leaderId }, 'ensureLeaderThread failed');
    }
  }

  /**
   * v2.2.0 · 删除团队（FR-13 多团队）。
   *
   * 级联清理：
   * 1. 该团队参与的 **线程**（`user--leader` + 参与者含 Leader/成员的 agent-agent/群聊）；
   * 2. 每条线程的邮箱、@ 义务、消息、沉淀水位；
   * 3. 进度快照（meta `progress.<teamId>`）与内存缓存；
   * 4. 团队行本身。
   *
   * **任务执行中拒绝**：当 Leader 还在跑时删团队，会变成“删了正在被写的对象”。
   * 与 EX-3「降级先暂停」同构：请用户先停止。
   */
  private handleDeleteTeam(sessionId: string, teamId: string): void {
    const store = this.teamStore;
    if (!store) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId, action: 'hold', reason: '本地存储未就绪，稍后再试' },
      });
      return;
    }
    const team = store.get(teamId);
    if (!team) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId, action: 'hold', reason: '团队不存在（可能已被删除）' },
      });
      return;
    }
    if (this.taskLoop?.isRunning()) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId, action: 'hold', reason: '任务正在执行，请先停止后再删除团队' },
      });
      return;
    }

    const db = this.sqliteDb;
    try {
      if (db) {
        const threads = new ThreadStore(db);
        const involved = new Set<string>([
          team.leaderId,
          ...(team.members ?? []).map((m) => m.id),
        ]);
        // v2.3.1 · 先按派生 key 精确删「用户↔Leader」线程：
        // 它可能还留在 'default' 桶（遗留数据未认领），listThreads(sessionId) 扫不到
        try {
          const leaderThreadKey = deriveThreadKey({
            kind: 'user-agent',
            participantIds: ['user', team.leaderId],
          });
          threads.deleteThread(leaderThreadKey);
          clearSedimentedSeq(db, leaderThreadKey);
        } catch (e) {
          log.warn({ err: String(e), teamId }, 'delete leader thread failed');
        }
        const rootForSpill = getPrimaryRootPath();
        for (const t of threads.listThreads(sessionId)) {
          if (!t.participants.some((p) => involved.has(p.id))) continue;
          threads.deleteThread(t.threadKey);
          // 沉淀水位与线程同生命周期，否则重建同名团队会继承旧水位
          clearSedimentedSeq(db, t.threadKey);
          // v2.4.0 · 连同本地缓冲缓存一起删，避免重建同名线程时秒开出旧内容
          if (rootForSpill) {
            void purgeSpill(threadSpillPath(rootForSpill, sessionId, t.threadKey))
              .catch(() => { /* 缓存删除失败不影响业务 */ });
          }
        }
        clearProgressSnapshot(db, teamId);
      }

      this.lastProgress.delete(teamId);
      // v2.6 · 成员的续跑回调必须随团队删除一起失效：
      // 否则用户还能在被删成员的窗口里发言，真的会再跑一次子代理（消耗 token）。
      for (const m of team.members ?? []) this.memberResumers.delete(m.id);
      // v2.8.6 · 未完成的成员任务随团队删除一并取消
      const memberTaskStore = this.getMemberTaskStore();
      for (const m of team.members ?? []) {
        try {
          memberTaskStore?.cancelQueuedForAgent(m.id, Date.now());
          // v2.8.10 · 团队删除成员上下文一并清理
          // v2.10.0 · 描述快照同生命周期清理
          memberTaskStore?.clearMemberState(m.id);
          this.cancelPendingClarification(m.id);
          this.memberContextSavedAt.delete(m.id);
        } catch {
          /* 忽略持久化失败 */
        }
      }
      // v2.8.5 · 常驻成员运行时随团队删除一起销毁（拒绝后续任务）
      for (const m of team.members ?? []) {
        this.memberRuntimes.get(m.id)?.dispose();
        this.releaseMemberResources(m.id);
        // v3.4.0 · 清理定义审计/测试锁/运行时签名，避免重建同名团队继承旧状态
        this.memberAgentAuditByAgent.delete(m.id);
        this.memberRuntimeSignatures.delete(m.id);
        this.teamTestLocks.releaseAgent(teamId, m.id);
      }
      this.memberAgentAudits.delete(teamId);
      this.teamTestLocks.release(teamId, 'leader');
      // v3.5.0 · 删除团队时终止进行中的评审轮次
      const roundStore = this.getReviewRoundStore();
      for (const r of roundStore?.listActiveByTeam(teamId) ?? []) {
        r.status = 'aborted';
        r.updatedAt = Date.now();
        roundStore?.update(r);
        this.reviewRoundRuns.delete(r.roundId);
      }
      store.delete(teamId);
      // v2.3.10 · 连带清掉该团队物化出来的成员专家目录（否则工作区残留过期定义）
      this.removeTeamMemberAgents(teamId);

      this.recordWorkEvent(sessionId, 'phase_change', {
        teamId, from: team.phase, to: 'deleted', name: team.name,
      });
      // v1.6 · 团队被删后如果已无执行中团队，释放 team override
      // v2.6 · 改判「是否还有 active 成员」：成员全暂停时不应再把模式强制回 team
      this.collabModeOverride = this.hasRunningTeamMembers() ? 'team' : null;
      this.pushTeams(sessionId);
      log.info({ sessionId, teamId }, 'team deleted');
    } catch (e) {
      log.warn({ err: String(e), teamId }, 'handleDeleteTeam failed');
      this.post({
        type: 'team_feedback_result',
        payload: { teamId, action: 'hold', reason: `删除失败：${e instanceof Error ? e.message : String(e)}` },
      });
    }
  }

  /** v2.3.5 · 本轮是否为「开始组建」发起的出方案任务（决定解析失败时要不要弹提示） */
  private planningAwaitingPlan = false;

  /**
   * 用户发出「开始组建」信号：requirement → planning */
  private handleTeamStartPlanning(sessionId: string, teamId: string): void {
    const store = this.teamStore;
    if (!store) return;
    const team = store.get(teamId);
    if (!team) return;
    if (!canTransition(team.phase, 'planning')) {
      this.post({
        type: 'team_feedback_result',
        payload: {
          teamId,
          action: 'hold',
          reason: `当前阶段为 ${team.phase}，已有方案在执行`,
        },
      });
      return;
    }
    store.save(beginPlanning(team), Date.now());
    this.pushTeams(sessionId);
    this.recordWorkEvent(sessionId, 'phase_change', {
      teamId, from: team.phase, to: 'planning',
    });

    // 触发 Leader 输出方案（FR-2.2）：把「生成方案」作为本轮用户输入。
    // 不拼 buildPlanPrompt 的 goal（宿主拿不到对话语义），
    // 让模型从本会话上下文推断，只固定输出格式。
    const maxSub = readCollabConfig().maxSubAgents;
    // v2.3.5 · 标记“这一轮应该在出方案”，解析失败时才会提示用户
    this.planningAwaitingPlan = true;
    void this.startTask(
      '可以开始组建了。请根据本会话已确认的需求，**先用只读工具完成代码勘察**（repo map / search_codebase / grep_code / read_file：入口、调用链、接口、测试），再输出**组织架构方案 JSON**（只输出 JSON，不要解释、不要 markdown 围栏）：\n' +
      '{"rationale":"分组依据（一句话）","parallelism":2,"codeEvidence":["src/core/xxx.ts：入口/调用链/现有接口","tests/xxx.test.ts：相关测试与命令"],"workstreams":[{"id":"ws-1","goal":"可独立验收的工作流目标","owner":"Agent-1","ownedPaths":["src/core/xxx"],"blockedBy":[],"inputs":[],"outputs":["对外接口/改动文件"],"acceptance":["可判断的验收标准"],"testCommand":"npm test -- tests/xxx.test.ts"}],"members":[{"name":"Agent-1","role":"角色","duty":"职责","reason":"为什么需要它而不是主智能体兼任","capabilities":["agent","planner","debugger"],"goal":"本轮目标","initialTask":"首批任务","scope":["src/module-a","src/module-b/*.ts"]}]}\n' +
      `硬约束：成员数 1–${maxSub}；角色不可重叠；宁可少而精（2 个真并行优于 5 个互相等待）。\n` +
      'workstreams 必须覆盖实际工作：owner 必须属于 members；blockedBy 只能引用前面的 workstream id 且不能成环；同一路径尽量只归属一个 workstream；每个工作流必须有 acceptance 与 testCommand。\n' +
      '写作用域 `scope` 是**相对工作区根**的目录或 glob（如 "src/core"、"src/**/*.ts"）；' +
      '**每位成员都必须给 scope**：实现类给要改的代码目录，分析/建议类至少给 "docs/"（否则它只读、写不了交付物）；' +
      '不要写 "**" 或 "/"（那是全工作区写权限）。成员拥有与专家模式同源的全量工具（含可写终端与测试）；跨仓取证用终端，编辑类受 scope 约束、由你验收。',
      undefined,
      { origin: 'system' },
    ).catch((e) => {
      log.warn({ err: String(e) }, 'team planning task failed');
    });
  }

  /**
   * v2.3.2 · 方案出炉即入库 + 推卡片。
   *
   * ## 为什么必须在这里做
   *
   * 旧实现只在「用户表示批准」时才解析方案，卡片（`team_plan_ready`）
   * 也只在批准那一刻才推。于是 Leader 输出了方案 JSON，界面上却没有卡片、
   * 没有可点的批准按钮——用户只能自己打字说“可以”，绝大多数人直接以为
   * **团队没创建成功**。
   *
   * ## 幂等
   *
   * 每轮任务结束都会调一次；用 `isSamePlan` 比对已存方案，分工没变就不重复推、
   * 不重复升版（否则一次普通问答会把 v1 推成 v5）。
   */
  private capturePlanFromAssistant(
    sessionId: string,
    opts: { readonly announce?: boolean } = {},
  ): void {
    const store = this.teamStore;
    if (!store) return;
    try {
      const team = store.list(sessionId).find((t) => t.phase === 'planning');
      if (!team) return;
      const raw = this.lastAssistantText(sessionId);
      if (!raw) return;
      const plan = parseOrgPlan(raw, {
        teamId: team.teamId,
        maxSubAgents: readCollabConfig().maxSubAgents,
        now: Date.now(),
      });
      if (!plan) {
        // v2.3.5 · 只有**真的该出方案的那一轮**才提示。
        // 旧实现每轮 planning 期普通问答都弹一次“方案没能解析”，变成了噪音。
        if (opts.announce) {
          this.post({
            type: 'team_feedback_result',
            payload: {
              teamId: team.teamId,
              action: 'hold',
              reason: '方案没能解析成结构化 JSON。请回复“重新出方案”，或手动告诉主智能体要调整哪里',
            },
          });
        }
        return;
      }

      if (isSamePlan(team.plan, plan)) return; // 分工未变：不重推、不升版

      const withPlan = revisePlan(team, {
        goal: plan.goal,
        rationale: plan.rationale,
        parallelism: plan.parallelism,
        members: plan.members,
      });
      store.save(withPlan, Date.now());

      this.post({
        type: 'team_plan_ready',
        teamId: team.teamId,
        plan: withPlan.plan!,
        text: renderPlanMessage(withPlan.plan!),
      });
      this.pushTeams(sessionId);
      this.recordWorkEvent(sessionId, 'plan_change', {
        teamId: team.teamId,
        version: withPlan.plan!.version,
        members: withPlan.plan!.members.length,
      });
      log.info(
        { teamId: team.teamId, version: withPlan.plan!.version },
        'org plan captured from assistant output',
      );
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'capturePlanFromAssistant failed');
    }
  }

  /**
   * v2.3.5 · 按状态恢复方案卡片（从 DB 读，不依赖任何 push 事件）。
   *
   * 为什么必需：`history` 是全量替换消息流，而卡片是靠 `team_plan_ready` 追加进去的。
   * 会话重载/切回时，之前的卡片必然被 history 冲掉，而 `isSamePlan` 又阻止再次采集——
   * 用户于是只看到“团队在待审批，但没有可点的卡”。
   */
  private restorePlanCard(sessionId: string): void {
    const store = this.teamStore;
    if (!store) return;
    try {
      const team = store.list(sessionId).find((t) => t.phase === 'planning' && t.plan);
      if (!team?.plan) return;
      this.post({
        type: 'team_plan_ready',
        teamId: team.teamId,
        plan: team.plan,
        text: renderPlanMessage(team.plan),
      });
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'restorePlanCard failed');
    }
  }

  /**
   * v2.3.6 · 用户在对话里直接回复方案反馈（“可以” / “不要前端”）时，走方案审批通道。
   *
   * ## 为什么必须有
   *
   * 组织架构树在 `planning` 阶段写着“在对话里回「可以」或提调整”，
   * 但旧实现只在卡片的「开始创建」按钮上挂 `team_submit_feedback`。
   * 于是用户按提示打字“可以” → 只会跑一次普通 `startTask` → 模型礼貌回一句，
   * **子智能体永远不会被创建**。提示与实现脱节，是本轮报告的直接成因。
   *
   * ## 只接管“确定意图”
   *
   * - `approve` → 批准建人；
   * - `adjust` → 交回给模型重出方案（与卡片“提调整”等价）；
   * - `ambiguous` / `silent` → **不接管**，继续当普通对话（模型会追问）。
   */
  private tryHandlePlanFeedbackByText(text: string | undefined): boolean {
    const raw = (text ?? '').trim();
    if (!raw || raw.length > 200) return false;
    if (!readCollabConfig().enabled) return false;
    const store = this.teamStore;
    if (!store) return false;

    const sessionId = this.collabSessionId();
    const team = store.list(sessionId).find((t) => t.phase === 'planning');
    if (!team) return false;
    // 没方案可审时不要抢用户的普通请求
    if (!team.plan && !this.lastAssistantText(sessionId)) return false;

    const { action } = evaluateFeedback(raw, team.clarifiedOnce);
    if (action !== 'create' && action !== 'revise') return false;

    this.handleTeamFeedback(sessionId, team.teamId, raw);
    return true;
  }

  /**
   * v2.3.7 · 把方案成员物化为**专属子代理**（`.devseeker/agents/<name>/AGENT.md`）。
   *
   * 旧实现用同一个内置 `Research` 类型派发所有成员，成员差异只在 prompt 文本里，
   * 看上去就是“一堆通用子代理”。物化后每个成员有自己的 systemPrompt / 工具白名单，
   * `Agent` 工具的 `subagent_type` 直接指向它们（设计允许自定义 agent）。
   *
   * 失败（未打开工作区 / 写盘报错）→ 返回空数组，调用方回退到内置类型，不阻断建团队。
   */
  private materializeTeamMemberAgents(
    team: TeamSnapshot,
    opts: { force?: boolean } = {},
  ): MemberAgentSpec[] {
    if (!team.plan) return [];
    const root = getPrimaryRootPath();
    if (!root) return [];
    try {
      const specs = this.buildTeamMemberAgentSpecs(team);
      const audits = specs.map((spec) => inspectMemberAgentDefinition({ root, spec }));
      this.pruneStaleMemberAgents(root, team.teamId, specs.length);
      // v2.3.11 · 一次性清扫 2.3.7~2.3.9 的旧命名目录（team1-expertN 等）
      this.cleanupLegacyMemberAgents(root, specs.map((sp) => sp.agentName));

      let wrote = false;
      specs.forEach((spec, i) => {
        const audit = audits[i]!;
        // force：批准方案/显式刷新，按当前模板重写（可能覆盖手改，调用方负责确认）
        if (!opts.force && !audit.autoUpgradable) return;
        writeMemberAgentDefinition(root, spec);
        wrote = true;
        if (audit.status === 'stale-clean' || audit.status === 'stale-modified') {
          log.info(
            { teamId: team.teamId, agent: spec.agentName, from: audit.status },
            'member AGENT.md upgraded',
          );
        }
      });

      // 写后重新审计，保证 list_agents/派发提示拿到的是最终状态
      const finalAudits = this.auditTeamMemberAgents(team);
      if (wrote) this.agentLoader?.invalidate();
      log.info(
        {
          teamId: team.teamId,
          agents: specs.map((s) => s.agentName),
          needsAttention: finalAudits.filter((a) => a.needsAttention).length,
        },
        'team member agents materialized',
      );
      return specs;
    } catch (e) {
      log.warn({ err: String(e), teamId: team.teamId }, 'materializeTeamMemberAgents failed');
      return [];
    }
  }

  /** v3.4.0 · 由团队方案 + 运行期 scope 生成成员定义 spec（物化/审计共用）。 */
  private buildTeamMemberAgentSpecs(team: TeamSnapshot): MemberAgentSpec[] {
    if (!team.plan) return [];
    const baseSpecs = buildMemberAgentSpecs(team.plan, team.name, team.teamId);
    // v2.8.8 · 成员记录上的 scope 是运行期可编辑的单一真源：
    // 老方案的 plan_json 可能根本没有 scope，重新物化时必须用当前成员的 scope 覆盖。
    return baseSpecs.map((sp, i) => {
      const rec = team.members?.[i];
      const planMember = team.plan!.members[i];
      if (!rec || !planMember || !rec.scope || rec.scope.length === 0) return sp;
      return {
        ...sp,
        systemPrompt: memberAgentSystemPrompt({
          teamName: team.name,
          member: { ...planMember, scope: rec.scope },
        }),
      };
    });
  }

  /** v3.4.0 · 审计并记录成员 AGENT.md 状态（不写文件）。 */
  private auditTeamMemberAgents(team: TeamSnapshot): MemberAgentDefinitionAudit[] {
    const root = getPrimaryRootPath();
    if (!root || !team.plan) return [];
    const specs = this.buildTeamMemberAgentSpecs(team);
    const audits = specs.map((spec) => inspectMemberAgentDefinition({ root, spec }));
    this.memberAgentAudits.set(team.teamId, audits);
    const members = team.members ?? [];
    for (let i = 0; i < audits.length; i++) {
      const id = members[i]?.id;
      if (id) this.memberAgentAuditByAgent.set(id, audits[i]!);
    }
    return audits;
  }

  /**
   * v3.4.0 · 确保成员定义已按当前模板物化。
   *
   * 只自动升级“可安全重写”的文件（missing/stale-clean/无标记但内容一致）；
   * 手改或无法识别的旧文件保持原样，由调用方提示用户处理。
   */
  private ensureMemberAgentsFresh(team: TeamSnapshot): MemberAgentDefinitionAudit[] {
    const audits = this.auditTeamMemberAgents(team);
    if (!audits.some((a) => a.autoUpgradable)) return audits;
    this.materializeTeamMemberAgents(team);
    return this.memberAgentAudits.get(team.teamId) ?? audits;
  }

  /** v3.4.0 · 派发/失败诊断用的成员定义提示；状态正常时返回 undefined。 */
  private memberDefinitionWarning(memberId: string): string | undefined {
    const audit = this.memberAgentAuditByAgent.get(memberId);
    if (!audit || audit.status === 'current' || audit.status === 'future') return undefined;
    return `[成员定义提示] ${audit.agentName} 的 AGENT.md ${audit.status}：${audit.message}。`
      + '建议刷新成员定义（保留任务板/历史）或修改 AGENT.md；重建团队是最后手段。';
  }

  /** v3.4.0 · 任务因缺少确认失败时的补充诊断。 */
  private memberDefinitionDiagnostic(memberId: string): string {
    const audit = this.memberAgentAuditByAgent.get(memberId);
    if (!audit || audit.status === 'current' || audit.status === 'future') return '';
    return `\n[诊断] 该成员 AGENT.md 状态为 ${audit.status}（${audit.message}）；`
      + '建议刷新成员定义或修改 AGENT.md，不要只重复派发同一任务。';
  }

  /**
   * v2.3.8 · 打开「人 ↔ 单个 agent」对话窗口。
   *
   * 设计 §4.1：`Thread: user--<agentId>` = 人 ↔ 单个专家。此前只存在
   * `user--leader`（主对话），用户根本没入口跟某个成员单独聊。
   * 这里确保线程存在后主动通知前端跳转。
   */
  private handleOpenAgentChat(sessionId: string, agentId: string, agentName?: string): void {
    const db = this.sqliteDb;
    if (!db) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '本地存储未就绪，稍后再试' },
      });
      return;
    }
    if (!readCollabConfig().enabled) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '协作未开启：请先在设置里启用多智能体协作' },
      });
      return;
    }

    const sid = this.collabSessionId(sessionId);
    // v2.3.9 · 按 agentId 反查所属团队（多团队时 list[0] 会认错 Leader）
    const team = this.teamStore?.list(sid).find(
      (t) => t.leaderId === agentId || (t.members ?? []).some((m) => m.id === agentId),
    );
    const isLeader = agentId === 'leader' || agentId === team?.leaderId;
    if (!isLeader && !team) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '该智能体不属于当前会话的任何团队' },
      });
      return;
    }

    // v2.4.1 · 主智能体 = 主对话：**不**建 dm--user--<leaderId> 镜像窗口。
    // Leader 只有一条输出流（主对话区），把它当普通会话打开会整体替掉 Composer，
    // 协作模式（专家/团队）、模式选择器、草稿随之消失——用户看到的就是
    // “切回主智能体后发送窗口没还原”。这里只回一个空 threadKey 让前端回主对话。
    if (isLeader) {
      this.post({ type: 'open_thread', threadKey: '' });
      return;
    }

    const name = agentName
      || (team?.members ?? []).find((m) => m.id === agentId)?.name
      || agentId;

    // 只有「团队成员」才走只读的主↔成员记录；专家模式的「人↔专家」对话保持可输入。
    const isTeamMember = !!team && (team.members ?? []).some((m) => m.id === agentId);

    try {
      const now = Date.now();
      const threads = new ThreadStore(db);
      if (isTeamMember) {
        // v2.8.8 · 用户不再与子 agent 直接聊天：打开「主 agent ↔ 成员」的
        // agent-agent 窗口（只读展示双方对话），而不是 user-agent 人机私聊。
        const leader = {
          id: 'leader',
          name: team?.name ?? '主智能体',
          type: 'agent' as const,
          role: 'main' as const,
        };
        const member = { id: agentId, name, type: 'agent' as const, role: 'worker' as const };
        const threadKey = deriveThreadKey({
          kind: 'agent-agent',
          participantIds: [agentId, 'leader'],
        });
        threads.ensureThread({
          threadKey,
          sessionId: sid,
          kind: 'agent-agent',
          mode: 'team',
          participants: [member, leader],
          now,
        });
        this.pushThreads(sid);
        this.post({ type: 'open_thread', threadKey });
        this.handleGetThreadMessages(threadKey);
        return;
      }

      const threadKey = deriveThreadKey({
        kind: 'user-agent',
        participantIds: ['user', agentId],
      });
      threads.ensureThread({
        threadKey,
        sessionId: sid,
        kind: 'user-agent',
        mode: this.effectiveCollabMode(),
        participants: [
          { id: 'user', name: '我', type: 'human' },
          { id: agentId, name, type: 'agent', role: 'worker' },
        ],
        now,
      });
      this.pushThreads(sid);
      this.post({ type: 'open_thread', threadKey });
      this.handleGetThreadMessages(threadKey);
    } catch (e) {
      log.warn({ err: String(e), agentId }, 'handleOpenAgentChat failed');
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: `打开对话失败：${e instanceof Error ? e.message : String(e)}` },
      });
    }
  }

  /**
   * v2.3.8 · 用户在窗口里发言（人 ↔ 成员 / 群聊）。
   *
   * 投递规则：
   * - `dm--user--leader` → Leader 邮箱（唯一消费点是 SP-1 轮边界）；
   * - `dm--user--<子代理>` → `resume()` 同步投递（与 send_message 同一通道）；
   * - `group--<gid>` → 写群线程 + 投 Leader 邮箱（由 Leader 在群里转达）。
   */
  private handleSendThreadMessage(threadKey: string, text: string): void {
    const db = this.sqliteDb;
    const body = (text ?? '').trim();
    if (!db || !body) return;
    if (!readCollabConfig().enabled) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '协作未开启，无法发送到窗口' },
      });
      return;
    }
    const route = parseThreadKey(threadKey);
    if (!route) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '无法识别的窗口，消息未发送' },
      });
      return;
    }

    const sid = this.collabSessionId();
    const now = Date.now();
    const threads = new ThreadStore(db);
    const thread = threads.getThread(threadKey);
    if (!thread) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '窗口不存在（可能已删除），请重新打开' },
      });
      return;
    }
    // v2.3.9 · 归属与类型校验：不能往别的会话的线程写，也不能往 agent 互聊窗口插话
    if (thread.sessionId !== sid) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '这个窗口不属于当前会话，请重新打开后再发送' },
      });
      return;
    }
    if (thread.kind === 'agent-agent') {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '这是智能体之间的对话记录，不能直接插话' },
      });
      return;
    }
    // v2.8.8 · 用户只与主智能体对话：
    //  - 用户与子智能体的历史私聊 → 只读；
    //  - 团队模式群聊（团队评审群）→ 只读旁观。
    const hasWorkerAgent = thread.participants.some(
      (p) => p.type === 'agent' && p.role === 'worker',
    );
    if (thread.kind === 'user-agent' && hasWorkerAgent && thread.mode === 'team') {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '你与子智能体的记录为只读，请通过主智能体沟通' },
      });
      return;
    }
    if (thread.kind === 'group' && thread.mode === 'team') {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '团队评审群为只读，请通过主智能体表达意见' },
      });
      return;
    }

    // 团队反查：多团队时不能用 list[0]
    const peerHint = route.kind === 'dm' ? peerOf(threadKey, 'user') : undefined;
    const team = this.teamStore?.list(sid).find(
      (t) => (peerHint && (t.leaderId === peerHint || (t.members ?? []).some((m) => m.id === peerHint)))
        || (t.members ?? []).some((m) => thread.participants.some((p) => p.id === m.id)),
    );
    const user = { id: 'user', name: '我', type: 'human' as const };
    const msgId = `msg-u-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const isLeaderId = (id: string): boolean =>
      id === 'leader' || id === 'main' || id === '主智能体' || id === team?.leaderId;

    if (route.kind === 'group') {
      // recipientIds 留空：成员邮箱只由主 loop 消费，写进去只会变成永不结算的死行
      threads.appendMessage({
        threadKey,
        messageId: msgId,
        ts: now,
        sender: user,
        recipientIds: [],
        kind: 'text',
        content: { text: body },
        delivery: { priority: 'P1', requiresReply: true },
      });
      // 群里发言 → 交给 Leader（它才是与用户对话的窗口）
      this.enqueueLeaderSteering(sid, threadKey, msgId, body, now);
      this.pushThreads(sid);
      this.handleGetThreadMessages(threadKey);
      this.pushCollabInbox(sid);
      this.wakeLeaderIfIdle('你在群聊窗口收到一条用户消息，请处理。');
      return;
    }

    const peer = peerHint;
    if (!peer) {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '这个窗口没有可投递的对象' },
      });
      return;
    }

    threads.appendMessage({
      threadKey,
      messageId: msgId,
      ts: now,
      sender: user,
      recipientIds: [],
      kind: 'text',
      content: { text: body },
      delivery: { priority: 'P1', requiresReply: true },
    });

    if (isLeaderId(peer)) {
      this.enqueueLeaderSteering(sid, threadKey, msgId, body, now);
      // v2.3.11 · 只在“本轮由该 DM 窗口发起”时把回复镜像回去，避免每轮灌一遍主对话
      // v2.6 · 用队列：多个窗口先后发言时各自都要拿到镜像
      if (!this.pendingLeaderDmMirrors.some((x) => x.threadKey === threadKey)) {
        this.pendingLeaderDmMirrors.push({ sessionId: sid, threadKey });
      }
      // v2.3.9 · Leader 空闲时邮箱不会被消费，必须踢一轮，否则用户“发了没反应”
      this.wakeLeaderIfIdle('你在对话窗口收到一条用户消息，请处理。');
    } else {
      // v2.6 · FR-1.4 R2：暂停中的成员不接收消息
      if (isMemberPaused(team, peer)) {
        this.post({
          type: 'team_feedback_result',
          payload: {
            teamId: team?.teamId ?? '',
            action: 'hold',
            reason: '该成员已暂停（当前不是团队模式），切回团队后可继续对话',
          },
        });
        this.pushThreads(sid);
        this.handleGetThreadMessages(threadKey);
        this.pushCollabInbox(sid);
        return;
      }
      // v2.6 · 用统一解析：长任务里 registry 的 5 分钟窗口早过了，但成员仍可达
      const entry = this.findMemberResumer(peer);
      if (!entry) {
        this.post({
          type: 'team_feedback_result',
          payload: {
            teamId: team?.teamId ?? '',
            action: 'hold',
            reason: '该成员尚未创建（方案已批准但还没派发过），消息已存但不会立即处理',
          },
        });
      } else {
        const peerName = (team?.members ?? []).find((m) => m.id === peer)?.name ?? peer;
        // v2.3.9 · BLOCKER：子代理的回复必须写回同一个窗口，否则这个窗口永远是单向的
        void entry.resume(body)
          .then((r) => {
            const replyAt = Date.now();
            threads.appendMessage({
              threadKey,
              messageId: `msg-a-${replyAt.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
              ts: replyAt,
              sender: { id: peer, name: peerName, type: 'agent', role: 'worker' },
              recipientIds: [],
              kind: 'text',
              content: { text: r.summary || '（无输出）' },
              delivery: { priority: 'P1', requiresReply: false },
            });
            this.pushThreads(sid);
            this.handleGetThreadMessages(threadKey);
          })
          .catch((e) => {
            log.warn({ err: String(e), agentId: peer }, 'resume from thread view failed');
            this.post({
              type: 'team_feedback_result',
              payload: {
                teamId: team?.teamId ?? '',
                action: 'hold',
                reason: `成员处理失败：${e instanceof Error ? e.message : String(e)}`,
              },
            });
          });
      }
    }

    this.pushThreads(sid);
    this.handleGetThreadMessages(threadKey);
    this.pushCollabInbox(sid);
  }

  /**
   * v2.7.3 · 群聊派发调度：Leader 在群里发的任务，串行派给群内每个成员。
   *
   * 只在宿主侧排队（不阻塞工具调用）：`send_message` 到 `group--<gid>` 立即返回，
   * 成员工作完成后回报写回同一个群窗口，并给 Leader 一条「已执行完毕」的回执。
   */
  private scheduleGroupDispatch(
    sessionId: string,
    threadKey: string,
    body: string,
    sourceMessageId: string,
  ): void {
    const prev = this.groupDispatchQueues.get(threadKey) ?? Promise.resolve();
    const next = prev
      .catch(() => { /* 上一批失败不阻塞下一批 */ })
      .then(() => this.runGroupDispatch(sessionId, threadKey, body, sourceMessageId))
      .catch((e) => {
        log.warn({ err: String(e), threadKey }, 'group dispatch failed');
      })
      .finally(() => {
        if (this.groupDispatchQueues.get(threadKey) === next) {
          this.groupDispatchQueues.delete(threadKey);
        }
      });
    this.groupDispatchQueues.set(threadKey, next);
  }

  /** v2.7.3 · 群聊派发的执行体（串行；每个成员各自 resume 一次）。 */
  private async runGroupDispatch(
    sessionId: string,
    threadKey: string,
    body: string,
    sourceMessageId: string,
  ): Promise<void> {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return;
    const threads = new ThreadStore(db);
    const thread = threads.getThread(threadKey);
    if (!thread || thread.archived || thread.sessionId !== sessionId) return;
    // 会话已切走 / 群已删：不再派发（成员属于那个会话）
    if (this.currentSession?.id !== undefined && this.currentSession.id !== sessionId) return;

    const leader = thread.participants.find((p) => p.role === 'main');
    const leaderId = leader?.id ?? 'leader';
    const leaderName = leader?.name ?? '主智能体';
    const groupName = thread.group?.name ?? threadKey;
    const members = thread.participants.filter((p) => p.role === 'worker' && p.id !== leaderId);
    if (members.length === 0) return;

    const team = this.teamStore?.list(sessionId).find(
      (t) => (t.members ?? []).some((m) => members.some((p) => p.id === m.id)),
    );
    // v3.1.0 · 群消息只定向派发给被 @ 的成员；未 @ 不再全员广播。
    // @all / @全体 / @所有人 是唯一的显式全体入口。
    const mentionAll = /@(all|全体|所有人)/i.test(body);
    const targets = members.filter((p) => {
      const rec = (team?.members ?? []).find((m) => m.id === p.id);
      if (!rec) return false;
      if (mentionAll) return true;
      return [rec.name, rec.role]
        .filter((x) => x.trim().length > 0)
        .some((x) => body.includes(`@${x}`));
    });
    if (targets.length === 0) {
      this.appendGroupSystemNote(
        threads,
        threadKey,
        '群消息未 @ 任何成员，未自动派发。需要成员执行时请 @成员；需要全员执行请用 @全体。',
        sessionId,
      );
      this.pushThreads(sessionId);
      this.handleGetThreadMessages(threadKey);
      return;
    }
    const prompt = buildGroupDispatchPrompt({ groupName, leaderName, body });
    const delivered: string[] = [];

    for (const p of targets) {
      const rec = (team?.members ?? []).find((m) => m.id === p.id);
      if (!rec || rec.state === 'paused') continue;
      let resumer = this.findMemberResumer(p.id);
      if (!resumer && team) {
        const runtime = await this.ensureRuntimeForTeamMember(team, rec);
        if (runtime) resumer = this.findMemberResumer(p.id);
      }
      if (!resumer) {
        this.appendGroupSystemNote(
          threads,
          threadKey,
          `群任务未能派发给 ${p.name}：它尚未创建或运行时初始化失败`,
          sessionId,
        );
        continue;
      }
      try {
        const r = await resumer.resume(prompt);
        const now = Date.now();
        threads.appendMessage({
          threadKey,
          messageId: `msg-a-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          ts: now,
          sender: { id: p.id, name: p.name, type: 'agent', role: 'worker' },
          recipientIds: [leaderId],
          kind: 'text',
          content: { text: r.summary || '（无输出）' },
          delivery: { priority: 'P1', requiresReply: false },
        });
        delivered.push(p.name);
        this.pushThreads(sessionId);
        this.handleGetThreadMessages(threadKey);
      } catch (e) {
        this.appendGroupSystemNote(
          threads,
          threadKey,
          `成员 ${p.name} 执行群任务失败：${e instanceof Error ? e.message : String(e)}`,
          sessionId,
        );
      }
    }

    if (delivered.length > 0) {
      const now = Date.now();
      // 回执走 Leader 邮箱（SP-1 轮边界消费）；Leader 空闲时唤醒一轮
      this.enqueueLeaderSteering(
        sessionId,
        threadKey,
        sourceMessageId,
        `群聊任务已执行完毕：${delivered.join('、')} 已回报，结果见群窗口 #${groupName}。`,
        now,
      );
      this.wakeLeaderIfIdle('群聊任务已执行完毕，请查看群窗口并验收。');
    }
  }

  /**
   * v3.5.0 · 发起团队群聊评审轮次（Leader 与成员均可）。
   */
  private async handleStartGroupReview(req: {
    callerAgentId?: string;
    topic: string;
    participants?: string[];
    initiatorStatement?: string;
    deadlineMs: number;
    expectedOutcome: 'summary' | 'tasks';
    parallel: boolean;
  }): Promise<StartGroupReviewOutcome> {
    const hit = this.resolveTeamTaskBoardCaller(req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    const store = this.getReviewRoundStore();
    if (!store) return { ok: false, message: '评审存储不可用' };
    const team = hit.team;

    const active = store.listActiveByTeam(team.teamId);
    if (active.length > 0) {
      const r = active[0]!;
      return {
        ok: true,
        roundId: r.roundId,
        message: `团队已有进行中的评审 ${r.roundId}（发起人：${r.initiator.name}，状态：${r.status}），请先完成或等待其收口。`,
      };
    }

    const threadKey = this.ensureTeamReviewGroup(team);
    if (!threadKey) return { ok: false, message: '团队评审群未就绪' };
    const initiator = hit.isLeader
      ? { id: team.leaderId || 'leader', name: team.name, role: 'main' as const }
      : { id: hit.member!.id, name: hit.member!.name, role: 'worker' as const };
    const resolved = this.resolveReviewParticipants(
      team,
      req.participants,
      req.topic,
      initiator.id,
    );
    if (!resolved.ok) return { ok: false, message: resolved.message };
    if (resolved.list.length === 0) {
      return { ok: false, message: '没有可参与评审的成员（不能只选发起人；请 @ 至少一名其他成员）' };
    }

    const now = Date.now();
    const roundId = `review-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const round = createReviewRound({
      roundId,
      sessionId: team.sessionId,
      teamId: team.teamId,
      threadKey,
      initiator,
      closerId: team.leaderId || 'leader',
      topic: req.topic,
      expectedOutcome: req.expectedOutcome,
      participants: resolved.list,
      deadlineAt: now + req.deadlineMs,
      now,
      ...(req.initiatorStatement ? { initiatorStatement: req.initiatorStatement } : {}),
    });
    try {
      if (!store.create(round)) return { ok: false, message: '评审轮次创建失败' };
    } catch (e) {
      return {
        ok: false,
        message: `评审轮次创建失败：${e instanceof Error ? e.message : String(e)}`,
      };
    }

    this.appendReviewMessage(threadKey, initiator.id, initiator.name, initiator.role, [
      `[评审轮次 ${roundId}] 发起人：${initiator.name}`,
      `主题：${round.topic}`,
      `参与：${resolved.list.map((p) => p.name).join('、')}`,
      `截止：${new Date(round.deadlineAt).toISOString()}`,
      `目标：${round.expectedOutcome === 'tasks' ? '总结后发布任务' : '只总结'}`,
      req.initiatorStatement ? `发起人意见：${req.initiatorStatement}` : '',
    ].filter(Boolean).join('\n'), 'P1', true);
    this.pushThreads(team.sessionId);
    this.handleGetThreadMessages(threadKey);

    this.startReviewRoundRun(team, round, req.parallel);
    return {
      ok: true,
      roundId,
      message: `已发起评审 ${roundId}：${resolved.list.map((p) => p.name).join('、')}。`
        + '参与者只读发言，完成后宿主会向 Leader 发送一次汇总请求；最终由 Leader 总结并用 publish_review_tasks 发布任务。',
    };
  }

  /** 解析评审参与者：显式列表或 topic 中的 @；排除发起人与 pending 成员。 */
  private resolveReviewParticipants(
    team: TeamSnapshot,
    explicit: string[] | undefined,
    topic: string,
    initiatorId: string,
  ): { ok: true; list: ReviewRoundParticipant[] } | { ok: false; message: string } {
    const candidates = (explicit && explicit.length > 0 ? explicit : this.extractMentions(topic))
      .map((x) => String(x).trim().replace(/^@/, ''))
      .filter(Boolean);
    if (candidates.length === 0) {
      return { ok: false, message: '请指定 participants，或在 topic 中 @ 至少一名成员' };
    }
    const members = (team.members ?? []).filter(
      (m) => m.state !== 'pending' && m.state !== 'paused' && m.id !== initiatorId,
    );
    if (candidates.some((n) => /^(全体|所有人|all)$/i.test(n))) {
      return { ok: true, list: members.map((m) => ({ id: m.id, name: m.name })) };
    }
    const ids = new Set<string>();
    for (const name of candidates) {
      const m = members.find((x) => x.id === name || x.name === name || x.role === name);
      if (!m) return { ok: false, message: `评审参与者不存在或不可用：${name}` };
      ids.add(m.id);
    }
    return {
      ok: true,
      list: members
        .filter((m) => ids.has(m.id))
        .map((m) => ({ id: m.id, name: m.name })),
    };
  }

  private extractMentions(text: string): string[] {
    return [...String(text ?? '').matchAll(/@([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*)/g)]
      .map((m) => m[1] ?? '')
      .filter(Boolean);
  }

  private startReviewRoundRun(team: TeamSnapshot, round: ReviewRound, parallel: boolean): void {
    if (this.reviewRoundRuns.has(round.roundId)) return;
    const p = this.executeReviewRound(team, round, parallel)
      .catch((e) => {
        log.warn({ err: String(e), roundId: round.roundId }, 'review round runner failed');
        const store = this.getReviewRoundStore();
        const latest = store?.get(round.roundId);
        if (store && latest && latest.status === 'collecting') {
          const replied = new Set(latest.replies.map((r) => r.memberId));
          latest.status = 'summarizing';
          latest.missing = latest.participants.filter((p) => !replied.has(p.id));
          latest.lastError = e instanceof Error ? e.message : String(e);
          latest.updatedAt = Date.now();
          store.update(latest);
          this.notifyReviewSummary(team, latest);
        }
      })
      .finally(() => {
        this.reviewRoundRuns.delete(round.roundId);
      });
    this.reviewRoundRuns.set(round.roundId, p);
  }

  /** 派发只读评审任务，等待全部回复或 deadline，然后只通知 Leader 一次。 */
  private async executeReviewRound(
    team: TeamSnapshot,
    round: ReviewRound,
    parallel: boolean,
  ): Promise<void> {
    const store = this.getReviewRoundStore();
    if (!store) return;
    const members = team.members ?? [];

    const runOne = async (p: ReviewRoundParticipant): Promise<void> => {
      const current = store.get(round.roundId);
      if (!current || current.status !== 'collecting') return;
      const member = members.find((m) => m.id === p.id);
      if (!member) {
        this.addReviewReply(round.roundId, {
          memberId: p.id,
          memberName: p.name,
          summary: '成员不存在或已离开团队',
          verdict: 'abstain',
          source: 'review-task',
          repliedAt: Date.now(),
        });
        return;
      }
      let runtime = this.memberRuntimes.get(member.id);
      if (!runtime) runtime = await this.ensureRuntimeForTeamMember(team, member);
      if (!runtime) {
        this.addReviewReply(round.roundId, {
          memberId: p.id,
          memberName: p.name,
          summary: '成员运行时不可用，未能参与评审',
          verdict: 'abstain',
          source: 'review-task',
          repliedAt: Date.now(),
        });
        return;
      }
      const task: MemberTask = {
        id: `mreview-${round.roundId}-${member.id}-${Date.now().toString(36)}`,
        prompt: buildGroupReviewPrompt({
          roundId: round.roundId,
          topic: round.topic,
          initiatorName: round.initiator.name,
          deadlineAt: round.deadlineAt,
        }),
        kind: 'message',
        createdAt: Date.now(),
        delivery: 'caller',
        meta: {
          reviewRoundId: round.roundId,
          review: true,
          readOnly: true,
        },
      };
      try {
        const r = await runtime.submitAndWait(task);
        const stillCollecting = store.get(round.roundId)?.status === 'collecting';
        if (!stillCollecting) return;
        if (r.ok) {
          const summary = r.summary?.trim() || '（成员未返回摘要）';
          this.addReviewReply(round.roundId, {
            memberId: p.id,
            memberName: p.name,
            summary,
            source: 'review-task',
            repliedAt: Date.now(),
          });
          this.appendReviewMessage(
            round.threadKey,
            p.id,
            p.name,
            'worker',
            `[评审意见 ${round.roundId}] ${p.name}\n${summary}`,
            'P2',
            false,
          );
        } else {
          const summary = `执行失败：${r.error ?? '未知错误'}`;
          this.addReviewReply(round.roundId, {
            memberId: p.id,
            memberName: p.name,
            summary,
            verdict: 'abstain',
            source: 'review-task',
            repliedAt: Date.now(),
          });
          this.appendReviewMessage(
            round.threadKey,
            p.id,
            p.name,
            'worker',
            `[评审意见 ${round.roundId}] ${p.name}\n${summary}`,
            'P2',
            false,
          );
        }
      } catch (e) {
        const summary = `执行异常：${e instanceof Error ? e.message : String(e)}`;
        this.addReviewReply(round.roundId, {
          memberId: p.id,
          memberName: p.name,
          summary,
          verdict: 'abstain',
          source: 'review-task',
          repliedAt: Date.now(),
        });
      }
    };

    const all = async (): Promise<void> => {
      if (parallel) {
        // 并发上限 4：成员再多也不会同时拉起无限 TaskLoop
        const limit = Math.max(1, Math.min(4, round.participants.length));
        let next = 0;
        await Promise.all(Array.from({ length: limit }, async () => {
          while (next < round.participants.length) {
            const p = round.participants[next++]!;
            await runOne(p);
          }
        }));
      } else {
        for (const p of round.participants) await runOne(p);
      }
    };
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timeoutTimer = setTimeout(resolve, Math.max(0, round.deadlineAt - Date.now()));
    });
    await Promise.race([all(), timeout]);
    if (timeoutTimer) clearTimeout(timeoutTimer);

    const latest = store.get(round.roundId);
    if (!latest || latest.status !== 'collecting') return;
    const replied = new Set(latest.replies.map((r) => r.memberId));
    latest.status = 'summarizing';
    latest.missing = latest.participants.filter((p) => !replied.has(p.id));
    latest.updatedAt = Date.now();
    store.update(latest);
    const repliedCount = latest.participants.filter((p) => replied.has(p.id)).length;
    this.appendReviewMessage(
      latest.threadKey,
      'system',
      '系统',
      'worker',
      `[评审汇总] ${latest.roundId} 已收集 ${repliedCount}/${latest.participants.length} 条意见`
      + `${latest.missing.length > 0 ? `；未回复：${latest.missing.map((m) => m.name).join('、')}` : ''}。已提交 Leader 汇总。`,
      'P2',
      false,
    );
    this.notifyReviewSummary(team, latest);
  }

  private addReviewReply(roundId: string, reply: ReviewRoundReply): void {
    const store = this.getReviewRoundStore();
    if (!store) return;
    const round = store.get(roundId);
    if (!round || round.status !== 'collecting') return;
    if (round.replies.some((r) => r.memberId === reply.memberId)) return;
    round.replies.push(reply);
    round.updatedAt = reply.repliedAt;
    try {
      store.update(round);
    } catch (e) {
      log.warn({ err: String(e), roundId }, 'review reply persist failed');
    }
  }

  private recordReviewComment(roundId: string, memberId: string, memberName: string, text: string): void {
    const store = this.getReviewRoundStore();
    if (!store) return;
    const round = store.get(roundId);
    if (!round || !isActiveReviewRoundStatus(round.status)) return;
    round.comments.push({ memberId, memberName, text: text.slice(0, 4000), ts: Date.now() });
    if (round.comments.length > 100) round.comments.splice(0, round.comments.length - 100);
    round.updatedAt = Date.now();
    try {
      store.update(round);
    } catch (e) {
      log.warn({ err: String(e), roundId }, 'review comment persist failed');
    }
  }

  /**
   * 评审完成时只向 Leader 发一次汇总请求。
   * 成员发起时额外给发起人 P3 通知，不唤醒其运行时。
   */
  private notifyReviewSummary(team: TeamSnapshot, round: ReviewRound): void {
    const store = this.getReviewRoundStore();
    if (!store || round.summaryRequestedAt) return;
    const text = formatReviewSummaryRequest(round);
    const messageId = this.appendReviewMessage(
      round.threadKey,
      'system',
      '系统',
      'worker',
      text,
      'P1',
      true,
    );
    const now = Date.now();
    if (messageId) {
      this.enqueueLeaderSteering(team.sessionId, round.threadKey, messageId, text, now);
      if (round.initiator.role === 'worker') {
        try {
          const db = this.sqliteDb;
          if (db) {
            new Mailbox(db, true).enqueue({
              agentId: round.initiator.id,
              messageId,
              threadKey: round.threadKey,
              priority: 'P3',
              queuedAt: now,
            });
          }
        } catch {
          /* 发起人通知失败不影响汇总 */
        }
      }
    } else {
      // 群线程不可用时不能静默丢汇总：直接拉起 Leader 一轮
      void this.startTask(
        `（系统）${text}`,
        undefined,
        { origin: 'system' },
      ).catch((e) => {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'startTask failed (review summary fallback)');
      });
    }
    round.summaryRequestedAt = now;
    store.update(round);
    this.pushThreads(team.sessionId);
    this.pushCollabInbox(team.sessionId);
    this.wakeLeaderIfIdle(`评审 ${round.roundId} 已收集完意见，请汇总并发布任务。`);
  }

  /** 往群线程追加一条消息；返回 messageId，线程不存在时返回 undefined。 */
  private appendReviewMessage(
    threadKey: string,
    senderId: string,
    senderName: string,
    role: 'main' | 'worker',
    text: string,
    priority: 'P1' | 'P2' | 'P3',
    requiresReply: boolean,
  ): string | undefined {
    const db = this.sqliteDb;
    if (!db) return undefined;
    try {
      const threads = new ThreadStore(db);
      const thread = threads.getThread(threadKey);
      if (!thread) return undefined;
      const now = Date.now();
      const messageId = `review-msg-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      threads.appendMessage({
        threadKey,
        messageId,
        ts: now,
        sender: {
          id: senderId,
          name: senderName,
          type: 'agent',
          role,
        },
        recipientIds: senderId === 'system'
          ? []
          : role === 'worker' ? ['leader'] : [],
        kind: senderId === 'system' ? 'system' : 'text',
        content: { text },
        delivery: { priority, requiresReply },
      });
      this.pushThreads(thread.sessionId);
      this.handleGetThreadMessages(threadKey);
      return messageId;
    } catch (e) {
      log.warn({ err: String(e), threadKey }, 'appendReviewMessage failed');
      return undefined;
    }
  }

  /** 评审轮次重载恢复：收集中断的轮次用现有意见直接进入汇总。 */
  private recoverReviewRounds(sessionId: string): void {
    const store = this.getReviewRoundStore();
    if (!store) return;
    const rounds = store.listActiveBySession(sessionId);
    for (const round of rounds) {
      if (round.status === 'collecting') {
        const replied = new Set(round.replies.map((r) => r.memberId));
        round.status = 'summarizing';
        round.missing = round.participants.filter((p) => !replied.has(p.id));
        round.updatedAt = Date.now();
        store.update(round);
        this.appendReviewMessage(
          round.threadKey,
          'system',
          '系统',
          'worker',
          `[评审恢复] ${round.roundId} 因扩展重载中断，已使用现有 ${round.replies.length} 条意见汇总。`,
          'P2',
          false,
        );
      }
      const latest = store.get(round.roundId);
      if (latest && needsReviewSummary(latest.status) && !latest.summaryRequestedAt) {
        const team = this.teamStore?.get(round.teamId);
        if (team) this.notifyReviewSummary(team, latest);
      }
    }
  }

  /**
   * v3.5.0 · Leader 汇总评审并发布任务；成员无 assign_task 权限。
   */
  private async handlePublishReviewTasks(req: {
    callerAgentId?: string;
    roundId: string;
    summary: string;
    tasks?: ReviewTaskDraft[];
  }): Promise<PublishReviewTasksOutcome> {
    const hit = this.resolveTeamTaskBoardCaller(req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    if (!hit.isLeader) return { ok: false, message: '只有主智能体可以汇总评审并发布任务' };
    const store = this.getReviewRoundStore();
    if (!store) return { ok: false, message: '评审存储不可用' };
    const round = store.get(req.roundId);
    if (!round || round.teamId !== hit.team.teamId) {
      return { ok: false, message: `评审轮次 ${req.roundId} 不存在或不属于当前团队` };
    }
    if (round.status !== 'summarizing' && round.status !== 'summary_posted') {
      return { ok: false, message: `评审轮次当前状态为 ${round.status}，不能发布任务` };
    }
    if (round.expectedOutcome === 'tasks' && (!req.tasks || req.tasks.length === 0)) {
      return { ok: false, message: '该评审要求发布任务：请提供 tasks（至少一项）' };
    }

    const summary = req.summary.trim();
    round.summary = summary;
    round.status = 'summary_posted';
    round.updatedAt = Date.now();
    try {
      if (!store.update(round)) return { ok: false, message: '评审总结写入失败' };
    } catch (e) {
      return {
        ok: false,
        message: `评审总结写入失败：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    this.appendReviewMessage(
      round.threadKey,
      round.initiator.role === 'main' ? round.initiator.id : (hit.team.leaderId || 'leader'),
      round.initiator.role === 'main' ? round.initiator.name : hit.team.name,
      'main',
      `[评审总结 ${round.roundId}] ${summary}`,
      'P1',
      false,
    );

    const taskIds: string[] = [];
    const failures: string[] = [];
    for (const draft of req.tasks ?? []) {
      if (!draft || typeof draft.agent !== 'string' || typeof draft.task !== 'string'
        || !draft.agent.trim() || !draft.task.trim()) {
        failures.push('任务格式非法（缺少 agent/task）');
        continue;
      }
      try {
        const r = await this.handleAssignTask({
          agent: draft.agent,
          task: draft.task,
          wait: false,
          ...(draft.acceptance?.length ? { acceptance: draft.acceptance } : {}),
          ...(draft.relevantPaths?.length ? { relevantPaths: draft.relevantPaths } : {}),
          ...(draft.interfaces?.length ? { interfaces: draft.interfaces } : {}),
          ...(draft.testCommand ? { testCommand: draft.testCommand } : {}),
          ...(draft.dependsOn?.length ? { dependsOn: draft.dependsOn } : {}),
        });
        if (r.ok && r.taskId) taskIds.push(r.taskId);
        else failures.push(`${draft.agent}：${r.message}`);
      } catch (e) {
        failures.push(`${draft.agent}：${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const latest = store.get(round.roundId) ?? round;
    if (taskIds.length > 0) {
      latest.taskIds = [...new Set([...(latest.taskIds ?? []), ...taskIds])];
    }
    if (failures.length === 0 && taskIds.length > 0) {
      latest.status = 'tasks_published';
    } else if (failures.length === 0 && latest.expectedOutcome === 'summary') {
      latest.status = 'completed';
    } else {
      // 有失败项时保持 summary_posted，允许 Leader 只补发失败任务
      latest.status = 'summary_posted';
    }
    latest.updatedAt = Date.now();
    if (failures.length > 0) latest.lastError = failures.join('；');
    try {
      store.update(latest);
    } catch (e) {
      return {
        ok: false,
        message: `评审任务发布状态写入失败：${e instanceof Error ? e.message : String(e)}`,
      };
    }

    this.appendReviewMessage(
      latest.threadKey,
      hit.team.leaderId || 'leader',
      hit.team.name,
      'main',
      [
        `[评审任务发布 ${latest.roundId}]`,
        taskIds.length > 0 ? `已发布 ${taskIds.length} 个任务：${taskIds.join('、')}` : '',
        failures.length > 0 ? `失败 ${failures.length} 项：\n- ${failures.join('\n- ')}` : '',
        latest.status === 'completed' ? '本次评审为 summary-only，已收口。' : '',
      ].filter(Boolean).join('\n'),
      'P2',
      false,
    );
    this.pushTeams(hit.team.sessionId);
    return {
      ok: failures.length === 0,
      message: [
        `评审 ${latest.roundId} 已总结。`,
        taskIds.length > 0 ? `已发布任务：${taskIds.join('、')}` : '',
        failures.length > 0 ? `失败：\n- ${failures.join('\n- ')}` : '',
        latest.status === 'completed' ? 'summary-only 评审已收口。' : '',
      ].filter(Boolean).join('\n'),
      ...(taskIds.length > 0 ? { taskIds } : {}),
    };
  }

  /** v2.7.3 · 往群线程追加一条系统提示（派发失败/跳过等），不影响主流程。 */
  private appendGroupSystemNote(
    threads: ThreadStore,
    threadKey: string,
    text: string,
    sessionId: string,
  ): void {
    try {
      const now = Date.now();
      threads.appendMessage({
        threadKey,
        messageId: `sys-g-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ts: now,
        sender: { id: 'system', name: '系统', type: 'agent', role: 'worker' },
        recipientIds: [],
        kind: 'system',
        content: { text },
        delivery: { priority: 'P3', requiresReply: false },
      });
      this.pushThreads(sessionId);
      this.handleGetThreadMessages(threadKey);
    } catch (e) {
      log.warn({ err: String(e), threadKey }, 'appendGroupSystemNote failed');
    }
  }

  /**
   * v2.3.10 · 把 Leader 本轮最终回复镜像到 `dm--<leaderId>--user` 线程。
   *
   * 为什么需要：Leader 只有**一条**输出流（主对话区），他在“人↔Leader”窗口
   * 里收到的消息处理完后，回复看不见 —— 那个窗口变成单向记录。
   * 这里在每轮落库之后把最终 assistant 文本追加进线程（幂等：与上一条相同则跳过）。
   */
  private mirrorAssistantReplyToLeaderThread(sessionId: string): void {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return;
    // v2.3.11 · 只在“本轮由该 DM 窗口发起”时镜像（一次性），
    // 否则主对话每聊一轮就往 DM 窗口灌一条，未读永远清不掉。
    // v2.6 · 队列里可能有多个窗口；只取**本会话**的，其余留给它们自己的收尾。
    const targets = this.pendingLeaderDmMirrors.filter((x) => x.sessionId === sessionId);
    this.pendingLeaderDmMirrors = this.pendingLeaderDmMirrors.filter((x) => x.sessionId !== sessionId);
    if (targets.length === 0) return;
    try {
      const threads = new ThreadStore(db);
      const text = this.lastAssistantText(sessionId);
      if (!text || !text.trim()) return;
      for (const { threadKey } of targets) {
        const thread = threads.getThread(threadKey);
        if (!thread || thread.sessionId !== sessionId) continue;
        const leader = thread.participants.find((p) => p.role === 'main');
        if (!leader) continue;
        const last = threads.getMessages(threadKey, {
          afterSeq: Math.max(0, thread.seq - 1),
          limit: 1,
        })[0];
        // 上一条已是 Leader 自己且文本相同才跳过（重复回复同一句仍应落窗）
        if (last?.sender.id === leader.id && last.content.text === text) continue;

        const now = Date.now();
        threads.appendMessage({
          threadKey,
          messageId: `msg-l-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          ts: now,
          sender: { id: leader.id, name: leader.name, type: 'agent', role: 'main' },
          recipientIds: [],
          kind: 'text',
          content: { text },
          delivery: { priority: 'P1', requiresReply: false },
        });
        // 若该窗口正开着，顺带刷新；没开时前端会忽略
        this.handleGetThreadMessages(threadKey);
      }
      this.pushThreads(sessionId);
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'mirrorAssistantReplyToLeaderThread failed');
    }
  }

  /**
   * v2.9.2 · 面板恢复/会话打开时，若 Leader 邮箱还有未消费的成员汇报且 Leader 空闲，
   * 主动起一轮处理。否则成员早已完成，但主 agent 要等用户再发一条消息才会收口。
   *
   * 有「主任务中断标记」时先不唤醒：让用户决定是否续跑主任务，避免新 turn 覆盖恢复点。
   */
  private maybeWakeLeaderForPendingWork(): void {
    if (!readCollabConfig().enabled) return;
    if (!this.currentSession) return;
    if (this.taskLoop?.isRunning() || this.taskStarting) return;
    const db = this.sqliteDb;
    if (!db) return;
    try {
      if (readInflightTask(db)) return;
      const inbox = new Mailbox(db, true).pendingByThread('leader');
      if (inbox.total <= 0) return;
      log.info({ pending: inbox.total }, 'wake leader for pending member reports');
      this.wakeLeaderIfIdle('你有未处理的成员汇报/消息，请查看并收口。');
    } catch (e) {
      log.warn({ err: String(e) }, 'maybeWakeLeaderForPendingWork failed');
    }
  }

  /**
   * v2.3.9 · Leader 空闲时踢一轮，使窗口消息能被真正处理（否则只入队永不消费）。
   *
   * v2.3.11 · BLOCKER 修复：必须先有当前会话。`startTask` 在 `currentSession` 为空时
   * 会**新建**一个以 nudge 为标题的会话，而那个会话里没有团队/线程 →
   * 用户消息发出去了却等不到回复，历史里还多出一条怪会话。
   */
  private wakeLeaderIfIdle(nudge: string): void {
    if (this.taskLoop?.isRunning() || this.taskStarting) return;
    if (!this.currentSession) {
      // 先补一个真会话（内部会 saveSession + pushSessionList），提示用户重发
      void this.ensureCollabSession();
      this.post({
        type: 'team_feedback_result',
        payload: { teamId: '', action: 'hold', reason: '正在准备会话，请 1 秒后再发一次' },
      });
      return;
    }
    this.taskStarting = true;
    void this.startTask(nudge, undefined, { origin: 'system' })
      .catch((e) => {
        log.warn({ err: String(e) }, 'wakeLeaderIfIdle: startTask failed');
      })
      .finally(() => {
        this.taskStarting = false;
      });
  }

  /** 把用户发到窗口的消息投给 Leader 邮箱（唯一消费点是 SP-1） */
  private enqueueLeaderSteering(
    sessionId: string,
    threadKey: string,
    messageId: string,
    _text: string,
    now: number,
  ): void {
    const db = this.sqliteDb;
    if (!db) return;
    try {
      new Mailbox(db, true).enqueue({
        agentId: 'leader',
        messageId,
        threadKey,
        priority: 'P1',
        queuedAt: now,
      });
    } catch (e) {
      log.warn({ err: String(e), sessionId, threadKey }, 'enqueueLeaderSteering failed');
    }
  }

  /**
   * v2.3.10 · 清理团队物化产物：
   * - 方案缩员时删掉超出当前成员数的 `team<key>-expert<N>` 目录；
   * - 删除团队时删掉该团队的全部成员目录（否则工作区会残留过期专家定义）。
   *
   * 失败只 warn：清理属于卫生工作，不能因为删目录失败而阻断业务动作。
   */
  private pruneStaleMemberAgents(root: string, teamId: string, keepCount: number): void {
    try {
      const base = path.join(root, '.devseeker', 'agents');
      if (!fsSync.existsSync(base)) return;
      const prefix = `team${teamId.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(-6) || '1'}-expert`;
      for (const name of fsSync.readdirSync(base)) {
        if (!name.startsWith(prefix)) continue;
        const idx = Number(name.slice(prefix.length));
        if (Number.isFinite(idx) && idx > keepCount) {
          fsSync.rmSync(path.join(base, name), { recursive: true, force: true });
        }
      }
    } catch (e) {
      log.warn({ err: String(e), teamId }, 'pruneStaleMemberAgents failed');
    }
  }

  /**
   * v2.3.11 · 清掉旧命名（2.3.7~2.3.9 的 `team<N>-expert<M>`）成员目录。
   *
   * 为什么必须一次性清：改名后新前缀匹配不到它们，会永久残留；而它们仍在
   * agent 注册表里，Leader 沿用它历史里见过的旧 `subagent_type` 就会静默派发到
   * 职责已过期的专家。只删**内容是本工具生成**（systemPrompt 以“你是团队「”开头）的目录。
   */
  private cleanupLegacyMemberAgents(root: string, keepNames: readonly string[]): void {
    try {
      const base = path.join(root, '.devseeker', 'agents');
      if (!fsSync.existsSync(base)) return;
      const keep = new Set(keepNames);
      for (const name of fsSync.readdirSync(base)) {
        if (keep.has(name) || !isLegacyMemberAgentName(name)) continue;
        const dir = path.join(base, name);
        const mdPath = path.join(dir, 'AGENT.md');
        try {
          const md = fsSync.readFileSync(mdPath, 'utf8');
          if (!md.includes('你是团队「')) continue; // 不是我们生成的，保留
          fsSync.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* 读不到/删不掉就跳过，下次再试 */
        }
      }
    } catch (e) {
      log.warn({ err: String(e) }, 'cleanupLegacyMemberAgents failed');
    }
  }

  /** v2.3.10 · 删除团队时清掉它的成员专家目录 */
  private removeTeamMemberAgents(teamId: string): void {
    const root = getPrimaryRootPath();
    if (!root) return;
    this.pruneStaleMemberAgents(root, teamId, 0);
    this.agentLoader?.invalidate();
  }

  /**
   * 处理用户对方案的反馈。
   *
   * 只做**分类与状态推进**；「调整后重出方案」需要模型参与，
   * 这里只推 `revise` 事件，由 Leader 下一轮输出新方案
   * （不在面板层凭空改分工）。
   */
  private handleTeamFeedback(sessionId: string, teamId: string, text: string): void {
    const store = this.teamStore;
    if (!store) return;
    const team = store.get(teamId);
    if (!team) return;
    if (team.phase !== 'planning') {
      this.post({
        type: 'team_feedback_result',
        payload: { teamId, action: 'hold', reason: '当前没有待审批的方案' },
      });
      return;
    }

    const { action } = evaluateFeedback(text, team.clarifiedOnce);

    if (action === 'create') {
      // v2.3.6 · 优先用**已入库**的方案：方案在出炉时已被 capturePlanFromAssistant 落库。
      // 旧实现总是重新解析“最后一条 assistant 文本”——如果用户先问了一句别的
      // 再回“可以”，最后一条 assistant 就不是方案，于是报“没找到方案”而无法批准。
      const stored = team.plan;
      const raw = stored ? '' : this.lastAssistantText(sessionId);
      const plan = stored
        ? {
          goal: stored.goal,
          rationale: stored.rationale,
          parallelism: stored.parallelism,
          members: stored.members,
        }
        : (raw
          ? parseOrgPlan(raw, {
            teamId,
            maxSubAgents: readCollabConfig().maxSubAgents,
            now: Date.now(),
          })
          : null);

      if (!plan) {
        this.post({
          type: 'team_feedback_result',
          payload: {
            teamId,
            action: 'hold',
            reason: '没有找到可解析的组织架构方案，请让主智能体重新输出一次方案 JSON',
          },
        });
        return;
      }

      // 存方案并推进到 executing。
      // v2.3.2 · 方案出炉时已入库（capturePlanFromAssistant）；分工没变就 不再升版，
      // 否则“批准”会让版本凭空从 v1 涨到 v2。
      // v2.3.6 · 已入库则直接用（上面已取 stored），不再依赖重新解析。
      const withPlan = team.plan
        ? team
        : revisePlan(team, {
          goal: plan.goal,
          rationale: plan.rationale,
          parallelism: plan.parallelism,
          members: plan.members,
        });

      // 立刻登记方案成员为 `pending`：org 树能立即显示「计划中」的人，
      // 不必等子智能体真正创建完（创建是下一轮任务，可能失败）。
      const withMembers: TeamSnapshot = {
        ...withPlan,
        members: withPlan.plan!.members.map((m, i) => ({
          id: `member-${withPlan.teamId}-${i + 1}`,
          name: m.name,
          role: m.role,
          // v2.8.5 · 成员是常驻运行时，批准即视为已创建（不再等 Agent 派发回写）
          state: 'active' as const,
          // v1.6 · 受限写：作用域跟着方案走（缺省 = 只读）
          ...(m.scope && m.scope.length > 0 ? { scope: m.scope } : {}),
          ...(m.goal ? { goal: m.goal } : {}),
        })),
      };
      store.save(approvePlan(withMembers), Date.now());
      // v2.8.8 · 团队进入执行阶段：建立固定评审群（主 agent + 全部子 agent）
      this.ensureTeamReviewGroup(withMembers);
      // v2.1.2 · 设计 §6.10 第 4 步：把分工表写成一条可审计的系统消息
      this.ensureLeaderThread(
        sessionId,
        withMembers.leaderId,
        withMembers.name,
        `方案 v${withPlan.plan!.version} 已批准，分工如下：\n` +
          withPlan.plan!.members.map((m, i) => `${i + 1}. ${m.name}（${m.role}）：${m.duty}`).join('\n'),
      );

      // v2.3.5 · 卡片已经在“方案出炉”时推过了，这里只把它标为已批准。
      // 旧实现在这里再推一张 pending 卡 → 界面出现两张一样的方案，旧卡永远待审批且点了报错。
      this.post({
        type: 'team_plan_ready',
        teamId,
        plan: withPlan.plan!,
        text: renderPlanMessage(withPlan.plan!),
        state: 'approved',
      });
      this.post({ type: 'team_feedback_result', payload: { teamId, action: 'create' } });
      this.pushTeams(sessionId);
      this.recordWorkEvent(sessionId, 'phase_change', {
        teamId, from: 'planning', to: 'executing', planVersion: withPlan.plan!.version,
      });
      // 批准即视为执行起点：推一个 0% 进度，否则主区域进度区一直是空的
      this.publishProgress(sessionId, teamId, {
        percent: 0,
        summary: '方案已批准，正在创建子智能体',
        reason: 'started',
      });

      // v2.8.5 · 成员常驻：不再让 Leader 用 Agent 一次性派发，而是 assign_task 投递任务。
      // 物化 AGENT.md 仍然需要（assign_task 时按 memberAgentName 解析定义）。
      this.collabModeOverride = 'team';
      const approved = withPlan.plan!;
      this.materializeTeamMemberAgents(withMembers, { force: true });
      const roster = approved.members.map((m, i) => {
        const hints = [
          m.goal ? `目标：${m.goal}` : '',
          m.initialTask ? `首批任务：${m.initialTask}` : '',
          m.scope && m.scope.length > 0 ? `可写：${m.scope.join('、')}` : '只读',
        ].filter(Boolean).join('；');
        const memberId = withMembers.members?.[i]?.id;
        return `${i + 1}. agent="${m.name}"${memberId ? `（id=${memberId}）` : ''}（${m.role}）：${m.duty}${hints ? `（${hints}）` : ''}`;
      }).join('\n');
      const workstreamText = (approved.workstreams ?? []).length > 0
        ? '\n\n工作流契约（派发时写入对应任务的 acceptance/ownedPaths/interfaces）：\n'
          + approved.workstreams!.map((w) =>
            `- ${w.id} owner=${w.owner}：${w.goal}`
            + `${w.blockedBy?.length ? `；依赖 ${w.blockedBy.join('、')}` : ''}`
            + `${w.ownedPaths?.length ? `；路径 ${w.ownedPaths.join('、')}` : ''}`
            + `${w.acceptance?.length ? `；验收 ${w.acceptance.join('；')}` : ''}`
            + `${w.testCommand ? `；验证 ${w.testCommand}` : ''}`,
          ).join('\n')
        : '';
      void this.startTask(
        `方案 v${approved.version} 已批准。成员已创建为**常驻成员**（保留上下文，可多次指派）。请用 assign_task 指派本轮任务：\n` +
        roster +
        workstreamText +
        '\n\n调用要求（必须遵守）：\n' +
        '- 工具用 `assign_task`，`agent` 直接填上面的成员名；默认非阻塞，成员完成后把汇报写进你的邮箱，在下一个轮边界处理。\n' +
        '- 需要立刻拿到结果才能决策时传 `wait=true`（阻塞到本次任务结束并返回摘要）。\n' +
        '- 同一轮可并行给多个成员 assign_task；**不要再用 `Agent` 派发团队成员**（成员是常驻专家，不是一次性子代理）。\n' +
        '- 成员有跨任务记忆；本轮任务仍需自带目标、验收标准与相关路径。\n' +
        `- 团队群聊已预建：\`group--review-${withMembers.teamId}\`（主智能体 + 全部成员，用户只读）。任何话题都在这个群里讨论；由你**发起第一条消息**并 @ 相关成员，成员会在群里发言。不要新建群（团队模式下 group_create 不可用）。\n` +
        '- 成员的写作用域由你决定：发现 scope 缺失或需要调整时，用 `set_member_scope` 设置后再 assign_task（立即生效；不要改 AGENT.md 或数据库）。\n' +
        '- **你不直接改代码**：所有开发由成员完成；团队模式下编辑类工具对你不可用。你只负责调度、监督、验收与答复成员提问。',
        undefined,
        { origin: 'system' },
      ).catch((e) => {
        log.warn({ err: String(e) }, 'team create-subagents task failed');
      }).finally(() => {
        // v1.6 · 团队仍在执行时**不能**清空 override：否则第二轮起
        // effectiveCollabMode() 回到 UI 的 expert，成员通信/汇报被整体收窄。
        if (!this.hasExecutingTeam()) this.collabModeOverride = null;
      });
      return;
    }

    if (action === 'clarify') {
      const candidates = team.plan
        ? buildClarifyCandidates(team.plan)
        : ['① 都保留，先不动'];
      store.save(markClarified(team), Date.now());
      this.post({
        type: 'team_feedback_result',
        payload: { teamId, action: 'clarify', candidates },
      });
      return;
    }

    if (action === 'revise') {
      this.post({ type: 'team_feedback_result', payload: { teamId, action: 'revise' } });
      return;
    }

    this.post({
      type: 'team_feedback_result',
      payload: { teamId, action: 'hold', reason: '未明确，保持现状' },
    });
  }

  /** 处理 webview 提交的审批策略变更：写 .devseeker/approval-policy.yaml 后回推（即改即写） */
  private async handleUpdateApprovalPolicy(values: {
    read_only?: 'auto' | 'confirm';
    workspace_write?: 'auto' | 'confirm';
    network?: 'auto' | 'confirm';
    bash_read?: boolean;
    bash_write?: boolean;
  }): Promise<void> {
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) {
      log.warn({}, 'update_approval_policy ignored: no workspace folder open');
      this.pushApprovalPolicyConfig();
      return;
    }
    try {
      await writeApprovalPolicy(workspaceRoot, {
        defaults: {
          ...(values.read_only !== undefined ? { read_only: values.read_only } : {}),
          ...(values.workspace_write !== undefined ? { workspace_write: values.workspace_write } : {}),
          ...(values.network !== undefined ? { network: values.network } : {}),
        },
        bashRead: values.bash_read,
        bashWrite: values.bash_write,
      });
      log.info({ values }, 'approval policy updated from settings');
    } catch (e: unknown) {
      log.error({ err: String(e) }, 'Failed to update approval policy');
    }
    this.pushApprovalPolicyConfig();
  }

  /** T5 · 索引探活：按当前配置构造 embedder（不缓存）嵌入 1 条，结果回推 webview */
  private async handleProbeEmbed(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const fail = (message: string) =>
      this.post({ type: 'embed_probe_result', payload: { ok: false, message } });
    try {
      // 探活必须测「实际生效」的引擎：未显式选引擎但存了 Key 时会提升到 dashscope，
      // 按原始 embedProvider 探活会误报 local-bert「无需云端探活」。
      const provider = resolveEffectiveEmbedProvider(cfg, {
        localOnnx: probeLocalOnnx(this.context.extensionPath),
      }).provider;
      if (provider === 'local-bert' || provider === 'bm25') {
        const mode = provider === 'local-bert' ? 'local-bert（本地模型）' : 'bm25（词法索引）';
        this.post({ type: 'embed_probe_result', payload: { ok: true, message: `${mode} 无需云端探活` } });
        return;
      }
      if (provider === 'ollama') {
        const embedder = this.buildOllamaEmbedder(cfg);
        const online = await embedder.probe();
        this.post({
          type: 'embed_probe_result',
          payload: {
            ok: online,
            message: online ? `Ollama 在线：${embedder.modelId}（${embedder.dimension} 维）` : 'Ollama 服务不可达，请确认已启动',
          },
        });
        return;
      }
      // dashscope / openai-compatible：真实嵌入 1 条验证（12s 兜底超时，避免误等配置的 60s）
      const embedder = provider === 'qwen'
        ? this.buildQwenEmbedder(cfg)
        : this.buildOpenAICompatibleEmbedder(
            cfg,
            provider === 'dashscope' ? 'dashscope' : 'openai-compatible',
          );
      const probePromise = embedder.embed(['ping']);
      // 竞态安全：12s 兜底超时先 reject 后，原始 promise 仍可能稍后 reject（内部 60s abort/retry），
      // 挂空 catch 抑制 unhandled rejection，探测结果一律以 race 结果为准
      probePromise.catch(() => {});
      const out = await Promise.race([
        probePromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('探测超时（12s），请检查网络或端点配置')), 12_000),
        ),
      ]);
      const dim = out.vectors[0]?.length;
      this.post({
        type: 'embed_probe_result',
        payload: {
          ok: out.vectors.length === 1,
          message:
            out.vectors.length === 1
              ? `连通成功：${embedder.modelId}（${dim} 维）`
              : `响应异常：未返回向量（${out.vectors.length} 条）`,
          dimension: dim,
        },
      });
    } catch (e) {
      fail((e as Error).message || String(e));
    }
  }

  /**
   * 索引配置变更后触发一次自动重索引：
   * 清除 24h 防重跑 marker（嵌入引擎/维度已变，旧 marker 失效），
   * 交由 maybeAutoReindex 立即重建（modelId 不匹配时 SQLite 已自动清空旧向量）。
   */
  private async triggerReindexOnEmbedChange(): Promise<void> {
    try {
      await this.context.workspaceState.update(AUTO_INDEX_MARKER_KEY, 0);
      // T4 · 配置变更触发重建的 UI 预告：告知重建原因（耗时/费用预期）
      void vscode.window.showInformationMessage('嵌入模型配置已变更，正在重建代码库索引…');
      const outcome = await maybeAutoReindex({
        context: this.context,
        log,
        // 重建在后台异步完成（maybeAutoReindex 已调度），结果通过状态回调回到这里：
        // ready/empty 刷新面板黄条；error 把失败原因直接弹给用户（此前只有日志）。
        onStateChange: (state, info) => {
          setIndexStatusBar(state, info);
          if (state === 'error') {
            const message = info?.message ?? '未知错误';
            void vscode.window.showErrorMessage(`代码库索引重建失败：${message}`);
            void this.pushIndexStatus(message);
          } else if (state === 'ready' || state === 'empty') {
            void this.pushIndexStatus();
          }
        },
      });
      if (outcome === 'no-api-key' || outcome === 'embedder-failed') {
        const reason =
          outcome === 'no-api-key'
            ? '未配置 Embedding API Key（或当前引擎无法构造），索引未重建。'
            : 'Embedding 引擎初始化失败（如本地模型缺失 / 原生库不可用），索引未重建。';
        void vscode.window.showWarningMessage(reason);
        void this.pushIndexStatus(reason);
      }
      log.info({ outcome }, 'autoIndex: triggered by embed config change');
    } catch (e) {
      const message = (e as Error).message || String(e);
      log.warn({ err: message }, 'autoIndex: embed config change trigger failed');
      void this.pushIndexStatus(message);
    }
  }

  /** W11.4 · 推送 run_preview 请求给 webview */
  private pushPreviewRequest(req: PreviewRequest): void {
    this.post({
      type: 'preview_request',
      url: req.url,
      name: req.name,
      taskId: req.taskId,
      toolCallId: req.toolCallId,
    });
  }

  /**
   * v2.3.1 · 把「没有会话时创建的协作数据」认领到当前会话。
   *
   * ## 为什么必须做
   *
   * UI 在无会话时给协作请求兑底 `sessionId='default'`（`App.tsx` 的
   * `sidebarSessionId`）。用户先点「新建团队」再发第一条消息时：
   * 团队/线程被写到 `'default'`，而 `startTask` 随后会新建一个 `s-xxx` 会话，
   * 之后所有读写都按 `s-xxx` ⇒ **团队永远不再出现**，用户看到的就是
   * “点了创建但没创建”。
   *
   * ## 为何加时间守卫
   *
   * 只认领「创建时间早于/等于本会话创建时间」的行：若用户后来加载了一个
   * 更早的旧会话，孤儿数据的 `created_at` 会大于该会话的 `created_at`，
   * 此时不该抢其它会话的东西。
   */
  private adoptOrphanCollabData(sessionId: string, sessionCreatedAt: number): void {
    const db = this.sqliteDb;
    if (!db) return;
    try {
      const res = adoptOrphanCollabData(db, { sessionId, sessionCreatedAt });
      if (res.teams + res.threads + res.events + res.progress > 0) {
        log.info({ sessionId, ...res }, 'adopted orphan collab data into session');
      }
      // sql.js 的 run() 会吞异常，只能靠“迁移后还剩多少”判断是否真成功
      if (res.remaining > 0) {
        log.warn({ sessionId, remaining: res.remaining }, 'orphan collab data partially adopted; will retry');
      }
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'adoptOrphanCollabData failed');
    }
  }

  /**
   * v2.3.1 · 协作写操作前确保“真的有一个已落库的会话”。
   *
   * ## 为什么不只是“兑底 default”
   *
   * 旧做法：没会话就把数据写到 `'default'`，等以后建会话再认领。但：
   * 1. `新建对话 → 建团队 → 打开旧会话` 会因时间守卫拒绝而**永久看不见**；
   * 2. 两个窗口共用一个库时，孤儿会被**另一个窗口**的下一个会话抢走。
   *
   * ## v2.3.5 · 优先用目标团队自己的会话
   *
   * `team_start_planning` / `team_submit_feedback` 针对的是**已有团队**，
   * 它的 `session_id` 才是唯一正确答案。若此时盲目新建会话，老团队会被“又写丢一次”。
   */
  private async ensureCollabSession(ownerSessionId?: string): Promise<string> {
    if (this.currentSession) return this.currentSession.id;

    // 目标团队已归属某个真实会话 → 直接加载它（不造新会话）
    if (ownerSessionId && ownerSessionId !== 'default') {
      const existing = this.sessionStore.getSession(ownerSessionId);
      if (existing) {
        await this.handleLoadSession(ownerSessionId);
        return ownerSessionId;
      }
    }

    const now = Date.now();
    const session: StoredSession = {
      id: newSessionId(),
      createdAt: now,
      updatedAt: now,
      title: '新会话',
      messages: [],
      sessionCost: [],
    };
    this.currentSession = session;
    try {
      // 先落库再认领：评审发现的 BLOCKER——会话只存在内存时，
      // 一旦本轮任务在前置阶段早退（附件过大 / 无可用 Provider），
      // 认领会把数据挂到一个**从未落库**的 id 上，之后再也救不回来。
      await this.sessionStore.saveSession(session);
    } catch (e) {
      log.warn({ err: String(e) }, 'ensureCollabSession: saveSession failed');
    }
    this.pushSessionList();
    this.adoptOrphanCollabData(session.id, session.createdAt);
    return session.id;
  }

  /** v2.3.5 · 取某个团队归属的会话 id（用于不需要造会话的写入口） */
  private teamSessionId(teamId: string): string | undefined {
    try {
      return this.teamStore?.get(teamId)?.sessionId;
    } catch {
      return undefined;
    }
  }

  private pushSessionList(): void {
    const sessions: SessionSummary[] = this.sessionStore.listSessions().map((s) => ({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: s.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length,
    }));
    this.post({
      type: 'session_list',
      sessions,
      currentSessionId: this.currentSession?.id,
    });
  }

  private async pushIndexStatus(lastError?: string): Promise<void> {
    try {
      const idx = await this.getCodebaseIndex();
      const workspaceRoot = getPrimaryRootPath();
      const ready = idx.size() > 0;
      // W7d3 · 读取上次 reindex 的 filesScanned；若为 0 且当前仍空 → 标记 scannedButEmpty
      const lastFilesScanned = this.context.workspaceState.get<number | undefined>(
        LAST_REINDEX_FILES_SCANNED_KEY,
        undefined,
      );
      const scannedButEmpty = !ready && lastFilesScanned === 0;
      const fileCount = idx.listIndexedFiles().length;
      // M7-6 · 判断当前是否具备向量召回：生效 provider 为 bm25 即无向量（降级态）
      const effectiveProvider = resolveEffectiveEmbedProvider(vscode.workspace.getConfiguration('devSeeker'), {
        localOnnx: probeLocalOnnx(this.context.extensionPath),
      }).provider;
      const vectorRecall: 'on' | 'off' = effectiveProvider === 'bm25' ? 'off' : 'on';
      const payload: IndexStatusPayload = {
        ready,
        fileCount,
        modelId: undefined,
        vectorRecall,
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(scannedButEmpty ? { scannedButEmpty: true } : {}),
        ...(!ready && lastError ? { lastError } : {}),
      };
      this.post({ type: 'index_status', payload });
      // B-1.0.1-D · 同步更新状态栏
      if (ready) {
        setIndexStatusBar('ready', { fileCount, vectorRecall });
      } else if (lastError) {
        setIndexStatusBar('error', { message: lastError });
      } else if (scannedButEmpty) {
        setIndexStatusBar('empty', {
          fileCount: 0,
          message: '上次 Reindex 扫到 0 个文件，点击重试。',
        });
      } else {
        setIndexStatusBar('empty', { fileCount: 0 });
      }
    } catch {
      this.post({
        type: 'index_status',
        payload: { ready: false, fileCount: 0 },
      });
      setIndexStatusBar('error', { message: '读取索引状态失败。' });
    }
  }

  // ─────────── Webview 消息分发 ───────────

  private onWebviewMessage(msg: WebviewInboundMessage): void {
    switch (msg.type) {
      case 'ready':
        // W12.3 · 冷启动指标：webview DOM 就绪（距 activate 起点的毫秒数）
        perfProbe.markWebviewReady();
        this.pushProviderStatus();
        this.pushModelConfig(); // 首次就绪即推送模型配置，避免 ModelConfigPanel 显示空白
        this.pushSearchConfig(); // 推送联网搜索配置，避免设置页 API Key 显示空白
        this.pushEmbedConfig(); // 推送索引配置，避免设置页索引配置显示空白
        this.pushApprovalPolicyConfig(); // 推送审批策略，避免设置页「审批」Tab 显示硬编码默认值
        this.post({ type: 'collab_config', payload: readCollabConfig() }); // 推送协作配置（FR-12）
        this.pushCostSummary();
        this.pushSessionList();
        // 启动优化：索引状态查询会触发 codebase index + embedder 初始化（local-bert 5–10s）。
        // 让首屏消息先全部送达，再在空闲窗口初始化索引。
        {
          const statusTimer = setTimeout(() => {
            if (DualMindChatPanel.current !== this) return;
            this.pushIndexStatus();
          }, 1_500);
          statusTimer.unref?.();
        }
        this.pushModeStatus();
        // v2.3.5 · webview 重载后卡片会随消息流一起清空，按 DB 状态恢复一张
        if (this.currentSession) this.restorePlanCard(this.currentSession.id);
        this.pushLocale(); // M7-7 · 透传语言，webview 端固定文案据此本地化
        this.pushNickname(); // 推送用户自定义昵称
        this.pushGeneralPrefs(); // 设置 → 通用 →「能力开关」初值
        this.pushMaxTurns(); // 设置 → 通用 →「最大循环轮次」初值
        // W7e4 · 恢复上次持久化的 todo 列表
        this.pushTodoList(this.getTodos());
        // 首次打开尝试自动恢复最近 session
        this.tryRestoreLatestSession();
        // K4 可达性：重放等待中的审批/提问（webview 重载后 pending 状态已丢，卡片消失）
        // 必须在 history 之后：webview 收到 history 会清空弹窗状态，先重放会被立刻清掉。
        this.replayPendingInteractions();
        // v2.6 · webview 重载后恢复暂停横幅（宿主仍持有暂停上下文）
        if (this.pausedContext) {
          this.post({ type: 'task_paused', paused: true, queued: this.pausedContext.queue.length });
        }
        // v2.7.5 · 重载后若别处还有执行中的团队，先恢复它的会话——否则第一条消息
        // 会新建会话，旧团队在侧栏“消失”（数据仍在库里，用户会以为丢了）。
        void this.restoreSessionForExecutingTeam()
          .catch((e) => log.warn({ err: String(e) }, 'restoreSessionForExecutingTeam failed'))
          // v2.1 · 重启恢复：上次任务是否被硬中断（只提示，不自动续跑）
          .finally(() => {
            // v2.9.2 · 先让用户处理主任务中断，再唤醒 Leader 处理成员汇报，避免覆盖恢复点
            void this.checkInflightInterruption().finally(() =>
              this.maybeWakeLeaderForPendingWork(),
            );
          });
        // v2.1 · @ 义务超时扫描：启动时补一次（不再只靠侧栏拉数据时触发，也不加定时器）
        this.sweepExpiredObligations(this.currentSession?.id ?? 'default');
        // v2.1.4 · 邮箱清理：启动时清一次已结算旧行（事件驱动，无定时器）
        this.gcCollabMailbox();
        break;

      case 'send_user_input':
        // FR-10.2 R3 · 暂停期间不新开任务：消息只入队，等「继续」时一并消费
        if (this.pausedContext) {
          this.enqueueWhilePaused(msg.text, msg.images);
          break;
        }
        // AC-2.7.5：直接说「可以开始组建了」等同点击按钮。
        // 只在 requirement 阶段生效，避免执行中误触。
        if (this.tryStartPlanningByText(msg.text)) break;
        // v2.3.6 · planning 阶段打字“可以 / 不要前端”等同卡片按钮（之前完全没接）
        if (this.tryHandlePlanFeedbackByText(msg.text)) break;
        // v1.6 · 用户新输入 = 新的轮次：重新允许一次收尾兜底续跑
        this.mailboxResumeUsed = false;
        this.teamPendingResumeUsed = false;
        this.startTask(msg.text, msg.images, { origin: 'user' }).catch((e) => {
          const err = toAgentError(e);
          log.error({ code: err.code, msg: err.message }, 'startTask failed');
        });
        break;

      case 'abort':
        if (this.taskLoop) {
          this.taskLoop.abort();
        } else {
          // TaskLoop 尚未就绪（仍在异步准备阶段）→ 预约中止，避免第一次点击被丢弃
          this.pendingAbort = true;
          log.info({}, 'abort requested before TaskLoop ready; queued as pendingAbort');
        }
        // 解除一切挂起的用户交互：审批卡片 / 提问弹窗。
        // 两者虽已监听 signal，但 TaskLoop 未就绪时 signal 尚不存在，
        // 这里兜底一次，确保 Stop 后不会有 await 永远挂着。
        this.cancelAllPendingApprovals('user abort');
        this.cancelAllPendingAsk('user abort');
        // W7b4a: Stop 按钮同时 kill 所有后台 session
        try {
          this.terminalManager.killAll();
        } catch {
          /* ignore */
        }
        break;

      case 'pause_task':
        // FR-10.1 R1 · 打断 = 本轮结束后暂停（不硬杀工具）
        this.pauseTask();
        break;

      case 'resume_task':
        this.resumeTask().catch((e) => {
          log.error({ err: String(e) }, 'resume_task failed');
        });
        break;

      case 'terminate_task':
        this.terminateTask().catch((e) => {
          log.error({ err: String(e) }, 'terminate_task failed');
        });
        break;

      case 'open_settings':
        this.pushGeneralPrefs();
        this.pushMaxTurns();
        vscode.commands.executeCommand('workbench.action.openSettings', 'devSeeker');
        break;

      case 'update_general_pref':
        void this.handleUpdateGeneralPref(msg.field, msg.value);
        break;

      case 'set_max_turns':
        void this.handleSetMaxTurns(msg.maxTurns);
        break;

      case 'open_model_config':
        this.pushModelConfig();
        this.pushSearchConfig();
        this.pushEmbedConfig();
        this.pushApprovalPolicyConfig();
        this.pushGeneralPrefs(); // 进入设置页时一并回推「能力开关」（webview 请求的这个消息）
        this.pushMaxTurns(); // 进入设置页时一并回推「最大循环轮次」
        this.post({ type: 'collab_config', payload: readCollabConfig() }); // 进入设置页时回推「协作」配置
        break;

      case 'update_model_config':
        this.handleUpdateModelConfig(msg.track, msg.level, msg.field, msg.value);
        break;

      case 'fetch_provider_models':
        this.fetchProviderModels(msg.track, msg.level);
        break;

      case 'test_provider':
        this.handleTestProvider(msg.track, msg.level);
        break;

      case 'update_search_config':
        this.handleUpdateSearchConfig(msg.field, msg.value);
        break;

      case 'update_approval_policy':
        void this.handleUpdateApprovalPolicy(msg.values);
        break;

      case 'update_collab_config':
        // 不做乐观 UI：写盘后回推快照，webview 只信任回推值（同 general-prefs 纪律）
        void writeCollabConfig(msg.field, msg.value).then((res) => {
          this.post({ type: 'collab_config', payload: res.config });
        });
        break;

      case 'get_teams': {
        // v2.3.1 · 统一按宿主会话归属（UI 的 'default' 兑底只在真的没会话时生效）
        const sid = this.collabSessionId(msg.sessionId);
        // v2.8.8 · 旧版本创建的执行中团队没有评审群/成员 AGENT.md：拉侧栏数据时补建/补物化一次
        for (const t of this.teamStore?.list(sid) ?? []) {
          if (t.phase !== 'executing') continue;
          this.ensureTeamReviewGroup(t);
          // v3.4.0 · 审计/自动升级成员定义；手改或未知旧文件只提示，不覆盖
          this.ensureMemberAgentsFresh(t);
        }
        // v3.5.0 · 重载后把中断的评审轮次用现有意见进入汇总
        this.recoverReviewRounds(sid);
        // 一次请求拿全部侧栏数据：团队 + 窗口 + 时间线
        this.pushTeams(sid);
        this.pushThreads(sid);
        this.pushWorkEvents(sid);
        // 顺带扫描 @ 超时（AC-4.2.2）—— 不注册常驻定时器（契约 C6）
        this.sweepExpiredObligations(sid);
        // v2.1 · 协作线程沉淀：侧栏是「用户在看有没有事发生」的时刻，
        // 也是天然的静默判定点（默认 5 分钟阈值）
        void this.sedimentCollabThreads(sid);
        break;
      }

      case 'export_collab':
        void this.handleExportCollab(this.collabSessionId(msg.sessionId));
        break;

      case 'delete_team':
        // v2.2.0 · 删除团队（FR-13）：级联清线程 + 进度快照，执行中拒绝
        // 注：删除**不**造会话（create 才造），否则「删一个旧团队」反而新建一个空会话
        // v2.3.5 · 以团队自己的 session_id 为准，避免扫错会话的线程
        this.handleDeleteTeam(
          this.teamSessionId(msg.teamId) ?? this.collabSessionId(msg.sessionId),
          msg.teamId,
        );
        break;

      case 'get_thread_messages':
        this.handleGetThreadMessages(msg.threadKey, {
          ...(msg.afterSeq !== undefined ? { afterSeq: msg.afterSeq } : {}),
          ...(msg.beforeSeq !== undefined ? { beforeSeq: msg.beforeSeq } : {}),
          ...(msg.limit !== undefined ? { limit: msg.limit } : {}),
        });
        break;

      case 'open_agent_chat':
        // v2.3.8 · 人 ↔ 成员对话窗口（v2.8.8 起改为只读的主↔成员记录）
        this.handleOpenAgentChat(msg.sessionId, msg.agentId, msg.agentName);
        break;

      case 'open_review_group':
        // v2.8.8 · 团队评审群（只读旁观）
        this.handleOpenReviewGroup(msg.sessionId, msg.teamId);
        break;

      case 'send_thread_message':
        // v2.3.8 · 窗口内发言（人↔成员 / 群聊）
        this.handleSendThreadMessage(msg.threadKey, msg.text);
        break;

      case 'save_thread_spill': {
        // v2.4.0 · webview 淘汰的内存条目落盘（失败静默：缓存不影响主链路）
        // v2.4.2 · 异步写 + per-file 串行队列；归属会话优先用前端真实 id
        // （在途消息可能属于已经切走的会话）
        const root = getPrimaryRootPath();
        if (root && msg.messages?.length) {
          const sid = this.spillSessionId(msg.sessionId);
          const file = threadSpillPath(root, sid, msg.threadKey);
          void appendSpill(file, msg.messages).catch((e) => {
            log.warn({ err: String(e), file }, 'appendSpill failed');
          });
          // v2.4.2 · 运行期预算兜底：不注册定时器（C6），用写入计数触发
          this.spillWriteCount++;
          if (this.spillWriteCount % 500 === 0) {
            void gcSpill(root).catch(() => { /* 缓存维护失败不影响主链 */ });
          }
        }
        break;
      }
      
      case 'load_thread_spill': {
        // v2.4.0 · 内存无缓冲时读回落盘缓存，先把最近一页画出来
        // v2.4.2 · 块读（与文件总大小无关）；回包带 sessionId 供前端校验
        const root = getPrimaryRootPath();
        const threadKey = msg.threadKey;
        const sid = this.spillSessionId(msg.sessionId);
        const load = root
          ? readTail(threadSpillPath(root, sid, threadKey))
          : Promise.resolve([] as unknown[]);
        void load
          .then((messages) => {
            this.post({
              type: 'thread_spill',
              threadKey,
              sessionId: sid,
              messages: messages as never,
            });
          })
          .catch((e) => {
            log.warn({ err: String(e), threadKey }, 'readTail failed');
            this.post({
              type: 'thread_spill',
              threadKey,
              sessionId: sid,
              messages: [] as never,
            });
          });
        break;
      }

      case 'team_create':
        // v2.3.1 · 写侧先保证有真会话（否则团队会落到 'default' 桶）
        // v2.3.5 · 加上 catch：写失败/存储降级时必须告知用户，不能变成“点了没反应”
        void this.ensureCollabSession()
          .then((sid) => this.handleTeamCreate(sid, msg.name))
          .catch((e) => this.post({
            type: 'team_feedback_result',
            payload: {
              teamId: '',
              action: 'hold',
              reason: `创建团队失败：${e instanceof Error ? e.message : String(e)}`,
            },
          }));
        break;

      case 'team_start_planning':
        // v2.3.5 · 已有团队 → 以它自己的 session_id 为准，避免造新会话把老团队写丢
        void this.ensureCollabSession(this.teamSessionId(msg.teamId))
          .then((sid) => this.handleTeamStartPlanning(sid, msg.teamId))
          .catch((e) => this.post({
            type: 'team_feedback_result',
            payload: {
              teamId: msg.teamId,
              action: 'hold',
              reason: `开始组建失败：${e instanceof Error ? e.message : String(e)}`,
            },
          }));
        break;

      case 'team_submit_feedback':
        void this.ensureCollabSession(this.teamSessionId(msg.teamId))
          .then((sid) => this.handleTeamFeedback(sid, msg.teamId, msg.text))
          .catch((e) => this.post({
            type: 'team_feedback_result',
            payload: {
              teamId: msg.teamId,
              action: 'hold',
              reason: `处理反馈失败：${e instanceof Error ? e.message : String(e)}`,
            },
          }));
        break;

      case 'update_embed_config':
        this.handleUpdateEmbedConfig(msg.field, msg.value);
        break;

      case 'probe_embed':
        void this.handleProbeEmbed();
        break;

      case 'get_skills_config':
        this.pushSkillsConfig();
        break;

      case 'update_skills_config':
        this.handleUpdateSkillsConfig(msg.field, msg.value);
        break;

      case 'open_skills_dir':
        void this.openSkillsDir();
        break;

      case 'reload_skills':
        // 手动新增/修改 SKILL.md 后立即生效（等待在途配置写入，再清缓存重新扫描）
        void this.reloadSkills();
        break;

      case 'set_nickname':
        void this.handleSetNickname(msg.nickname);
        break;

      case 'get_first_run_status':
        this.pushFirstRunStatus();
        break;

      case 'complete_onboarding':
        void this.handleCompleteOnboarding(msg.nickname);
        break;

      case 'new_session':
        this.handleNewSession();
        break;

      case 'reindex':
        // W7c2 · 黄条"立即建索引"按钮 → 转到统一命令入口（与命令面板一致）
        void vscode.commands.executeCommand('devSeeker.reindex');
        break;

      case 'load_session':
        this.handleLoadSession(msg.sessionId).catch((e) =>
          log.error({ err: String(e) }, 'load_session failed'),
        );
        break;

      case 'delete_session':
        this.handleDeleteSession(msg.sessionId).catch((e) =>
          log.error({ err: String(e) }, 'delete_session failed'),
        );
        break;

      case 'set_preferred_provider':
        this.setPreferredProviderId(msg.providerId).then(() => this.pushProviderStatus());
        break;

      case 'set_mode':
        this.handleSetModeFromUser(msg.mode);
        break;

      case 'collab_mode_switch':
        // v2.1.2 · 协作模式（qa/expert/team）—— 决定 can() 矩阵与发送守卫 。
        // 与 set_mode 正交：工作模式管工具白名单，协作模式管能力矩阵。
        // v2.6 · FR-1.4 R2：团队执行中**不再拒绝降级** —— 切到专家时成员转 `paused`
        // 但保留（AC-1.4.1），切回团队再恢复（AC-1.4.2）。
        if (msg.mode === 'team') {
          const resumed = this.resumePausedMembers(this.currentSession?.id ?? 'default');
          // v2.8.5 · 团队常驻成员：恢复队列
          this.memberRuntimes.resumeAll();
          // v2.8.10 · 切回团队时续跑被中断的成员任务
          void this.resumeInterruptedMemberTasks(this.currentSession?.id ?? 'default')
            .catch((e) => log.warn({ err: String(e) }, 'resumeInterruptedMemberTasks failed'))
            .finally(() => this.maybeWakeLeaderForPendingWork());
          this.runtimeCollabMode = 'team';
          if (resumed > 0) {
            this.post({
              type: 'team_feedback_result',
              payload: {
                teamId: '',
                action: 'hold',
                reason: `已切回团队模式：${resumed} 个成员恢复为「进行中」`,
              },
            });
          }
        } else {
          const paused = this.pauseActiveMembers(this.currentSession?.id ?? 'default');
          // v2.8.5 · 团队常驻成员：暂停队列（当前任务允许跑完，不再取新任务）
          this.memberRuntimes.pauseAll();
          this.runtimeCollabMode = msg.mode;
          // 用户显式选择必须生效：`collabModeOverride` 是「团队创建/执行」留下的强制覆盖，
          // 不清掉会把用户选的专家模式又拽回 team（行为上等于“拒绝降级”）。
          if (this.collabModeOverride === 'team') this.collabModeOverride = null;
          if (paused > 0) {
            this.post({
              type: 'team_feedback_result',
              payload: {
                teamId: '',
                action: 'hold',
                reason: `已切到 ${msg.mode} 模式：${paused} 个成员已暂停（记录保留），可随时切回团队继续`,
              },
            });
          }
        }
        log.info({ mode: msg.mode }, 'collab mode switched by user');
        break;

      case 'ask_question_response':
        this.handleAskQuestionResponse(msg.requestId, msg.answers, msg.cancelled);
        break;

      case 'approval_response':
        this.handleApprovalResponse(msg.requestId, msg.decision);
        break;

      case 'clear_history':
        void this.handleClearHistory();
        break;

      case 'open_memory':
        void this.handleOpenMemory();
        break;

      case 'export_session':
        this.handleExportSession();
        break;

      case 'check_updates':
        this.handleCheckUpdates();
        break;

      case 'about':
        this.handleAbout();
        break;

      case 'switch_to_agent_after_plan':
        this.handleSwitchToAgentAfterPlan();
        break;

      case 'revert_step':
        this.handleRevertStep(msg.checkpointId).catch((e) =>
          log.error({ err: String(e) }, 'revert_step failed'),
        );
        break;

      case 'revert_hunk':
        this.handleRevertHunk(msg.relPath, msg.hunkUnified, msg.nonce).catch((e) =>
          log.error({ err: String(e), nonce: msg.nonce }, 'revert_hunk failed'),
        );
        break;

      case 'accept_diff': {
        // webview Accept 单文件 → 清除 inline diff 装饰与快照
        const wsRoot = getPrimaryRootPath();
        const absPath = resolveInsideWorkspace(wsRoot, msg.relPath);
        if (!absPath) {
          log.warn({ relPath: msg.relPath }, 'accept_diff rejected: path outside workspace');
          break;
        }
        DualMindChatPanel.inlineDiffController?.acceptFile(absPath);
        // 清理该文件对应的 step checkpoint（不再需要回滚）
        this.cleanupCheckpointsOnAccept(msg.relPath).catch((e: unknown) =>
          log.warn({ err: String(e), relPath: msg.relPath }, 'accept_diff checkpoint cleanup failed'),
        );
        break;
      }

      case 'accept_all_diffs':
        // webview Accept All → 清除所有 inline diff 装饰与快照
        DualMindChatPanel.inlineDiffController?.acceptAllFiles();
        // 清理所有 step checkpoint（全量接受，不再需要回滚）
        this.cleanupAllStepCheckpoints().catch((e: unknown) =>
          log.warn({ err: String(e) }, 'accept_all_diffs checkpoint cleanup failed'),
        );
        break;

      case 'reject_diff': {
        // webview Reject 单文件 → 回滚该文件 + 清除 inline diff 装饰与快照
        // 卡片契约 K5：UI 声明（已拒绝）必须等于实际动作——成功/失败/无 checkpoint 都要回执
        const wsRoot = getPrimaryRootPath();
        const absPath = resolveInsideWorkspace(wsRoot, msg.relPath);
        if (!absPath) {
          this.post({ type: 'reject_result', relPath: String(msg.relPath), ok: false, message: '文件路径超出工作区范围' });
          break;
        }
        const controller = DualMindChatPanel.inlineDiffController;
        if (msg.checkpointId) {
          this.handleRevertStep(msg.checkpointId).then(
            () => {
              // checkpoint 已把文件恢复到修改前 → 丢弃装饰与快照（避免二次 hunk 回滚）
              controller?.discardFile(absPath);
              this.post({ type: 'reject_result', relPath: msg.relPath, ok: true });
            },
            (e: unknown) => {
              log.error({ err: String(e), checkpointId: msg.checkpointId }, 'reject_diff revert failed');
              this.post({
                type: 'reject_result',
                relPath: msg.relPath,
                ok: false,
                message: `回滚失败：${e instanceof Error ? e.message : String(e)}`,
              });
            },
          );
        } else {
          // 无 checkpoint：退化为 hunk 级回滚（尽力回滚，失败如实回报）
          log.warn({ relPath: msg.relPath }, 'reject_diff: no checkpointId, fallback to hunk revert');
          void (controller
            ? controller.rejectFile(absPath)
            : Promise.resolve({ ok: false, message: 'InlineDiffController 未初始化' })
          ).then(
            (res) => {
              this.post({
                type: 'reject_result',
                relPath: msg.relPath,
                ok: res.ok,
                ...(res.ok
                  ? {}
                  : { message: `该文件没有可用的 checkpoint：${res.message ?? '内容未回滚'}` }),
              });
            },
            (e: unknown) => {
              log.error({ err: String(e), relPath: msg.relPath }, 'reject_diff hunk revert failed');
              this.post({
                type: 'reject_result',
                relPath: msg.relPath,
                ok: false,
                message: `回滚失败：${e instanceof Error ? e.message : String(e)}`,
              });
            },
          );
        }
        break;
      }

      case 'reject_all_diffs': {
        // webview Reject All → 逐文件回滚 + 清除 inline diff 装饰与快照
        const wsRoot = getPrimaryRootPath();
        // M6-4 · D-12：空列表可能被前端发成 undefined，不能直接 for...of
        const files = Array.isArray(msg.files) ? msg.files : [];
        for (const file of files) {
          const absPath = resolveInsideWorkspace(wsRoot, file?.relPath);
          if (!absPath) {
            this.post({ type: 'reject_result', relPath: String(file?.relPath), ok: false, message: '文件路径超出工作区范围' });
            continue;
          }
          if (file.checkpointId) {
            const controller = DualMindChatPanel.inlineDiffController;
            this.handleRevertStep(file.checkpointId).then(
              () => {
                // checkpoint 已完成内容回滚 → 丢弃装饰与快照
                controller?.discardFile(absPath);
                this.post({ type: 'reject_result', relPath: file.relPath, ok: true });
              },
              (e: unknown) => {
                log.error({ err: String(e), checkpointId: file.checkpointId }, 'reject_all_diffs revert failed');
                this.post({
                  type: 'reject_result',
                  relPath: file.relPath,
                  ok: false,
                  message: `回滚失败：${e instanceof Error ? e.message : String(e)}`,
                });
              },
            );
          } else {
            // 无 checkpoint：退化为 hunk 级回滚（尽力回滚，失败如实回报）
            log.warn({ relPath: file.relPath }, 'reject_all_diffs: no checkpointId, fallback to hunk revert');
            const controller = DualMindChatPanel.inlineDiffController;
            void (controller
              ? controller.rejectFile(absPath)
              : Promise.resolve({ ok: false, message: 'InlineDiffController 未初始化' })
            ).then(
              (res) => {
                this.post({
                  type: 'reject_result',
                  relPath: file.relPath,
                  ok: res.ok,
                  ...(res.ok
                    ? {}
                    : { message: `该文件没有可用的 checkpoint：${res.message ?? '内容未回滚'}` }),
                });
              },
              (e: unknown) => {
                log.error({ err: String(e), relPath: file.relPath }, 'reject_all_diffs hunk revert failed');
                this.post({
                  type: 'reject_result',
                  relPath: file.relPath,
                  ok: false,
                  message: `回滚失败：${e instanceof Error ? e.message : String(e)}`,
                });
              },
            );
          }
        }
        break;
      }

      case 'open_file':
        this.handleOpenFile(msg.path, msg.lineStart, msg.lineEnd).catch((e: unknown) =>
          log.error({ err: String(e) }, 'open_file failed'),
        );
        break;

      case 'open_preview':
        this.handleOpenPreview(msg.url).catch((e: unknown) =>
          log.error({ err: String(e) }, 'open_preview failed'),
        );
        break;

      case 'open_terminal':
        // 点击「↪终端」→ 在用户可见终端执行（fire-and-forget，不需等待返回）
        // 多行命令显式放行 shell integration：此调用以“用户可见”为首要目标（不消费输出），
        // AI 工具调用路径仍默认走 child_process 降级（多行守卫）。
        {
          const cmd = msg.command;
          if (cmd) {
            const cwd = msg.cwd ?? getPrimaryRootPath() ?? '';
            // 语法完整性预检（与 bash 工具侧同源）：历史会话中的坏命令（未闭合引号/反引号，
            // 如 2026-09-29 实测案例）经「↪终端」重放会让用户终端卡在 PS2 续行等待，此处拦截。
            void checkCommandParseComplete(cmd).then((check) => {
              if (check.incomplete) {
                log.warn({ cmd: cmd.slice(0, 120) }, 'open_terminal blocked: incomplete shell parse');
                void vscode.window.showWarningMessage(
                  `已阻止发送到终端：命令语法不完整（${check.detail}）。未闭合的引号/反引号会使终端卡在续行等待，请修正后重试。`,
                );
                return;
              }
              this.terminalManager
                .runCommandOnUserTerminal(
                  {
                    command: cmd,
                    cwd,
                  },
                  { allowMultilineShellIntegration: true },
                )
                .catch((e: unknown) => {
                  log.error({ err: String(e) }, 'open_terminal failed');
                });
            });
          }
        }
        break;

      case 'get_inline_edit_history': {
        // W15.4b · 查询 Inline Edit 历史
        const hist = this.getInlineEditHistory();
        const records = hist.getRecent(msg.filePath, msg.limit);
        this.post({ type: 'inline_edit_history', records });
        break;
      }

      case 'delete_sessions': {
        // Step 13: 批量删除会话
        const ids = msg.sessionIds as string[];
        for (const sid of ids) {
          this.handleDeleteSession(sid).catch((e: unknown) =>
            log.error({ err: String(e), sid }, 'delete_session failed'),
          );
        }
        break;
      }

      case 'update_session_tags': {
        // Step 13: 更新标签（未来持久化扩展）
        log.info({ sessionId: msg.sessionId, tags: msg.tags }, 'update_session_tags');
        break;
      }

      case 'get_skills':
        // 内置 registry + SkillLoader（内置种子/用户级/工作区）合并后推送
        void this.pushSkillList();
        break;

      case 'execute_skill': {
        // Step 12: 将 Skill 命令作为用户输入发送
        const skillText = msg.args ? `/${msg.name} ${msg.args}` : `/${msg.name}`;
        this.post({ type: 'task_event', event: { type: 'task_start', taskId: `skill-${Date.now()}`, userInput: skillText } });
        // 将消息发送给 LLM 处理（复用现有 send_user_input 机制）
        break;
      }
    }
  }

  // ─────────── Session 生命周期 ───────────

  /**
   * 面板启动时尝试恢复最近会话。
   * 为避免「新建会话却显示旧内容」的困惑，当前策略改为：
   * 仅推送空 history + 会话列表，让用户主动从侧边栏选择要恢复的会话。
   */
  private tryRestoreLatestSession(): void {
    this.post({ type: 'history', messages: [] });
    this.pushSessionList();
    // 不再自动设置 currentSession = latest，
    // 用户需要在侧边栏手动点击历史会话才能恢复内容。
    // 与“UI 回到未加载会话”保持一致：使仍进行中的旧恢复推送失效，
    // 避免清单出现会话文件但消息流为空的错位。
    this.restoreGeneration++;
  }

  private handleNewSession(): void {
    // v2.6 · 暂停态属于旧会话：先按「终止」落盘（未消费消息标记已降级）
    this.dropPausedTaskOnSessionChange();
    // P0 · 记忆自动提炼：旧会话结束前触发 onSessionEnd
    const memManager = this.memoryManager;
    const oldSessionMessages = this.currentSession?.messages;
    if (memManager && oldSessionMessages && oldSessionMessages.length > 0) {
      const oldSessionId = this.currentSession?.id ?? 'default';
      void this.extractionSessionContext.run(oldSessionId, () =>
        memManager.onSessionEnd(oldSessionMessages),
      ).catch((e) => {
        log.warn({ err: String(e) }, 'onSessionEnd failed on new session');
      });
    }
    this.taskLoop?.abort();
    this.taskLoop = null;
    this.currentSession = undefined;
    // 会话切换：记忆快照必须失效，避免旧会话的 L0/L2 内容进入新会话
    this.frozenMemorySnapshot = undefined;
    this.costTracker.resetSession();
    this.skillDedup.clear(); // W9.11 · 新会话清除 ALREADY LOADED 记录
    // v2.1.6 · 协作运行时状态必须跟着会话重置：去重表 / 对聊计数 / 挂起 /
    // inform 与 replan 配额 / 出口频率都是「会话内」语义，跨会话携带会误伤。
    this.resetCollabRuntimeState();
    this.cancelAllPendingAsk('new session');
    this.cancelAllPendingApprovals('new session');
    this.pendingDiffs.clear();
    this.restoredDiffKeys.clear(); // B5 · 新会话清空已恢复 diff 记录
    this.restoreGeneration++; // 使进行中的旧恢复失效
    // 新会话清空 workspaceState 中的 todo 列表，避免 webview 重新加载时恢复旧 todo
    this.setTodosAndPush([]);
    this.post({ type: 'history', messages: [] });
    this.pushSessionList();
    this.pushCostSummary();
  }

  /**
   * v2.1.6 · 重置会话级的协作运行时状态。
   *
   * 为什么必须做：`AntiOscillation` 与 `OutboundRateCounter` 都是**纯内存**状态。
   * 不重置的话，上一个会话的去重表、对聊刹车、配额会带到新会话：
   * 用户新建会话后可能因为“同一条消息 5 分钟内已发过”而被莫名拦住。
   */
  private resetCollabRuntimeState(): void {
    this.antiOscillation.reset();
    // v2.6 · 成员续跑回调按会话归属，切会话必须清（旧会话的成员不属于新会话）
    this.memberResumers.clear();
    this.leaderEditedPathsBySession.clear();
    // 写锁同理：旧会话残留的 owner 会挡住新会话同名文件
    this.writeLocks.reset();
    this.getWriteReservations().reset();
    this.outboundCounter.reset();
    this.lastObligationSweepAt = 0;
    this.lastProgress.clear();
    this.progressReportedForTask = false;
    this.lastInboxTotal = -1;
    this.pendingLeaderDmMirrors = [];
    this.taskStarting = false;
    // v1.6 · 模式覆盖是会话内的临时态：切会话/清历史必须复位
    this.collabModeOverride = null;
    this.mailboxResumeUsed = false;
    this.teamPendingResumeUsed = false;
  }

  /**
   * FR-10.2 R2 · 加载会话时收口「暂停中｜未消费」残留。
   *
   * 暂停态是进程内的：宿主重启后这些消息再也不可能被继续消费，留在原地会让模型
   * 把它们当成普通用户指令（用户以为已经执行过）。统一改标为已降级并落库。
   */
  private reconcilePausedQueueOnLoad(session: StoredSession): StoredSession {
    let changed = 0;
    const messages = session.messages.map((m) => {
      if (typeof m.content !== 'string' || !m.content.startsWith(PAUSED_QUEUE_PREFIX)) return m;
      changed += 1;
      return { ...m, content: m.content.replace(PAUSED_QUEUE_PREFIX, PAUSED_ORPHAN_PREFIX) };
    });
    if (changed === 0) return session;
    const next: StoredSession = { ...session, messages, updatedAt: Date.now() };
    void this.sessionStore.saveSession(next).catch((e) => {
      log.warn({ err: String(e), sessionId: session.id }, 'reconcilePausedQueueOnLoad save failed');
    });
    log.info({ sessionId: session.id, count: changed }, 'paused queue reconciled to degraded on load');
    return next;
  }

  private async handleLoadSession(sessionId: string): Promise<void> {
    const loaded = this.sessionStore.getSession(sessionId);
    if (!loaded) return;
    // v2.6 · 暂停态属于旧会话：先按「终止」落盘（未消费消息标记已降级）
    this.dropPausedTaskOnSessionChange();
    // FR-10.2 R2 · 宿主重启后没有内存暂停态，会话里残留的「暂停中｜未消费」
    // 没有任何人能继续消费，必须改标成「已降级」而不是伪装成普通用户消息。
    let s = this.reconcilePausedQueueOnLoad(loaded);
    // P0 · 记忆自动提炼：切换会话前对旧会话触发 onSessionEnd
    const memManager = this.memoryManager;
    const oldSessionMessages = this.currentSession?.messages;
    if (memManager && oldSessionMessages && oldSessionMessages.length > 0) {
      const oldSessionId = this.currentSession?.id ?? 'default';
      void this.extractionSessionContext.run(oldSessionId, () =>
        memManager.onSessionEnd(oldSessionMessages),
      ).catch((e) => {
        log.warn({ err: String(e) }, 'onSessionEnd failed on session switch');
      });
    }
    this.taskLoop?.abort();
    this.taskLoop = null;
    this.currentSession = s;
    // 会话切换：记忆快照按新会话重建（旧会话的冻结记录不能复用）
    this.frozenMemorySnapshot = undefined;
    await this.validateSessionSnapshotOnLoad(s.id);
    if (this.currentSession?.id === s.id) s = this.currentSession;
    // v2.3.1 · 加载会话时认领历史遗留的 'default' 协作数据（时间守卫不会抢更早的会话）
    this.adoptOrphanCollabData(s.id, s.createdAt);
    // v2.3.2 / v2.3.5 · 会话里可能已经有“方案已输出但没入卡片”的卡死状态 → 补采集一次。
    // 注意：这里**不** announcing（用户只是切会话，不需要弹错误）。
    this.capturePlanFromAssistant(s.id, { announce: false });
    this.costTracker.resetSession();
    this.skillDedup.clear(); // W9.11 · 切换会话清除 ALREADY LOADED 记录
    // v2.1.6 · 换会话 = 新的对话上下文，防震荡与频率计数全部清零
    this.resetCollabRuntimeState();
    this.cancelAllPendingAsk('session switched');
    this.cancelAllPendingApprovals('session switched');
    this.pendingDiffs.clear();
    this.restoredDiffKeys.clear(); // B5 · 切换会话清空已恢复 diff 记录
    this.restoreGeneration++; // 使进行中的旧恢复失效
    this.post({
      type: 'history',
      sessionId: s.id,
      messages: s.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool')
        .map((m) => ({
          role: m.role,
          content:
            typeof m.content === 'string'
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .filter((p) => p.type === 'text')
                    .map((p) => (p.type === 'text' ? p.text : ''))
                    .join('\n')
                : '',
        })),
    });
    this.pushCostSummary();
    this.pushSessionList();
    // v2.3.5 · 卡片必须“按状态渲染”，不能依赖 push 事件的历史：
    // `history` 是整体替换消息流的，之前捕获时推的卡片会被它冲掉。
    // 所以这里在 history 之后，直接按 DB 里的 team.plan 重推一张。
    this.restorePlanCard(s.id);
    // v1.6 · 重载/切回有执行中团队的会话时恢复 team override，
    // 否则第二轮起成员通信/汇报会被 UI 的 expert 模式收窄
    // v2.6 · 但成员全部暂停（用户主动切到专家）时不恢复，否则等于拒绝降级
    this.collabModeOverride = this.hasRunningTeamMembers() ? 'team' : null;
    // Phase 3 · 恢复会话时重新推送 diff 数据，让 ChangeSummary 和 inline decorations 重建
    void this.restoreDiffsForSession(s);

    // ── Phase 5 Phase D C2 · Plan 恢复 ──
    // 若 session 关联了 planId 且 plan 状态为 in_progress，自动加载并缓存
    if (s.planId) {
      const wsRoot = getPrimaryRootPath();
      if (wsRoot) {
        try {
          const { getPlan } = await import('../core/task/plan-file-manager.js');
          const plan = await getPlan(s.planId, wsRoot);
          if (plan && plan.meta.status === 'in_progress') {
            const xml = await formatApprovedPlanXml(s.planId, wsRoot);
            if (xml) {
              this.cachedPlanXml = xml;
              log.info({ planId: s.planId }, 'C2: plan restored from session, cachedPlanXml ready');
            }
          }
        } catch (e) {
          log.warn({ err: String(e), planId: s.planId }, 'C2: plan restore failed');
        }
      }
    }
    // v2.8.10 · 打开含执行中团队的会话时，自动续跑被中断的成员任务（非团队模式自动跳过）
    void this.resumeInterruptedMemberTasks(s.id)
      .catch((e) => log.warn({ err: String(e) }, 'resumeInterruptedMemberTasks failed'))
      .finally(() => this.maybeWakeLeaderForPendingWork());
  }

  /**
   * v2.4.2 · 启动时的本地缓冲缓存维护（不注册定时器 —— 契约 C6）。
   *
   * 1. `gcSpill`：清压缩残留（崩溃留下的 *.tmp）并按总预算淘汰最久未用；
   * 2. 把 `default/` 孤儿目录并入真实会话 —— 2.3.1 之前 UI 在无会话时
   *    用 'default' 兑底，那批缓存不迁移就永远读不到。
   */
  private maintainSpillCache(): void {
    const root = getPrimaryRootPath();
    if (!root) return;
    void gcSpill(root)
      .then(async (res) => {
        if (res.deletedFiles > 0) log.info(res, 'thread spill gc');
        let sessionId: string | undefined;
        try {
          sessionId = this.currentSession?.id ?? this.sessionStore.listSessions()[0]?.id;
        } catch {
          sessionId = this.currentSession?.id;
        }
        if (!sessionId) return;
        const moved = await migrateDefaultSpillDir(root, sessionId);
        if (moved > 0) log.info({ sessionId, moved }, 'adopted default spill dir');
      })
      .catch((e) => log.warn({ err: String(e) }, 'spill cache maintenance failed'));
  }

  private async handleDeleteSession(sessionId: string): Promise<void> {
    await this.sessionStore.deleteSession(sessionId);
    // v2.1 · 级联清理协作数据（v2.0.2 之前只删 sessions，其余五张表变孤儿行）
    this.purgeCollabSessionData(sessionId);
    // v2.4.2 · 本地缓冲缓存跟着会话走，否则删除会话后目录永久残留
    const root = getPrimaryRootPath();
    if (root) {
      void purgeSpill(sessionSpillDir(root, sessionId))
        .catch((e) => log.warn({ err: String(e), sessionId }, 'purge spill dir failed'));
    }
    if (this.currentSession?.id === sessionId) {
      this.handleNewSession();
    } else {
      this.pushSessionList();
    }
  }

  /**
   * v2.1 · 删除某会话的协作数据（threads / thread_messages / mailboxes /
   * mention_obligations / work_events）与团队记录。
   *
   * 失败不阻塞会话删除：数据卫生是次要目标，不能因为清理失败就让用户删不掉会话。
   */
  private purgeCollabSessionData(sessionId: string): void {
    const db = this.sqliteDb;
    if (!db) return;
    try {
      const threads = new ThreadStore(db);
      // 先记下 threadKey：删完就查不到了，而沉淀水位存在 meta 里需要一并清
      const threadKeys = threads.listThreads(sessionId).map((t) => t.threadKey);
      const removed = threads.deleteSession(sessionId);
      for (const key of threadKeys) clearSedimentedSeq(db, key);
      const store = this.teamStore;
      if (store) {
        for (const team of store.list(sessionId)) {
          // v2.1.8 · 进度快照也要跟着团队一起删，否则重新建同名团队会继承旧进度
          try { clearProgressSnapshot(db, team.teamId); } catch { /* ignore */ }
          this.lastProgress.delete(team.teamId);
          store.delete(team.teamId);
        }
      }
      if (removed > 0) {
        log.info({ sessionId, threads: removed }, 'collab session data purged');
      }
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'purgeCollabSessionData failed; session deleted anyway');
    }
  }

  /** 清空所有会话历史 */
  private async handleClearHistory(): Promise<void> {
    // v2.6 · 暂停态属于旧会话：先按「终止」落盘（未消费消息标记已降级）
    this.dropPausedTaskOnSessionChange();
    // 终止当前任务
    this.taskLoop?.abort();
    this.taskLoop = null;
    this.currentSession = undefined;
    this.costTracker.resetSession();
    this.skillDedup.clear();
    // v2.1.6 · 清历史同样要清协作运行时状态
    this.resetCollabRuntimeState();
    this.cancelAllPendingAsk('clear history');
    this.cancelAllPendingApprovals('clear history');
    this.pendingDiffs.clear();
    this.restoredDiffKeys.clear();
    this.restoreGeneration++; // 使进行中的旧恢复失效
    this.setTodosAndPush([]);
    // P2-7 · 新会话重置语义探测节流（同一新会话允许再探测一次）
    this.semanticDebugProbeDone = false;
    // P1-4 · 清空历史后的 debug 分档为陈旧状态，复位避免误注入
    this.debugTier = undefined;
    this.debugTierFresh = false;

    // 清空 session store（写入队列串行执行：必须等真正删完再推会话列表，否则列表会短暂残留旧会话）
    await this.sessionStore.clearAll();
    // v2.1 · 同时清空协作数据，避免清历史后侧栏还挂着旧团队/窗口
    try {
      const db = this.sqliteDb;
      if (db) {
        new ThreadStore(db).deleteAll();
        clearAllSedimentedSeqs(db);
        // v2.1.8 · 团队与进度快照也要清，否则侧栏重新拉取时旧团队会“复活”
        this.teamStore?.deleteAll();
        clearAllProgressSnapshots(db);
      }
    } catch (e) {
      log.warn({ err: String(e) }, 'clear collab data failed');
    }
    // v2.4.2 · 清历史也要清本地缓冲缓存（否则重开旧窗口会秒开出已删会话的内容）
    {
      const root = getPrimaryRootPath();
      if (root) {
        void purgeSpill(spillRootDir(root))
          .catch((e) => log.warn({ err: String(e) }, 'purge spill root failed'));
      }
    }
    this.post({ type: 'history', messages: [] });
    this.pushSessionList();
    this.pushCostSummary();
    log.info('all sessions cleared by user');
  }

  /**
   * 记忆管理：QuickPick 浏览工作区记忆列表 → 打开只读详情文档。
   * 原实现调用未注册命令 'devSeeker.openMemory'（恒抛 command not found）。
   */
  private async handleOpenMemory(): Promise<void> {
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) {
      void vscode.window.showWarningMessage('未打开工作区，无法浏览记忆。');
      return;
    }
    try {
      const store = new MemoryStore({ workspaceRoot });
      await store.load();
      const records = await store.list();
      if (records.length === 0) {
        void vscode.window.showInformationMessage('DevSeeker: 当前没有记忆条目。');
        return;
      }
      const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { record: MemoryRecord }>(
        records.map((r) => ({
          label: r.title,
          description: `${r.category}${r.scope === 'workspace' ? '' : ' · global'}`,
          detail: r.keywords.length > 0 ? r.keywords.slice(0, 6).join(', ') : undefined,
          record: r,
        })),
        {
          title: `DevSeeker 记忆（${records.length}）`,
          placeHolder: '选择查看详情',
          matchOnDescription: true,
          matchOnDetail: true,
        },
      );
      if (!picked) return;
      const r = picked.record;
      const doc = await vscode.workspace.openTextDocument({
        language: 'markdown',
        content:
          `# ${r.title}\n\n` +
          `> category: ${r.category} · scope: ${r.scope}` +
          `${r.keywords.length > 0 ? ` · keywords: ${r.keywords.join(', ')}` : ''}\n\n` +
          `${r.content}\n`,
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (e) {
      log.warn({ err: String(e) }, 'open memory browser failed');
      void vscode.window.showWarningMessage(`记忆浏览失败：${(e as Error).message}`);
    }
  }

  /** 导出当前会话 */
  private handleExportSession(): void {
    if (!this.currentSession) {
      void vscode.window.showInformationMessage('当前无活跃会话可导出。');
      return;
    }
    void vscode.commands.executeCommand('devSeeker.session.export');
  }

  /** 检查更新 */
  private handleCheckUpdates(): void {
    void vscode.commands.executeCommand('workbench.extensions.action.checkForUpdates');
  }

  /** 关于 */
  private handleAbout(): void {
    void vscode.window.showInformationMessage(
      `DevSeeker v${this.context.extension?.packageJSON?.version ?? '?'}\n` +
      '技术 leader 型 AI 编码助手 · 双模型智能路由 · 自主 Agent',
    );
  }

  // ─────────── 任务启动 ───────────

  /**
   * 把 text + images 组装为 Message['content']（W7c / B-P2-6）。
   * - 无图：返回 string（保持与历史 session 兼容）
   * - 有图：先过 `clampImages` 两阶段降维（字节判定 + 可选 sharp 降维），
   *         然后返回 ContentPart[]（text + image_url...），供 router needsVision 路由
   *
   * 大图而 sharp 未安装时抛 `ImageOversizedError`，由上层 startTask 捕获
   * 并转为 task_end 错误事件。
   */
  private async buildUserContent(
    text: string,
    images?: readonly string[],
  ): Promise<Message['content']> {
    if (!images || images.length === 0) return text;
    const { ok, failed } = await clampImages(images);
    if (failed.length > 0) {
      // 聚合多张大图的错误分别报告，避免重复验证
      const detail = failed.map((e) => e.message).join('\n');
      throw new Error(detail);
    }
    const parts: NonNullable<Message['content']> = [];
    if (text && text.length > 0) parts.push({ type: 'text', text });
    for (const url of ok) {
      parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
    }
    return parts;
  }

  private async startTask(
    userInput: string,
    images?: readonly string[],
    /** v2.6 · 写「在飞标记」时用的原始任务头（续跑时传，普通发车不传） */
    opts?: {
      readonly originHead?: string;
      /**
       * FR-10.2 R3 · 这次发车的来源。
       *
       * `user` = 用户自己在输入框说的话（暂停时入队并落库）；
       * `system` = 宿主内部 nudge / 方案派发 / 邮箱兜底（暂停时**不入队**：
       * 它们如果被当成用户消息写进历史，恢复后就会出现用户从没说过的话）。
       */
      readonly origin?: 'user' | 'system';
    },
  ): Promise<void> {
    // P0-8 · 用户发了新消息 = 明确要求执行，清除任何陈旧的 abort 预约，
    // 避免上一轮遗留的 pendingAbort 误杀本次任务。
    this.pendingAbort = false;

    // FR-10.2 R3 · 暂停中任何「发车」入口都只能入队，不能开新任务。
    // 除了用户输入，DM 窗口发言（wakeLeaderIfIdle）、方案按钮、收尾续跑都会走到这里；
    // 之前 startTask 会直接把 pausedContext 清掉，等于把积压消息与恢复入口一起丢掉。
    if (this.pausedContext) {
      if ((opts?.origin ?? 'system') === 'user') {
        this.enqueueWhilePaused(userInput, images);
      } else {
        log.info({ len: userInput.length }, 'system-initiated task suppressed while paused');
        this.post({
          type: 'team_feedback_result',
          payload: {
            teamId: '',
            action: 'hold',
            reason: '任务已暂停：系统请求已挂起，请先点「继续」或「终止」',
          },
        });
      }
      return;
    }

    const registry = getProviderRegistry();
    if (registry.list().length === 0) {
      this.post({
        type: 'task_event',
        event: {
          type: 'task_end',
          taskId: 'nil',
          reason: 'error',
          errorCode: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
          errorMessage:
            '未配置任何 Provider API Key。请在 VSCode 设置中搜索 "devSeeker" 并填入任一 Provider 的 apiKey。',
        },
      });
      return;
    }

    // M7-1 · 运行中 steering：任务仍在跑时，纯文本输入 = 追加指令，入队而非打断。
    // 已完成的检索/编辑不作废，指令在下一轮生效（UI 由 steering_queued/applied 标记）。
    // 真正想停必须点 Stop（走 'abort' 分支）。带图片的输入队列不收，退回旧的"中止 + 重开"。
    const activeLoop = this.taskLoop;
    if (
      activeLoop &&
      shouldQueueAsSteering({ running: activeLoop.isRunning(), images, text: userInput })
    ) {
      log.info({ taskId: activeLoop.taskId }, '[M7-1] user input queued as steering, not an abort');
      activeLoop.steerUser(userInput);
      return;
    }

    // 防重复触发
    if (this.taskLoop) {
      log.warn('Previous task still active, aborting first');
      this.taskLoop.abort();
    }

    // （暂停中的新输入已在函数入口被拦下并入队，这里不再需要"清除暂停上下文"）

    // W-UI2 · Bug fix：提前 ensure session，确保 tool_exec_start 时 currentSession 已存在
    // 以前 currentSession 在 persistCurrentSession（turn 结束后）才赋值，
    // 导致第一轮 tool_exec_start 时 hasSession=false，checkpoint 不创建，
    // checkpointId 拿不到，行内 ↶ revert 按钮无法显示。
    if (!this.currentSession) {
      const now = Date.now();
      this.currentSession = {
        id: newSessionId(),
        createdAt: now,
        updatedAt: now,
        title: userInput.slice(0, 40) || '新会话',
        messages: [],
        sessionCost: [],
      };
      log.info({ sessionId: this.currentSession.id }, '[W-UI2] pre-create session for checkpoint');
      // v2.3.1 · 先落库再认领：会话只存内存时一旦本轮前置阶段早退（附件过大、
      // 无可用 Provider），认领会把数据挂到一个从未落库的 id 上，之后再救不回。
      try {
        await this.sessionStore.saveSession(this.currentSession);
        this.pushSessionList();
      } catch (e) {
        log.warn({ err: String(e) }, 'pre-create session save failed');
      }
      this.adoptOrphanCollabData(this.currentSession.id, this.currentSession.createdAt);
    }

    // Router 选 Provider —— 基于历史 + 本轮输入做决策
    // W7c · 有图时 content 为 ContentPart[]，router.needsVision 会据此路由到 vision 模型
    // B-P2-6 · buildUserContent 现为 async（内部 clampImages 降维），本轮只跳一次
    const priorMessages: Message[] = this.currentSession?.messages ?? [];
    let draftUserContent: Message['content'];
    try {
      draftUserContent = await this.buildUserContent(userInput, images);
    } catch (e) {
      this.post({
        type: 'task_event',
        event: {
          type: 'task_end',
          taskId: 'nil',
          reason: 'error',
          errorCode: ErrorCodes.CONTEXT_ATTACHMENT_INVALID_TYPE,
          errorMessage: e instanceof Error ? e.message : String(e),
        },
      });
      return;
    }
    const draftMessages: Message[] = [...priorMessages, { role: 'user', content: draftUserContent }];
    const hasImages = hasVisionContent(draftMessages);
    const preferred = this.getPreferredProviderId() ?? undefined;
    // 始终走 llm track，图片由 Vision SubAgent 处理
    const track = 'llm';
    
    // 获取默认 provider
    // preferred 指向的实例可能是无 Key 的占位注册（如残留的旧选择），此时回退默认 Provider
    let defaultProvider: IProvider | undefined;
    if (preferred && registry.hasUsableCredentials(preferred)) {
      defaultProvider = registry.get(preferred);
    }
    if (!defaultProvider) {
      defaultProvider = registry.getDefaultProvider(track);
    }

    // ── T6 · Debug 模式自动决策（必须在 reasoning probe 之前执行！）──
    // 仅在 agent 模式下触发（debug 模式已激活则不重复判断）
    if (this.modeManager.getCurrent() === 'agent') {
      // P1-4 · 每轮探测开始先使旧档位失效：未命中则上一轮的 tier 不得再注入
      this.debugTierFresh = false;
      let debugProbe = detectDebugNeed(userInput);

      // T10 · 关键词未命中时，用 LLM 语义判定兜底
      // P2-7 · 会话级节流：普通会话每轮命中关键词未命中都白付一次 LLM 往返（1-3s），
      // 同一会话最多做一次语义探测（命中与否均不再重复），关键词判定继续每轮零成本生效。
      if (!this.semanticDebugProbeDone && !debugProbe.needed && defaultProvider) {
        this.semanticDebugProbeDone = true;
        try {
          const semanticProbe = await detectDebugNeedSemantic(userInput, defaultProvider);
          if (semanticProbe.needed) {
            debugProbe = semanticProbe;
            log.info(
              { signals: semanticProbe.signals, confidence: semanticProbe.confidence },
              '[debug-probe] semantic LLM detection triggered',
            );
          }
        } catch (e) {
          // 语义判定失败 → 静默忽略，走原流程
          log.debug({ err: String(e) }, '[debug-probe] semantic detection failed, ignoring');
        }
      }

      if (debugProbe.needed) {
        // P0-3 · debug 信号命中 → 置位预注入标记（本轮 buildSystemPrompt 采集扩展上下文一次）
        this.debugCollectPending = true;
        // P1-4 · Debug 分档：L2（有堆栈）直接判定；L3 尝试用 IDE 诊断升级为 L1（编译/类型错误），否则保持 L3
        let debugTier: DebugTier = debugProbe.tier ?? 'L3';
        if (debugTier !== 'L2') {
          try {
            const problemsBridge = this.getProblemsBridge();
            const files = extractFilePathCandidates(userInput);
            if (problemsBridge && files.length > 0) {
              const diags = await problemsBridge.getDiagnostics({
                filePaths: files,
                minSeverity: 'error',
              });
              if (diags.length > 0) debugTier = 'L1';
            }
          } catch {
            // 诊断确认失败 → 保持原档位
          }
        }
        this.debugTier = debugTier;
        this.debugTierFresh = true;
        log.info(
          { tier: debugTier, signals: debugProbe.signals },
          '[debug-probe] tier assigned',
        );
        if (debugProbe.confidence >= 0.8) {
          // 高置信度 → 自动切换 debug 模式（在 reasoning probe 之前，确保 T2 强制 reasoning 生效）
          this.modeManager.setMode('debug', `auto-debug: ${debugProbe.signals.join(',')}`);
          this.post({
            type: 'task_event',
            event: { type: 'text_delta', taskId: 'debug-auto-switch', text: '🔍 检测到 BUG 描述，已自动切换到调试模式。\n\n' },
          });
          log.info(
            { signals: debugProbe.signals, confidence: debugProbe.confidence },
            '[debug-probe] auto-switching to debug mode',
          );
        } else {
          // 低置信度 → 在 userInput 前注入提示（在 effectiveUserInput 计算之前修改）
          userInput = `\n<system_hint>The user's message appears to describe a bug. Consider calling switch_mode(target_mode_id="debug") for structured troubleshooting.</system_hint>\n` + userInput;
          log.info(
            { signals: debugProbe.signals, confidence: debugProbe.confidence },
            '[debug-probe] injected debug hint (low confidence)',
          );
        }
      }
    }

    // W15.5 · Auto-Thinking-Router：探测 userInput 复杂度，决定是否需 reasoning 模型。
    const probe = detectReasoningNeed(userInput);
    // T2 · Debug 模式强制使用 reasoning 模型（BUG 分析场景推理需求高）
    const isDebugMode = this.modeManager.getCurrent() === 'debug';
    if (isDebugMode && !probe.needed) {
      probe.needed = true;
      probe.signals.push('debug-mode');
      log.info('[W15.5] debug mode: forcing needsReasoning=true');
    } else if (probe.needed) {
      log.info(
        { score: probe.score, signals: probe.signals },
        '[W15.5] reasoning probe: needsReasoning=true',
      );
    }

    let provider: IProvider;
    if (defaultProvider) {
      provider = defaultProvider;
    } else {
      // fallback 到 router 旧逻辑（兼容）
      const decision = this.router.pick({
        messages: draftMessages,
        hint: {
          ...(probe.needed ? { needsReasoning: true } : {}),
        },
      });
      if (!decision) {
        this.post({
          type: 'task_event',
          event: {
            type: 'task_end',
            taskId: 'nil',
            reason: 'error',
            errorCode: ErrorCodes.PROVIDER_MODEL_NOT_FOUND,
            errorMessage: '没有满足本次任务能力要求的 Provider（如需视觉能力请配置 VLLM）。',
          },
        });
        return;
      }
      provider = decision.provider;
    }

    // 凭证守卫：占位注册的 Provider 持有 placeholder key，发请求必然 401。
    // 在这里拦截并给出配置引导，避免用户只看到无回复/鉴权失败。
    if (!registry.hasUsableCredentials(provider.id)) {
      this.post({
        type: 'task_event',
        event: {
          type: 'task_end',
          taskId: 'nil',
          reason: 'error',
          errorCode: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
          errorMessage: `Provider ${provider.id} 未配置 API Key。请打开模型配置面板，在对应 Level 的 "API Key" 输入框填入有效的 Key（注意不要只填在备注/其他 Level）。`,
        },
      });
      return;
    }

    // API Key 非 ASCII 字符检查：HTTP 头部仅允许 ByteString，含中文等字符会导致请求崩溃
    const nonAscii = registry.findNonAsciiInApiKey(provider.id);
    if (nonAscii) {
      this.post({
        type: 'task_event',
        event: {
          type: 'task_end',
          taskId: 'nil',
          reason: 'error',
          errorCode: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
          errorMessage: `API Key 包含非法字符「${nonAscii.char}」（位置 ${nonAscii.index + 1}）。HTTP 请求头仅支持 ASCII 字符，请检查 API Key 是否误粘贴了中文或其他非英文字符。`,
        },
      });
      return;
    }

    this.activeProviderId = provider.id;
    const routeReason = hasImages ? 'llm-track-vision-subagent' : 'llm-track';
    log.info({ providerId: provider.id, reason: routeReason, hasImages }, 'provider selected');

    // W15.5 · Auto-Thinking-Router
    const modelOverride =
      probe.needed && provider.reasoningModel ? provider.reasoningModel : undefined;
    if (modelOverride) {
      log.info(
        { providerId: provider.id, modelOverride, signals: probe.signals },
        '[W15.5] switching to reasoning model',
      );
    }

    // W6b2：上一轮 create_plan 写的 plan 文档路径 → 本轮注入到 userInput 前
    const planPrefix = this.consumePlanDocPrefix();
    const effectiveUserInput = planPrefix ? planPrefix + userInput : userInput;

    // Vision 图片处理（按优先级三分支）：
    //   1) 配置了具备 vision 能力的 VLLM → 自动派发 Vision SubAgent 把图转文本，
    //      将描述注入 user message 后只传纯文本给主模型（方案 A，主模型可是不支持图像的 deepseek）。
    //   2) 无 VLLM，但主模型自身具备 vision 能力 → 图片直接交给主模型（兑现设置页承诺）。
    //   3) 两者都不支持 → 如实告知识别失败，绝不静默丢图后假装成功。
    // 不再依赖 LLM 主动调 Agent 工具传图——LLM 主线程只处理文本（分支 1）。
    let finalUserContent: Message['content'] | undefined;
    let effectiveImages: readonly string[] | undefined;

    if (hasImages && images && images.length > 0) {
      // clampImages 已在 buildUserContent 阶段两阶段降维，复用其结果（draftUserContent 里的
      // image_url），避免把未降维的原始大图直接发给模型。
      const clampedImageUrls: readonly string[] = Array.isArray(draftUserContent)
        ? draftUserContent.flatMap((p) => (p.type === 'image_url' ? [p.image_url.url] : []))
        : [];

      const visionDeps = this.buildSubagentRunnerDeps();
      const mainModelHasVision = provider.capabilities.includes('vision');

      if (!visionDeps.visionProvider && mainModelHasVision) {
        // 无独立 VLLM，但主模型本身具备 vision → 图片直接交给主模型处理，
        // 兑现视觉模型设置页"若未配置则使用 LLM 主模型处理图像"的承诺。
        log.info(
          { providerId: provider.id },
          '[vision] no VLLM provider; sending image directly to vision-capable main model',
        );
        finalUserContent = undefined; // 交由 loop.send(effectiveUserInput, images) 组装 ContentPart
        effectiveImages = clampedImageUrls;
      } else if (!visionDeps.visionProvider) {
        // 既无 VLLM、主模型也不支持图像 → 无法识别，如实告知（不静默丢图后假装成功）。
        log.warn({ providerId: provider.id }, 'Vision: neither VLLM nor main model supports image input');
        const note =
          '[图片无法识别：未配置视觉模型（VLLM），且当前主模型不支持图像输入。请在设置 > 视觉模型中配置 VLLM，或改用支持视觉的主模型后重试。]';
        const textParts: string[] = [];
        if (userInput && userInput.length > 0) textParts.push(userInput);
        textParts.push(`\n<vision_result>\n${note}\n</vision_result>`);
        finalUserContent = textParts.join('\n\n');
        effectiveImages = undefined;
      } else {
        // 方案 A：自动派发 Vision SubAgent 用视觉模型把图转文本，主模型只收纯文本。
        const visionInvocation: SubagentInvocation = {
          subagent_type: 'Vision',
          description: '图片分析',
          prompt: `分析用户上传的图片。${userInput ? `用户提问：${userInput}` : '请详细描述图片内容。'}`,
          images: clampedImageUrls,
          timeout: 60_000,
        };
        let visionSummary: string | undefined;
        try {
          this.post({
            type: 'task_event',
            event: { type: 'text_delta', taskId: 'vision-preprocess', text: '🧠 正在分析图片...\n\n' },
          });
          const visionResult: SubagentResult = await runSubagent(visionDeps, {
            invocation: visionInvocation,
          });
          visionSummary = visionResult.summary.trim();
          log.info({ summaryLen: visionSummary?.length }, 'Vision SubAgent completed');
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          log.warn({ err: msg }, 'Vision SubAgent failed, using fallback text');
          visionSummary = `[图片分析失败：${msg}]`;
        }
        // 拼接最终 user content：用户文本 + VLM 描述
        const textParts: string[] = [];
        if (userInput && userInput.length > 0) textParts.push(userInput);
        textParts.push(`\n<vision_result>\n${visionSummary ?? '[图片分析未返回结果]'}\n</vision_result>`);
        finalUserContent = textParts.join('\n\n');
        effectiveImages = undefined;
      }
    } else {
      finalUserContent = stripImagesFromContent(draftUserContent);
      effectiveImages = images;
    }

    // ── Phase 5 Phase D C3 + P1 补齐 · 自动 Plan/Spec 决策树 ──
    // 只在非 Plan 模式下触发，避免递归
    if (this.modeManager.getCurrent() !== 'plan') {
      const planDecision = doesTaskNeedPlanning(userInput);
      await this.handlePlanDecision(planDecision, userInput);
    }

    // v2.6 · 本次逻辑任务的身份（会话 + 任务 id）：运行中切会话、降级重建 loop 都不变
    this.pendingIdentity = this.currentSession
      ? { sessionId: this.currentSession.id, taskId: newSessionId() }
      : undefined;
    // 传给 runWithProvider 的是剥离了 image_url 的 priorMessages 和纯文本 content
    const cleanPriorMessages: Message[] = hasImages ? stripImagesFromMessages(priorMessages) : priorMessages;
    // v2.1 · 下一次真正跑起来的任务需要写「在飞标记 + 早期落库」（只写一次）
    this.inflightPending = true;
    this.pendingInflight = opts?.originHead ? { originHead: opts.originHead } : {};
    // v2.1.7 · 新任务重新计「本轮 Leader 是否上报过进度」
    this.progressReportedForTask = false;
    await this.runWithProvider(provider, effectiveUserInput, cleanPriorMessages, routeReason, effectiveImages, finalUserContent, modelOverride);
  }

  private async runWithProvider(
    provider: IProvider,
    userInput: string,
    priorMessages: Message[],
    routeReason: string,
    images?: readonly string[],
    /** B-P2-6 · 预构造好的 user content（含 clampImages 降维后的 DataURL），避免重复跳维 */
    preBuiltContent?: Message['content'],
    /** W15.5 · 若非 undefined，TaskLoop 生命周期内所有轮次强制走该模型 id （reasoner） */
    modelOverride?: string,
    /** v2.6 · 任务身份（会话 + 任务 id）：fallback 递归时必须透传已解析的那份 */
    identity?: { readonly sessionId: string; readonly taskId: string },
    /** context_overflow 同级压缩重试深度（防止无限递归） */
    overflowDepth = 0,
  ): Promise<void> {
    // 本层 loop 的任务身份：后续所有落库 / 收尾 / 标记都以它为准
    const taskIdentity =
      identity ??
      this.pendingIdentity ?? {
        sessionId: this.currentSession?.id ?? '',
        taskId: newSessionId(),
      };
    this.pendingIdentity = undefined;
    const workspaceRoot = getPrimaryRootPath();
    // W13.3-C · 历史图持续注入：
    // 轮证据标记
    this.debugModeEvidence = false;
    //   本 turn 含图 或 priorMessages 含图 → 注入 vlm_policy
    //   一旦会话进入"含图轨道"，整个会话后续所有轮都保留 VLM OCR 规约，避免：
    //     1) 用户先贴图再追问文本时模型失去识图规约导致前后策略不一致
    //     2) system prompt 结构频繁变化击穿 prompt-cache
    const hasVision = shouldKeepVisionPolicy(images, priorMessages);
    // W15.4c · 消费 inline edit 标记（一次性）
    const isInlineEdit = this.consumePendingInlineEdit();
    // V2 M3.14.6 + WP-05 · variant 选择：优先真实模型 id，回退 provider.id；并携带 providerType
    // 以覆盖 anthropic/openai/第三方托管模型（不再仅依赖 provider.id 前缀）。
    const providerType = provider.id.split(':')[0];
    const modelId = modelOverride || provider.modelId || provider.id;
    // M4-A1 · 检索查询改写：把近轮 user 意图并入检索查询，避免跟进轮提示退化为噪声（D4 修复）
    const retrievalQuery = buildRetrievalQuery(priorMessages, userInput);
    const systemPrompt = await this.buildSystemPrompt({
      hasVision,
      // v1.8.0: 传入当前轮 user 文本用于记忆语义匹配
      userQuery: userInput,
      retrievalQuery,
      modelId,
      providerType,
    });
    // B-P1-10/B-P1-11 · pending 片段属于"寄出一次后清空"语义：
    // 已注入 System Prompt，立即释放避免次轮縮放。
    this.pendingSelectedCodes = [];
    this.pendingGitContext = undefined;
    
    // W15.4c · Inline Edit 约束：限制工具 + 追加 system constraint
    const INLINE_EDIT_ALLOWED_TOOLS = new Set(['search_replace', 'create_file', 'read_file']);
    const INLINE_EDIT_CONSTRAINT = [
      '[Inline Edit Mode]',
      'This is an inline edit request. You MUST follow these rules:',
      '1. Only use search_replace or create_file tools to apply the edit.',
      '2. Do NOT use bash, search_codebase, or any other tools — edit the code directly.',
      '3. Apply the smallest possible change that satisfies the user request.',
      '4. Do NOT add comments explaining your change unless explicitly asked.',
      '5. After applying the edit, briefly describe what you changed (1-2 sentences).',
    ].join('\n');
    
    const effectiveSystemPrompt = isInlineEdit
      ? systemPrompt + '\n\n' + INLINE_EDIT_CONSTRAINT
      : systemPrompt;
    // 记下构造参数：运行期切模式时需要用同样的参数重建 system prompt
    this.lastPromptContext = {
      hasVision,
      userQuery: userInput,
      retrievalQuery,
      modelId,
      providerType,
      ...(isInlineEdit ? { extraConstraint: INLINE_EDIT_CONSTRAINT } : {}),
    };
    const hookManager = await this.getHookManager();
    const coordinator = this.getCheckpointCoordinator();
    coordinator?.beginTurn();

    // rc.4 · Bug-C：从 VS Code Settings 读取最大轮次（默认 150）
    // 用户可在 File → Preferences → Settings → DevSeeker → Max Turns 覆盖。
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const maxTurns = readMaxTurns(cfg);
    const taskBudget = {
      maxTokens: cfg.get<number>('agent.taskMaxTokens', 0),
      maxDurationMs: Math.max(0, cfg.get<number>('agent.taskMaxDurationMinutes', 0)) * 60_000,
      noProgressTurns: cfg.get<number>('agent.taskNoProgressTurns', 25),
    };

    // M1-A · 采样参数：不配置也默认生效（默认即编码代理推荐值 0.2 / 0.95 / 16384）。
    // 此前不传 → 全部走服务端默认（DeepSeek 系 temperature=1.0），同一需求重跑结果漂移。
    const agentSampling = resolveAgentSampling({
      temperature: cfg.get<number>('agent.temperature'),
      topP: cfg.get<number>('agent.topP'),
      maxTokens: cfg.get<number>('agent.maxTokens'),
    });
    // v3.6.0 · 请求体字节预算：主 agent 设置，子 agent/成员共用；支持 L1/L2/L3 覆盖
    const requestLimits = this.readRequestLimits(provider.id, provider.contextWindow);
    // 压缩检查点归属在 loop 创建时固定，避免任务运行中切会话后写错 session_id。
    const checkpointSessionId = this.currentSession?.id;
    // M1-B · 推理强度：auto = 按任务复杂度（spec→high / plan→medium / vibe→low）
    const agentReasoningEffort = cfg.get<'low' | 'medium' | 'high' | 'auto'>(
      'agent.reasoningEffort',
      'auto',
    );
    // M2 · 工具档位：core（默认，≈17 个）或 full（历史全量），便于 A/B 与一键回滚。
    const toolsProfile = cfg.get<ToolsetProfile>('tools.profile', 'core');

    // 审计日志 sink（v1.8.0）
    const auditSink: import('../core/tools/approval-audit.js').ApprovalAuditSink | undefined =
      workspaceRoot ? new FileApprovalAuditSink(workspaceRoot) : undefined;

    // 加载 approval-policy.yaml（v1.8.0）
    const loadPolicy = async (): Promise<{
      overrides: import('../core/tools/approval-policy-loader.js').ToolOverride[];
      policyTable?: Partial<import('../core/tools/approval-policy.js').ApprovalPolicyTable>;
    }> => {
      // 未信任工作区中的 .devseeker/approval-policy.yaml 不得放宽审批策略
      if ((vscode.workspace as unknown as { isTrusted?: boolean }).isTrusted === false) {
        log.warn('workspace is untrusted; skip workspace approval-policy.yaml');
        return { overrides: [], policyTable: {} };
      }
      try {
        return await loadApprovalPolicy(workspaceRoot);
      } catch {
        return { overrides: [], policyTable: {} };
      }
    };
    // 同步加载策略（异步不阻塞 ToolRunner 构造，decideApproval 在 run 时才执行）
    const { overrides, policyTable } = await loadPolicy();
    // v2.7.2 · 缓存给子代理 loop（成员终端与主 loop 同策略）
    this.approvalOverridesCache = overrides;
    this.approvalPolicyTableCache = policyTable;

    // CVW · 变更验证门配置（docs/verification-workflow-optimization-plan.md §4.7）
    const verificationConfig = normalizeVerificationConfig({
      gate: cfg.get<string>('verification.gate'),
      maxFixRounds: cfg.get<number>('verification.maxFixRounds'),
      fullSuite: cfg.get<boolean>('verification.fullSuite'),
      allowNewTests: cfg.get<boolean>('verification.allowNewTests'),
    });
    // 图索引仅在已常驻时供验证门反查测试；此处只触发后台加载，不 await
    // （建图可达数十秒，绝不能阻塞用户消息发送；本轮未就绪就走约定映射）
    if (verificationConfig.gate !== 'off') {
      void this.getGraphIndex().catch(() => {});
    }

    // 压缩用的有效窗口：min(模型窗口, 请求体预算/4)。
    // outputReserve 也必须按有效窗口夹取，否则 32K 模型 + 64KB 预算时
    // 窗口 16K、输出预留 16K，输入预算只剩 1 token，压缩会每轮误触发。
    const effectiveWindow = effectiveContextWindow(provider.contextWindow, requestLimits?.maxRequestBytes);
    const loop = new TaskLoop({
      provider,
      toolRegistry: this.toolRegistry,
      systemPrompt: effectiveSystemPrompt,
      workspaceRoot,
      // §8.15.1 · 编辑上下文：懒加载 codebase 索引 + 惰求值图索引（生产接线）
      // 方法存在性判断用于兼容单测里的 fake panel 桩对象（未继承完整原型）。
      ...(this.editContextCodebaseIndex ? { codebaseIndex: this.editContextCodebaseIndex() } : {}),
      ...(this.editContextGraph ? { editContext: {
        graph: this.editContextGraph(),
        ...(this.editContextLsp ? { getDocumentSymbols: this.editContextLsp().getDocumentSymbols } : {}),
      } } : {}),
      // v2.1.3 · 主 loop 身份（send_message / @ 义务 / 发送守卫都用它）
      agentId: 'leader',
      // v2.1.3 · SP-1：轮边界消费协作邮箱（关闭态不提供回调，零开销）
      ...(readCollabConfig().enabled
        ? { onSafePoint: (turn: number) => this.drainAgentMailbox('leader', turn) }
        : {}),
      // v3.4.0 · 团队测试互斥也覆盖 Leader：成员在跑 vitest 时 Leader 不应并发起全量测试
      toolGuard: ({ name, args }) => this.guardTeamTestCommand(name, args, 'leader', 'Leader'),
      onToolSettled: ({ name, args, ok }) => {
        this.releaseTeamTestCommand(name, args, 'leader');
        if (ok && (name === 'update_memory' || name === 'search_memory')) {
          // 记忆写入/命中会影响 L0 快照与 decay 排序 → 下一轮构建前重建快照
          this.memoriesDirtyAfterSync = true;
        }
        if (ok && isWriteTool(name)) {
          const sid = this.currentSession?.id ?? 'default';
          let edited = this.leaderEditedPathsBySession.get(sid);
          if (!edited) {
            edited = new Map<string, number>();
            this.leaderEditedPathsBySession.set(sid, edited);
          }
          const now = Date.now();
          for (const target of extractWriteTargets(name, args)) {
            const rel = toWorkspaceRelPath(target, workspaceRoot);
            if (rel && !rel.startsWith('..')) edited.set(normalizeRelPath(rel), now);
          }
        }
      },
      // v2.6 · 轮结束落库：崩溃/断电时最多只丢当前这一轮（否则整轮丢光）
      onTurnEnd: (turn: number) => this.onLoopTurnEnd(loop, turn),
      maxTurns,
      taskBudget,
      initialMessages: priorMessages.length > 0 ? priorMessages : undefined,
      // M3.8 · stale_todo 运行时提醒的数据源基线（session 已有待办）
      initialTodos: this.getTodos(),
      ...(hookManager ? { hookManager } : {}),
      approvalGate: this.approvalGate,
      auditSink,
      approvalOverrides: overrides.length > 0 ? overrides : undefined,
      approvalPolicyTable:
        policyTable && Object.keys(policyTable).length > 0 ? policyTable : undefined,
      // W15.4c · Inline Edit 时限制可用工具；否则走 mode + 档位过滤
      toolFilter: isInlineEdit
        ? (tool) => INLINE_EDIT_ALLOWED_TOOLS.has(tool.name)
        : (tool) => {
          // 每次求值时读取当前协作/档位配置：任务运行中切换 mode/collab/档位后，
          // 不能继续使用 loop 创建时捕获的旧闭包（团队工具泄漏或工具面缺失）。
          const liveCollabEnabled = readCollabConfig().enabled;
          const liveCollabMode = liveCollabEnabled ? this.effectiveCollabMode() : undefined;
          const liveTeamLeaderNoEdit = liveCollabEnabled && liveCollabMode === 'team';
          const liveCollabPlanReturn = liveCollabEnabled && liveCollabMode !== 'qa';
          const liveProfile = vscode.workspace
            .getConfiguration('devSeeker')
            .get<ToolsetProfile>('tools.profile', toolsProfile);
          if (
            liveTeamLeaderNoEdit &&
            (EDIT_TOOL_NAMES.has(tool.name.toLowerCase()) ||
              tool.name.toLowerCase() === 'group_create')
          ) {
            return false;
          }
          return (
            isToolAllowedInMode(tool, this.modeManager.getCurrent(), liveProfile, {
              collabPlanReturn: liveCollabPlanReturn,
              collabEnabled: liveCollabEnabled,
              collabMode: liveCollabMode,
            }) || (liveCollabEnabled && isCommTool(tool.name))
          ) && this.isCommToolAllowed(tool.name);
        },
      // W8 · Context Management：根据当前 provider 的 contextWindow 动态压缩
      // M1-C · outputReserve 从 agent.maxTokens 推导；M5-A2 · 再按窗口夹取
      // （否则 8K 窗口 + 16K maxTokens 会算出负预算，让压缩永不触发）
      contextManager: new ContextManager({
        // 有效窗口取 min(模型窗口, 请求体预算/4)：让 35%/55% 压缩阈值在字节折叠前触发。
        contextWindow: effectiveWindow,
        // M1-C · outputReserve 从 agent.maxTokens 推导；M5-A2 · 再按**有效窗口**夹取
        // （否则 8K 窗口 + 16K maxTokens 会算出负预算，让压缩永不触发）
        outputReserve: resolveOutputReserve(agentSampling.maxTokens, effectiveWindow),
        ...this.readCompactionPolicy(provider.id),
        tokenScale: () => this.getTokenCalibrator(provider.id, provider.modelId).ratio(),
      }),
      // v3.6.0 · 请求体字节预算（主 agent 设置；子 agent 继承）
      ...(requestLimits ? { requestLimits } : {}),
      tokenCalibrator: this.getTokenCalibrator(provider.id, provider.modelId),
      // v3.6.1 · 压缩检查点：写回 history 的摘要 + 原始被替换消息
      onCompactionCheckpoint: (draft) => this.saveCompactionCheckpoint(
        'main',
        checkpointSessionId ?? 'default',
        draft,
        checkpointSessionId,
      ),
      // M1-A · 采样参数（默认生效，不再是服务端默认 temperature=1.0）
      sampling: agentSampling,
      // M1-B · 推理强度（auto → 按任务复杂度解析）
      reasoningEffort: agentReasoningEffort,
      // M3-H · 同轮 Agent 并行上限（子代理可平行派发）
      agentParallelLimit: cfg.get<number>('subagent.parallelLimit', 3),
      // CVW · 变更验证门：编辑后未验证不得收尾
      verification: {
        config: verificationConfig,
        graphIndex: this.verificationGraphIndex(),
      },
      // WP-08 · 自动只读 Review：多文件变更收尾前审查一次
      review: {
        enabled: cfg.get<boolean>('agent.autoReview', true),
        minEditedFiles: cfg.get<number>('agent.autoReviewMinFiles', 2),
        timeoutMs: 150_000,
      },
      // MM-2 · 视觉回路：browser 工具截图随下一轮回灌模型（0 = 关闭）
      vision: {
        maxImagesPerTask: cfg.get<number>('vision.maxImagesPerTask', 8),
      },
      // S2 · DebugModeGate
      debugModeGate: (toolName: string) => {
        const mode = this.modeManager.getCurrent();
        if (mode !== 'debug') return { verdict: 'allow' };
        if (isEditTool(toolName) && !this.debugModeEvidence) {
          return { verdict: 'block', message: getBlockedMessage(toolName) };
        }
        return { verdict: 'allow' };
      },
      // W15.5 · Auto-Thinking-Router：reasoning 模式下透传 deepseek-v4-pro 等 reasoningModel id
      ...(modelOverride ? { modelOverride } : {}),
      onEvent: this.installEventCoalescer((event) => {
        const t0 = performance.now();
        try {
          // L1/L2/L3 三级兜底：只有当所有级别都失败后才向 Webview 报错
          // 拦截 task_end 事件（reason: 'error'），检查是否还有 fallback 级别可用
          if (event.type === 'task_end' && event.reason === 'error') {
            const reason = classifyErrorCode(event.errorCode ?? '');
            const strategy = FAILOVER_STRATEGY[reason];
            // 如果策略是降级到下一级，检查是否还有下一级 Provider 可用
            if (strategy === 'next_level') {
              const registry = getProviderRegistry();
              const nextProvider = registry.getNextLevel(provider.id, ['tool-use']);
              if (nextProvider) {
                // 还有下一级 Provider，不转发错误事件，让 fallback 逻辑继续
                log.info(
                  { providerId: provider.id, errorCode: event.errorCode, nextProvider: nextProvider.id },
                  'Suppressing task_end error event; fallback to next level is possible',
                );
                return; // 不转发事件，直接返回
              }
            }
            // 策略是 same_level_retry 时：只有确实存在可执行的恢复路径才抑制错误事件；
            // 否则必须把 task_end 转发给 webview，避免 UI 永远停在 running。
            if (strategy === 'same_level_retry') {
              const registry = getProviderRegistry();
              let recoverable = false;
              try {
                recoverable = reason === 'context_overflow'
                  ? ((overflowDepth < MAX_CONTEXT_OVERFLOW_RETRIES
                      && this.buildOverflowRetryMessages(priorMessages, provider) !== null)
                    || registry.getNextLevelWithLargerContext(provider.id, ['tool-use']) !== undefined)
                  : reason === 'stream_broken'
                    ? registry.getNextLevel(provider.id, ['tool-use']) !== undefined
                    : false;
              } catch (err) {
                // 恢复判定失败时保守转发错误，绝不因判定异常把 task_end 吞掉
                log.warn({ err: String(err), reason }, 'same_level_retry recovery check failed; forwarding task_end');
                recoverable = false;
              }
              if (recoverable) {
                log.info(
                  { providerId: provider.id, errorCode: event.errorCode, reason },
                  'Suppressing task_end error event; same_level_retry recovery available',
                );
                return; // 不转发事件，交由下方 same_level_retry 分支恢复
              }
              log.info(
                { providerId: provider.id, errorCode: event.errorCode, reason },
                'Forwarding task_end error event; no same_level_retry recovery available',
              );
            }
            // 策略是 no_fallback 或没有下一级 Provider，转发错误事件
          }
          // M3-J · 分段耗时：postMessage（webview 序列化 + 队列）历来是 hot spot，
          // 单独计时才能区分“序列化慢”与“事件处理逻辑慢”。
          const tPost = performance.now();
          this.post({ type: 'task_event', event });
          const postMs = performance.now() - tPost;
          if (postMs > 20) {
            log.warn({ postMs, eventType: event.type }, 'Panel onEvent: postMessage slow');
          }
          // W12.3 · PerfProbe 接入（测量首 token / 总时长 / cache 命中率）
          if (event.type === 'task_start') {
            perfProbe.markTaskSend(event.taskId);
          } else if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
            perfProbe.markFirstDelta(event.taskId);
          } else if (event.type === 'usage') {
            perfProbe.recordUsage(event.taskId, {
              promptTokens: event.promptTokens,
              ...(event.cachedTokens !== undefined ? { cachedTokens: event.cachedTokens } : {}),
            });
          } else if (event.type === 'task_end') {
            perfProbe.markTaskEnd(event.taskId);
          }
          // S2 · DebugModeGate：记录取证工具调用
          if (event.type === 'tool_exec_start') {
            const EVIDENCE_TOOLS = new Set(['read_file', 'trace_error', 'goto_definition', 'find_references', 'call_hierarchy', 'lsp', 'bash', 'get_terminal_output', 'get_problems']);
            if (EVIDENCE_TOOLS.has(event.name)) {
              this.debugModeEvidence = true;
            }
          }
          // Checkpoint：写前快照
          if (coordinator && event.type === 'tool_exec_start' && TRACKED_WRITE_TOOLS.has(event.name)) {
            // turn 级聚合（保留 W5b2b 原有逻辑，用于任务结束时兜底快照）
            coordinator.onToolExec(event.name, event.args);
            // W7b2 · step 粒度：每个写类工具独立 checkpoint，便于 per-step revert
            // 注：checkpoint 需要 session，但 diff 快照只需要 workspaceRoot，两者解耦
            let cpPromise: Promise<string | undefined> = Promise.resolve(undefined);
            if (this.currentSession) {
              cpPromise = coordinator
                .createStepCheckpoint({
                  sessionId: this.currentSession.id,
                  messages: [],
                  messageCount: loop.getHistoryMessageCount(),
                  toolName: event.name,
                  toolArgs: event.args,
                })
                .then((cp) => {
                  if (cp) void vscode.commands.executeCommand('devSeeker.checkpoints.refresh');
                  return cp?.id;
                });
            }
            // W7b4b · 同步捕获 before 快照，用于 tool_exec_end 时生成 diff
            // Bug-fix：pendingDiffs 不依赖 currentSession，只要 workspaceRoot 存在就记录
            if (workspaceRoot) {
              const targets = resolveWriteTargets(event.name, event.args, workspaceRoot);
              if (targets.length > 0) {
                this.pendingDiffs.set(
                  event.toolCallId,
                  targets.map((target) => ({
                    relPath: target.relPath,
                    absPath: target.absPath,
                    before: readBeforeSync(target.absPath),
                    checkpointPromise: cpPromise,
                  })),
                );
              }
            }
          }
          // W7b4b · 工具执行完成 → 生成 diff 推送给 UI（apply_patch 可展开为多文件）
          if (event.type === 'tool_exec_end' && this.pendingDiffs.has(event.toolCallId)) {
            const pendingList = this.pendingDiffs.get(event.toolCallId)!;
            this.pendingDiffs.delete(event.toolCallId);
            if (event.ok) {
              for (const pending of pendingList) {
                void this.emitToolDiff(event.toolCallId, event.name, pending);
              }
            }
          } else if (event.type === 'tool_exec_end' && TRACKED_WRITE_TOOLS.has(event.name)) {
            // 写类工具结束但没找到 pendingDiff —— 说明 start 阶段没 set（异常路径，保留告警）
            log.warn(
              { toolCallId: event.toolCallId, name: event.name, ok: event.ok },
              'write tool exec_end without pendingDiff',
            );
          }
          // 成本累计（主会话 usage + 子代理 subagent_usage）
          const usagePayload = event.type === 'usage'
            ? event
            : event.type === 'subagent_event' && event.progress.type === 'subagent_usage'
              ? event.progress
              : undefined;
          if (usagePayload && this.activeProviderId) {
            const tracked = this.costTracker.record(
              this.activeProviderId,
              {
                promptTokens: usagePayload.promptTokens,
                completionTokens: usagePayload.completionTokens,
                cachedTokens: usagePayload.cachedTokens,
              },
              provider.pricing,
              {
                ...(this.currentSession?.id ? { sessionId: this.currentSession.id } : {}),
                operation: 'chat',
              },
            );
            void tracked; // noop; summary 通过节流器合并推送
            this.scheduleCostSummaryPush();
          }
        } catch (e) {
          log.warn({ err: String(e) }, 'post task_event failed');
        } finally {
          const dt = performance.now() - t0;
          if (dt > 50) {
            log.warn({ dt, eventType: event.type }, 'Panel onEvent slow');
          }
        }
      }),
    });
    this.taskLoop = loop;
    // v2.6 · 任务身份跟 loop 走（`taskIdentity` 在本层入口已解析）
    this.loopIdentities.set(loop, taskIdentity);
    // 主 loop 起点：后续 turn 只记录增量，压缩事件再保存 after 基线。
    this.sessionEventCursors.set(
      this.sessionEventCursorKey(taskIdentity.sessionId, 'main', taskIdentity.sessionId),
      loop.getHistorySnapshot().length,
    );
    // v2.1 · 先写「在飞标记」+ 把本轮用户输入先落库：
    // 收尾落库（persistCurrentSession）只在 finally 执行，宿主被 kill 时本轮全部丢 失。
    this.beginInflightTask(loop, preBuiltContent ?? userInput);
    // M5-O1 · 补记启动窗口期内已送达的检索提示（见 pendingCodeHintsHits 注释）
    if (this.pendingCodeHintsHits > 0) {
      loop.noteCodeHintsHit(this.pendingCodeHintsHits);
      this.pendingCodeHintsHits = 0;
    }
    log.info({ providerId: provider.id, reason: routeReason }, 'TaskLoop started');

    // P0-8 · 兑现启动窗口期内收到的 abort 预约。
    // loop.abort() 在 send() 之前调用也有效（abortController 构造即创建），
    // send() 入口检查到 signal.aborted 会立即以 TASK_LOOP_ABORTED 返回。
    if (this.pendingAbort) {
      this.pendingAbort = false;
      log.info({ providerId: provider.id }, 'applying queued pendingAbort to fresh TaskLoop');
      loop.abort();
    }

    let fellBack = false;
    /** 本轮失败的 terminal reason（finally 中用于弹窗通知） */
    let terminalReason: FailoverReason | undefined;
    try {
      // B-P2-6 · preBuiltContent 存在时（Vision SubAgent 拼接后的文本）替代 userInput，
      // 确保 LLM 收到的是含 <vision_result> 的完整内容而非原始用户文本。
      const sendInput = typeof preBuiltContent === 'string' ? preBuiltContent : userInput;
      log.info({ providerId: provider.id, userInputLen: sendInput.length }, 'loop.send() starting');
      const result = await loop.send(sendInput, images);
      log.info({ providerId: provider.id, ok: result.ok, errorCode: result.errorCode }, 'loop.send() completed');

      // M4 · 后台预取：send() 结束后根据用户输入预取下一轮可能的记忆
      if (this.prefetchEngine && userInput) {
        this.prefetchEngine.queuePrefetch(userInput);
      }
      // P0 · 记忆自动提炼：send() 完成后异步触发 syncTurn（不阻断主流程）
      if (result.ok) {
        // P1 补齐 · Spec 阶段推进：任务成功完成后推进到下一阶段
        if (this.specState && this.specState.orchestrator.phase !== 'complete') {
          this.advanceSpecPhase();
        }
        const memManager = this.getMemoryManager();
        if (memManager) {
          // 从 history 中提取最后一轮 user→assistant 配对
          // 从后往前遍历，先找 assistant，再找它之前的 user，确保是同一轮对话
          const history = loop.getHistorySnapshot();
          let syncUserText = '';
          let syncAssistantText = '';
          for (let i = history.length - 1; i >= 0; i--) {
            const m = history[i];
            if (!syncAssistantText && m.role === 'assistant' && typeof m.content === 'string' && m.content) {
              syncAssistantText = m.content;
            } else if (syncAssistantText && !syncUserText && m.role === 'user' && typeof m.content === 'string' && m.content) {
              syncUserText = m.content;
              break; // 找到配对，退出
            }
          }
          if (syncUserText || syncAssistantText) {
            // 异步触发，不 await（提炼失败不影响用户体验）
            const syncSessionId = this.currentSession?.id ?? 'default';
            void this.extractionSessionContext.run(syncSessionId, () =>
              memManager.syncTurn(syncUserText, syncAssistantText),
            )
              .then(() => {
                // v2.1 · 本轮可能新增了记忆：标记一下，下一轮构建 prompt 时
                // 用实时列表覆盖冻结快照（仅用于记忆树骨架，不破坏 L0 冻结设计）
                this.memoriesDirtyAfterSync = true;
              })
              .catch((e) => {
                log.warn({ err: String(e) }, 'syncTurn failed');
              });
          }
        }
      }
      // W15.7 · 任务正常返回但以 error 终止 → 检查是否可 fallback
      if (result.ok) {
        this.router.recordSuccess(provider.id);
        // P1-1: 成功请求后重置 Key 轮换状态
        getProviderRegistry().resetKeyRotation(provider.id);
      } else {
        // P0-8 · 用户主动中止绝不触发 fallback。
        // 否则 abort 结束 TaskLoop 后 panel 立刻用 fallback/Key 轮换起一个新 TaskLoop，
        // 用户看到的现象就是"点了停止但任务还在跑，要点第二次才停"。
        const reason = classifyErrorCode(result.errorCode ?? '');
        if (reason === 'aborted' || loop.isAbortedByUser()) {
          log.info({ providerId: provider.id }, 'task aborted by user; skipping fallback');
          return;
        }

        // 错误终止：记录失败，尝试 fallback
        this.router.recordFailure(provider.id);
        log.warn(
          { providerId: provider.id, errorCode: result.errorCode, errorMessage: result.errorMessage },
          'TaskLoop ended with error; checking fallback',
        );

        // P0-5: 使用 FailoverReason 分类替代 hardcoded retryableCodes
        terminalReason = reason;
        const strategy = FAILOVER_STRATEGY[reason];

        if (strategy === 'next_level') {
          // P1-1: 优先在同级内轮换 API Key，全部 Key 耗尽才降级
          const registry = getProviderRegistry();
          if (registry.hasMoreKeys(provider.id)) {
            const rotated = registry.rotateApiKey(provider.id);
            if (rotated) {
              fellBack = true;
              log.info(
                { providerId: provider.id, keyIndex: registry.getCurrentKeyIndex(provider.id), errorCode: result.errorCode },
                'retrying with rotated API Key (same level)',
              );
              // 用同一个 Provider（但 Key 已换）重试
              if (this.taskLoop === loop) this.taskLoop = null;
              this.activeProviderId = provider.id;
              await this.runWithProvider(
                provider,
                userInput,
                priorMessages,
                `key-rotate-${provider.id}`,
                images,
                undefined,
                modelOverride,
                taskIdentity,
              );
              return;
            }
          }

          // Key 轮换耗尽 → 3 级降级链：从 registry 获取下一个 Level 的 Provider
          // 降级目标必须支持 tool-use（当前任务使用了工具）
          const fallbackProvider = registry.getNextLevel(provider.id, ['tool-use']);

          if (fallbackProvider) {
            fellBack = true;
            log.info(
              { from: provider.id, to: fallbackProvider.id, errorCode: result.errorCode },
              'falling back to next level provider',
            );
            if (this.taskLoop === loop) this.taskLoop = null;
            this.activeProviderId = fallbackProvider.id;
            const fallbackOverride =
              modelOverride && fallbackProvider.reasoningModel
                ? fallbackProvider.reasoningModel
                : undefined;
            await this.runWithProvider(
              fallbackProvider,
              userInput,
              priorMessages,
              `fallback-from-${provider.id}`,
              images,
              undefined,
              fallbackOverride,
              taskIdentity,
            );
            return;
          }
        }

        // P2: same_level_retry 策略 — stream_broken / context_overflow
        if (strategy === 'same_level_retry') {
          const registry = getProviderRegistry();

          if (reason === 'stream_broken') {
            // C9: Provider 侧已重试 5 次 + 非流式兜底均失败 → 降级到下一级
            // 同 level 重试已在 openai-compatible.ts 内完成，此处走跨 level 降级
            const fallbackProvider = registry.getNextLevel(provider.id, ['tool-use']);
            if (fallbackProvider) {
              fellBack = true;
              log.info(
                { from: provider.id, to: fallbackProvider.id, errorCode: result.errorCode },
                'stream_broken: all same-level retries exhausted, falling back to next level',
              );
              if (this.taskLoop === loop) this.taskLoop = null;
              this.activeProviderId = fallbackProvider.id;
              const fallbackOverride =
                modelOverride && fallbackProvider.reasoningModel
                  ? fallbackProvider.reasoningModel
                  : undefined;
              await this.runWithProvider(
                fallbackProvider,
                userInput,
                priorMessages,
                `stream-broken-fallback-${provider.id}`,
                images,
                undefined,
                fallbackOverride,
                taskIdentity,
              );
              return;
            }
          }

          if (reason === 'context_overflow') {
            // C7: 先压缩历史，同级重试（有次数上限，防止压缩无效时无限递归）；
            // 压缩无效或重试耗尽时降级到上下文窗口更大的模型
            const retryMessages = overflowDepth < MAX_CONTEXT_OVERFLOW_RETRIES
              ? this.buildOverflowRetryMessages(priorMessages, provider)
              : null;
            if (retryMessages) {
              fellBack = true;
              log.info(
                { providerId: provider.id, overflowDepth },
                'context_overflow: compressing history and retrying same level',
              );
              if (this.taskLoop === loop) this.taskLoop = null;
              await this.runWithProvider(
                provider,
                userInput,
                retryMessages,
                `context-overflow-retry-${provider.id}`,
                images,
                undefined,
                modelOverride,
                taskIdentity,
                overflowDepth + 1,
              );
              return;
            }
            // 压缩后仍超限 → 降级到上下文窗口更大的模型（C7: 不降级到更小窗口）
            const fallbackProvider = registry.getNextLevelWithLargerContext(provider.id, ['tool-use']);
            if (fallbackProvider) {
              fellBack = true;
              log.info(
                { from: provider.id, to: fallbackProvider.id, fromContextWindow: provider.contextWindow, toContextWindow: fallbackProvider.contextWindow },
                'context_overflow: compression insufficient, falling back to provider with larger context',
              );
              if (this.taskLoop === loop) this.taskLoop = null;
              this.activeProviderId = fallbackProvider.id;
              const fallbackOverride =
                modelOverride && fallbackProvider.reasoningModel
                  ? fallbackProvider.reasoningModel
                  : undefined;
              await this.runWithProvider(
                fallbackProvider,
                userInput,
                priorMessages,
                `context-overflow-fallback-${provider.id}`,
                images,
                undefined,
                fallbackOverride,
                taskIdentity,
              );
              return;
            }
          }
        }
      }
    } catch (e) {
      const err = e instanceof AgentError ? e : toAgentError(e);
      log.error(
        { code: err.code, msg: err.message, providerId: provider.id },
        'send failed; checking fallback',
      );

      // 记录 terminal reason（catch 后续没有 fallback 时在 finally 中弹通知）
      if (err.code) {
        terminalReason = classifyErrorCode(err.code);
      }

      // P0-8 · 用户主动中止绝不触发 fallback（与 try 分支同源守卫，覆盖异常穿透路径）
      if (terminalReason === 'aborted' || loop.isAbortedByUser()) {
        log.info({ providerId: provider.id }, 'task aborted by user (catch); skipping fallback');
        return;
      }

      // 可重试错误 → P1-1 先轮换 Key，再 3 级降级链 fallback
      const canFallback = err.retryable || err.code === ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY;
      const registry = getProviderRegistry();

      // P1-1: 先尝试同 Level 内 Key 轮换
      if (canFallback && registry.hasMoreKeys(provider.id)) {
        const rotated = registry.rotateApiKey(provider.id);
        if (rotated) {
          fellBack = true;
          log.info(
            { providerId: provider.id, keyIndex: registry.getCurrentKeyIndex(provider.id) },
            'retrying with rotated API Key (catch, same level)',
          );
          if (this.taskLoop === loop) this.taskLoop = null;
          this.activeProviderId = provider.id;
          await this.runWithProvider(
            provider,
            userInput,
            priorMessages,
            `key-rotate-catch-${provider.id}`,
            images,
            undefined,
            modelOverride,
            taskIdentity,
          );
          return;
        }
      }

      const fallbackProvider = canFallback
        ? registry.getNextLevel(provider.id, ['tool-use'])
        : undefined;

      if (fallbackProvider) {
        fellBack = true;
        log.info(
          { from: provider.id, to: fallbackProvider.id },
          'falling back to next level provider (catch)',
        );
        if (this.taskLoop === loop) this.taskLoop = null;
        this.activeProviderId = fallbackProvider.id;
        const fallbackOverride =
          modelOverride && fallbackProvider.reasoningModel
            ? fallbackProvider.reasoningModel
            : undefined;
        await this.runWithProvider(
          fallbackProvider,
          userInput,
          priorMessages,
          `fallback-from-${provider.id}`,
          images,
          undefined,
          fallbackOverride,
          taskIdentity,
        );
        return;
      }

      // P2: catch 路径的 same_level_retry 处理
      const catchReason = classifyErrorCode(err.code ?? '');
      const catchStrategy = FAILOVER_STRATEGY[catchReason];

      if (catchStrategy === 'same_level_retry') {
        if (catchReason === 'stream_broken') {
          const streamFallback = registry.getNextLevel(provider.id, ['tool-use']);
          if (streamFallback) {
            fellBack = true;
            log.info(
              { from: provider.id, to: streamFallback.id, errorCode: err.code },
              'stream_broken (catch): falling back to next level',
            );
            if (this.taskLoop === loop) this.taskLoop = null;
            this.activeProviderId = streamFallback.id;
            const fallbackOverride =
              modelOverride && streamFallback.reasoningModel
                ? streamFallback.reasoningModel
                : undefined;
            await this.runWithProvider(
              streamFallback,
              userInput,
              priorMessages,
              `stream-broken-catch-${provider.id}`,
              images,
              undefined,
              fallbackOverride,
              taskIdentity,
            );
            return;
          }
        }

        if (catchReason === 'context_overflow') {
          const retryMessages = overflowDepth < MAX_CONTEXT_OVERFLOW_RETRIES
            ? this.buildOverflowRetryMessages(priorMessages, provider)
            : null;
          if (retryMessages) {
            fellBack = true;
            log.info(
              { providerId: provider.id, overflowDepth },
              'context_overflow (catch): compressing history and retrying same level',
            );
            if (this.taskLoop === loop) this.taskLoop = null;
            await this.runWithProvider(
              provider,
              userInput,
              retryMessages,
              `context-overflow-catch-${provider.id}`,
              images,
              undefined,
              modelOverride,
              taskIdentity,
              overflowDepth + 1,
            );
            return;
          }
          const ctxFallback = registry.getNextLevelWithLargerContext(provider.id, ['tool-use']);
          if (ctxFallback) {
            fellBack = true;
            log.info(
              { from: provider.id, to: ctxFallback.id },
              'context_overflow (catch): falling back to provider with larger context',
            );
            if (this.taskLoop === loop) this.taskLoop = null;
            this.activeProviderId = ctxFallback.id;
            const fallbackOverride =
              modelOverride && ctxFallback.reasoningModel
                ? ctxFallback.reasoningModel
                : undefined;
            await this.runWithProvider(
              ctxFallback,
              userInput,
              priorMessages,
              `context-overflow-catch-fallback-${provider.id}`,
              images,
              undefined,
              fallbackOverride,
              taskIdentity,
            );
            return;
          }
        }
      }

      this.post({
        type: 'task_event',
        event: {
          type: 'task_end',
          taskId: loop.taskId,
          reason: 'error',
          errorCode: err.code,
          errorMessage: err.toUserMessage(),
        },
      });
    } finally {
      if (!fellBack) {
        // ── User-visible notification for terminal errors ──
        if (terminalReason === 'billing') {
          void vscode.window.showWarningMessage(
            `${this.getNickname()}: 当前 API（${provider.id}）余额不足（Insufficient Balance），任务已终止。` +
            `请充值或修改 devSeeker.models.llm.level1.apiKey 后重试。`,
          );
        } else if (terminalReason === 'context_overflow') {
          void vscode.window.showWarningMessage(
            `${this.getNickname()}: 消息历史过长，已被截断拦截以防止上下文溢出。` +
            `请点击清除对话或新建会话后重试。`,
          );
        }

        // v2.6 · 这个 loop 是否仍是被替换前的当前任务。
        // 旧任务的收尾是异步的：用户 abort 后马上发了新任务时，`taskLoop` 已换人，
        // 此时旧任务不得再动任何「属于当前任务」的状态（见下面 plan / checkpoint 两处）。
        const stillCurrentTask = this.taskLoop === loop;
        if (stillCurrentTask) this.taskLoop = null;
        // 任务自己结束（含被 abort）时作废待生效的打断：否则下一条消息会被误暂停
        if (this.pauseRequestedForLoop === loop) {
          this.pauseRequestedForLoop = undefined;
          log.info({ taskId: loop.taskId }, 'pause request dropped: task ended before turn boundary');
        }
        // v2.6 · 收尾一律以任务归属会话为准：任务被 abort（切会话/新建/清历史）
        // 后 `currentSession` 已经不是它了，继续用 `currentSession` 会写错会话。
        const ownerSessionId = this.loopIdentities.get(loop)?.sessionId ?? this.currentSession?.id ?? 'default';
        const ownerSession =
          this.currentSession?.id === ownerSessionId
            ? this.currentSession
            : this.sessionStore.getSession(ownerSessionId);
        log.info('runWithProvider finally: persisting session');
        await this.persistCurrentSession(loop);
        log.info('runWithProvider finally: session persisted');
        // v2.3.10 · 让“人↔Leader”窗口也能看到回复
        this.mirrorAssistantReplyToLeaderThread(ownerSessionId);
        // v2.1 · 落库完成 → 清除在飞标记（下次启动不再提示「上次被中断」）
        this.endInflightTask(loop);
        // v2.1 · 长程记忆：沉淀一条「任务连续性」记录（目标 / 改动文件 / 未完成项）
        void this.sedimentTaskContinuity(loop, ownerSessionId);
        // v2.1 · 协作线程沉淀：任务结束即视为静默（idleMs=0），立即结算
        void this.sedimentCollabThreads(ownerSessionId, 0);
        // v2.1 · @ 义务超时扫描：任务收尾时补一次（覆盖「没人打开侧栏」的场景）
        this.sweepExpiredObligations(ownerSessionId);
        // v2.1.4 · 邮箱清理：收尾时再清一次（事件驱动，无定时器）
        this.gcCollabMailbox();
        // v2.1.7 · 进度兜底（Leader 未上报时告知用户本轮结束）
        // v2.6 · 只在归属会话仍是当前会话时兜底：任务被 abort 后用户已切走，
        // 这里替新会话的团队补一条「本轮结束」属于串台。
        if (this.currentSession?.id === ownerSessionId) this.finalizeTeamProgress();
        // v2.3.2 · 方案出炉即入库并推卡片（否则用户看不到可批准的卡片）
        // v2.3.5 · 只有“开始组建”那一轮解析失败才提示，普通问答不再弹错 误
        // v2.6 · 方案仍按归属会话入库，但「是否提示」和「清标记」只属于当前任务：
        // 旧任务收尾把标记清掉，会让新任务那轮的解析失败静默无声。
        this.capturePlanFromAssistant(ownerSessionId, {
          announce: stillCurrentTask && this.planningAwaitingPlan,
        });
        if (stillCurrentTask) this.planningAwaitingPlan = false;
        // Checkpoint：任务结束后落盘（即使失败也记，便于回滚半成品）
        // v2.6 · 只在仍是当前任务时收尾：`coordinator.beginTurn()` 已在新任务开始时
        // 清空 pending，旧任务此刻再 finalizeTurn 会把新任务缓存的待回滚文件当自己的写进去。
        if (coordinator && ownerSession && stillCurrentTask) {
          const snapshot = loop.getHistorySnapshot().filter((m) => m.role !== 'system');
          await coordinator.finalizeTurn({
            sessionId: ownerSession.id,
            messages: snapshot,
            label: userInput.slice(0, 40),
          });
          log.info('runWithProvider finally: checkpoint finalized');
          // 通知 Checkpoints 侧边栏刷新（W5b3）
          void vscode.commands.executeCommand('devSeeker.checkpoints.refresh');
        }
        log.info('runWithProvider finally: done');
      }
    }

    // M7-1 · 收尾兜底：任务在追加指令还没轮到生效时就结束了（completed / max_turns / error），
    // 队列里的指令绝不能静默丢弃 —— 用户已经说了话，就必须被处理。
    // 用户主动 Stop 时不续跑：那正是他要的效果。
    if (!fellBack) {
      const leftover = loop.isAbortedByUser() ? [] : loop.takePendingSteering();
      if (leftover.length > 0) {
        log.info(
          { count: leftover.length, taskId: loop.taskId },
          '[M7-1] task ended with steering pending; continuing as new task',
        );
        void this.startTask(leftover.join('\n\n'), undefined, { origin: 'user' }).catch((e) => {
          const err = toAgentError(e);
          log.error({ code: err.code, msg: err.message }, 'startTask failed (steering follow-up)');
        });
      } else {
        // v1.6 · 协作邮箱收尾兜底（与 M7-1 steering 兜底同构）
        if (!this.maybeResumeForLeftoverMailbox(loop)) {
          // v3.2.0 · 任务板仍有未验收/待处理任务 → 硬收口兜底
          this.maybeResumeForUnacceptedTeamWork(loop);
        }
      }
    }
  }

  /**
   * v1.6 · 协作邮箱收尾兜底。
   *
   * 成员发给 Leader 的消息只在轮边界（SP-1）被消费；如果这批工具调用正好落在
   * 最后一轮，消息会一直 queued 到下一次用户输入，用户只看到徽标 +N。
   * 这里补一轮“处理收件箱”的任务：新一轮的 turn 1 边界会把 P0/P1 注入上下文。
   *
   * 纪律：
   * - 只续一次（`mailboxResumeUsed`）：模型可能反复给 Leader 发消息，不设上限会无限续跑；
   * - 用户 Stop 不续（那正是他要的效果）；Provider 降级由 fallback 接管，不续；
   * - 只看 P0/P1：P2/P3 本来就延迟消费，不值得为它单开一轮完整任务。
   */
  private maybeResumeForLeftoverMailbox(loop: TaskLoop): boolean {
    if (this.mailboxResumeUsed) return false;
    if (!readCollabConfig().enabled) return false;
    if (loop.isAbortedByUser()) return false;
    const db = this.sqliteDb;
    if (!db) return false;
    let pending = 0;
    try {
      pending = new Mailbox(db, true).pendingCountByPriority('leader', ['P0', 'P1']);
    } catch (e) {
      log.warn({ err: String(e) }, 'pendingCountByPriority failed');
      return false;
    }
    if (pending <= 0) return false;
    this.mailboxResumeUsed = true;
    log.info({ pending }, '[collab] task ended with unconsumed leader mail; resuming once');
    void this.startTask(
      `（系统）你还有 ${pending} 条来自团队成员的未读消息（收件箱里）。`
      + '先读取并逐条处理这些消息，再决定是否继续推进；不要忽略它们。',
      undefined,
      { origin: 'system' },
    ).catch((e) => {
      const err = toAgentError(e);
      log.error({ code: err.code, msg: err.message }, 'startTask failed (mailbox follow-up)');
    });
    return true;
  }

  /**
   * v3.2.0 · 团队任务板硬收口兜底。
   *
   * 主 loop 结束不等于团队完成：只要还有 queued/running/等待澄清/done 未验收/
   * changes_requested 的任务，就再起一轮让 Leader 用 team_task_list/get 检查并验收。
   * 每个用户轮次只兜底一次，避免无限自唤醒。
   */
  private maybeResumeForUnacceptedTeamWork(loop: TaskLoop): boolean {
    if (this.teamPendingResumeUsed) return false;
    if (!readCollabConfig().enabled || this.effectiveCollabMode() !== 'team') return false;
    if (loop.isAbortedByUser()) return false;
    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0);
    if (!team) return false;
    const store = this.getMemberTaskStore();
    if (!store) return false;
    // v3.5.0 · 评审轮次已收集完但 Leader 尚未总结/发布任务 → 优先收口评审
    const reviewStore = this.getReviewRoundStore();
    const pendingReview = reviewStore
      ?.listActiveByTeam(team.teamId)
      .find((r) => needsReviewSummary(r.status));
    if (pendingReview) {
      this.teamPendingResumeUsed = true;
      log.info(
        { teamId: team.teamId, roundId: pendingReview.roundId, status: pendingReview.status },
        'review round still open; resuming leader once',
      );
      void this.startTask(
        `（系统）评审轮次 ${pendingReview.roundId} 已收集完意见（发起人：${pendingReview.initiator.name}），`
        + '但尚未收口。请先输出评审结论，再用 `publish_review_tasks` 发布任务；'
        + 'summary-only 评审可以不传 tasks。\n\n'
        + formatReviewSummaryRequest(pendingReview),
        undefined,
        { origin: 'system' },
      ).catch((e) => {
        const err = toAgentError(e);
        log.error({ code: err.code, msg: err.message }, 'startTask failed (review follow-up)');
      });
      return true;
    }
    let open = 0;
    try {
      open = store.countOpenTeam(team.teamId);
    } catch {
      return false;
    }
    if (open <= 0) return false;
    this.teamPendingResumeUsed = true;
    log.info({ teamId: team.teamId, open }, 'team task board still open; resuming leader once');
    void this.startTask(
      `（系统）团队任务板还有 ${open} 个任务未收口（含已 done 但未验收/待评审/待修改）。`
      + '请用 `team_task_list` 查看，用 `team_task_get` 核对 evidence/review，'
      + '再用 `team_task_update` 验收或驳回；全部 accepted 后才能给最终结论。',
      undefined,
      { origin: 'system' },
    ).catch((e) => {
      const err = toAgentError(e);
      log.error({ code: err.code, msg: err.message }, 'startTask failed (team board follow-up)');
    });
    return true;
  }

  /**
   * v2.1 · 任务发车：写在飞标记 + 把本轮用户输入先落库。
   *
   * 为什么需要：`persistCurrentSession()` 只在 `runWithProvider` 的 `finally`
   * 执行，扩展宿主被 kill / VS Code 崩溃时本轮产生的全部消息直接消失。
   * 这里做两件很小的事，代价是两次 SQLite 写：
   * 1. `meta.inflight.task` → 下次启动能告诉用户「上次被打断了」；
   * 2. 把用户输入先写进 `sessions.messages` → 至少能看到当时问了什么。
   *
   * 为什么用 `saveSession`（整份）而不是 `appendMessage`：新会话还没落库时
   * `appendMessage` 会因 `getSession` 找不到行而静默返回（见 `sqlite-session-store`）。
   * 整份写保证新会话也能落盘；收尾时 `persistCurrentSession` 会用历史快照整份覆盖，
   * 不会产生重复（`saveSession` 是 upsert）。
   *
   * 只做一次：`runWithProvider` 在 Provider 降级时会递归调用，`inflightPending`
   * 保证同一轮用户输入不会被写多遍。
   */
  private beginInflightTask(loop: TaskLoop, userContent: Message['content'] | string): void {
    if (!this.inflightPending) return;
    this.inflightPending = false;
    // 无论后面是否早退都把槽消费掉，避免旧任务头残留到下一条消息
    const pending = this.pendingInflight;
    this.pendingInflight = null;
    const db = this.sqliteDb;
    const session = this.currentSession;
    if (!db || !session) return;

    try {
      const originHead = pending?.originHead ?? (typeof userContent === 'string' ? userContent : '');
      // v2.6 · 标记用**逻辑任务** id（不是 loop.taskId）：Provider 降级会重建 loop，
      // 若用 loop 自带 id，子 loop 既清不掉父 loop 留下的标记，也会多出一条假中断。
      const identity = this.loopIdentities.get(loop);
      const task = buildInflightTask({
        sessionId: identity?.sessionId ?? session.id,
        taskId: identity?.taskId ?? loop.taskId,
        userInput: originHead,
        now: Date.now(),
      });
      if (task) writeInflightTask(db, task);
    } catch (e) {
      log.warn({ err: String(e) }, 'beginInflightTask: write marker failed');
    }

    // 早期落库：新会话首次发车时 `messages` 为空，写进去就是一条 user 消息
    try {
      const text = typeof userContent === 'string' ? userContent : '';
      if (!text.trim()) return;
      const snapshot: StoredSession = {
        ...session,
        updatedAt: Date.now(),
        messages: [...session.messages, { role: 'user', content: text }],
      };
      void this.sessionStore.saveSession(snapshot).catch((e) => {
        log.warn({ err: String(e) }, 'beginInflightTask: early persist failed');
      });
    } catch (e) {
      log.warn({ err: String(e) }, 'beginInflightTask: early persist threw');
    }
  }

  /**
   * v2.1 · 任务收尾：清除在飞标记。
   *
   * 调用点在 `persistCurrentSession()` **之后** —— 先确保本次结果真的落库，
   * 再撤销「可能丢数据」的事实标记，顺序反了会让用户在成功后仍看到中断提示。
   */
  private endInflightTask(loop: TaskLoop): void {
    const db = this.sqliteDb;
    if (!db) return;
    try {
      // v2.6 · 按**逻辑任务** id 比对：Provider 降级重建的 loop 与父 loop 共享同一 id，
      // 所以降级后正常收尾也能清掉标记（否则会一直误报「上次被中断」）。
      const mine = this.loopIdentities.get(loop)?.taskId ?? loop.taskId;
      // 标记可能已经属于后来的任务：任务被 abort 后用户马上又发了一条，
      // `beginInflightTask` 会写入新标记，这时清掉等于删掉新任务的中断提示。
      const current = readInflightTask(db);
      if (current && current.taskId && current.taskId !== mine) {
        log.info(
          { mine, current: current.taskId },
          'endInflightTask: marker belongs to a newer task; keep it',
        );
        return;
      }
      clearInflightTask(db);
    } catch (e) {
      log.warn({ err: String(e) }, 'endInflightTask: clear marker failed');
    }
  }

  /**
   * v2.1 · 把本轮任务汇总成一条「任务连续性」记忆。
   *
   * 写什么：目标（首条 user）+ 改动文件（`loop.getEditedFiles()`）+ 未完成项
   * （末条 assistant 里的 TODO/未完成等线索）。类别用 `history_task_workflow`
   * （系统类别，工具层只读），经 memory 模块的 `createSystem` 写入。
   *
   * 注入侧无需改：`renderTaskContextSection()` 已把该类别纳入候选
   * （`overview.ts` 的 `TASK_CONTEXT_CATEGORIES`），而 `panel.ts` 构建 prompt 时
   * 本来就会调它并传给 `builder.taskContext`。
   */
  private async sedimentTaskContinuity(loop: TaskLoop, ownerSessionId?: string): Promise<void> {
    try {
      const cfg = vscode.workspace.getConfiguration('devSeeker');
      if (cfg.get<boolean>('memory.taskContinuity', true) !== true) return;

      // v2.6 · 用任务归属会话的标题：任务被 abort 后 `currentSession` 可能已换人
      const session =
        !ownerSessionId || this.currentSession?.id === ownerSessionId
          ? this.currentSession
          : this.sessionStore.getSession(ownerSessionId);
      const memManager = this.getMemoryManager();
      if (!session || !memManager) return;

      const history = loop.getHistorySnapshot();
      const textOf = (m: Message | undefined): string => {
        if (!m) return '';
        if (typeof m.content === 'string') return m.content;
        if (Array.isArray(m.content)) {
          return m.content
            .map((blk) => (blk.type === 'text' && typeof blk.text === 'string' ? blk.text : ''))
            .join('\n')
            .trim();
        }
        return '';
      };

      const firstUser = history.find((m) => m.role === 'user');
      const lastAssistant = [...history].reverse().find((m) => m.role === 'assistant');

      await writeTaskContinuity(memManager, {
        sessionTitle: session.title,
        goal: textOf(firstUser),
        editedFiles: loop.getEditedFiles(),
        finalAssistantText: textOf(lastAssistant),
        messageCount: history.length,
        ...(getPrimaryRootPath() ? { workspaceRoot: getPrimaryRootPath()! } : {}),
      });
    } catch (e) {
      // 记忆沉淀是旁路：失败不影响任务收尾
      log.warn({ err: String(e) }, 'sedimentTaskContinuity failed');
    }
  }

  /**
   * v2.1 · 协作线程沉淀：把「有内容且已静默」的线程写进记忆。
   *
   * 触发点全部复用既有事件（侧栏拉数据 / 任务收尾），不注册定时器（契约 C6）。
   * 关闭态直接返回 —— 不碰 DB、不读记忆（契约 C8）。
   */
  private async sedimentCollabThreads(sessionId: string, idleMs?: number): Promise<void> {
    try {
      const db = this.sqliteDb;
      if (!db || !readCollabConfig().enabled) return;
      const memManager = this.getMemoryManager();
      if (!memManager) return;

      const result = await flushThreadMemory(db, new ThreadStore(db), memManager, {
        sessionId,
        now: Date.now(),
        ...(idleMs === undefined ? {} : { idleMs }),
      });
      if (result.sedimented > 0) {
        log.info({ sessionId, ...result }, 'collab thread memory sedimented');
      }
    } catch (e) {
      // 记忆沉淀是旁路：失败不影响协作主链路
      log.warn({ err: String(e), sessionId }, 'sedimentCollabThreads failed');
    }
  }

  /**
   * v2.6 · 启动时检查上次任务是否被中断。
   *
   * v2.1 的版本只提示「打开看看」；v2.6 起提供「从中断点继续」：
   * 前提是轮级落库（`onTurnEnd`）已经把中断前的历史写进 DB。
   *
   * 仍然不自动续跑：续跑会重复副作用 / 白烧 token，必须用户点一下。
   */
  /**
   * v2.7.5 · 重载窗口后恢复「有执行中团队」的会话。
   *
   * 为什么只在这个条件下自动恢复（而不是一律恢复上次会话）：
   * 「不自动恢复会话」是既有产品决策；但**执行中的团队**不能因为一次重载
   * 就在侧栏凭空消失——那会被读成数据丢失。团队全部 paused 时仍恢复
   * （用户可能正要切回团队模式继续）。
   */
  /**
   * v2.8.10 · 异常恢复：为「有未完成任务」的成员重建运行时并按序续跑。
   *
   * 触发时机：重载后恢复执行中团队、切回团队模式、手动打开含执行中团队的会话。
   * 成员上下文已持久化（v2.9.1），running 任务回退 queued 后会带着历史续跑；
   * 团队模式下若有未完成任务，先把 paused 成员恢复为 active，避免被跳过。
   */
  private async resumeInterruptedMemberTasks(sessionId: string): Promise<void> {
    if (!readCollabConfig().enabled) return;
    if (this.effectiveCollabMode() !== 'team') return;
    // v2.9.2 · paused 与 running 一致性：团队模式下先恢复成员状态再续跑
    this.resumePausedMembers(sessionId);
    const teams = this.teamStore?.list(sessionId).filter((t) => t.phase === 'executing') ?? [];
    if (teams.length === 0) return;
    const taskStore = this.getMemberTaskStore();
    if (!taskStore) return;

    let resumed = 0;
    for (const team of teams) {
      // v3.4.0 · 续跑前先审计/升级成员定义，避免旧模板导致 confirm 门失败
      this.ensureMemberAgentsFresh(team);
      const members = team.members ?? [];
      for (let i = 0; i < members.length; i++) {
        const member = members[i]!;
        if (taskStore.countPending(member.id) <= 0) continue;
        const agentName = memberAgentName(team.teamId, i + 1);
        let def = (await this.getSubagentRegistry())?.resolve(agentName);
        if (!def) {
          this.materializeTeamMemberAgents(team);
          def = (await this.getSubagentRegistry())?.resolve(agentName);
        }
        if (!def) {
          this.agentLoader?.invalidate();
          def = (await this.getSubagentRegistry())?.resolve(agentName);
        }
        if (!def) {
          log.warn({ member: member.name, agentName }, 'resumeInterruptedMemberTasks: definition missing');
          continue;
        }
        try {
          await this.ensureMemberRuntime(member, agentName, def, team.teamId);
          resumed += 1;
        } catch (e) {
          log.warn({ err: String(e), member: member.name }, 'resume member runtime failed');
        }
      }
    }
    if (resumed > 0) {
      log.info({ sessionId, members: resumed }, 'resumed interrupted member tasks');
      this.pushTeams(sessionId);
    }
  }

  private async restoreSessionForExecutingTeam(): Promise<void> {
    if (this.currentSession) return;
    if (!readCollabConfig().enabled) return;
    const store = this.teamStore;
    if (!store) return;
    const hit = pickSessionToRestore(store.listExecutingAcrossSessions(10));
    if (!hit) return;
    const session = this.sessionStore.getSession(hit.sessionId);
    if (!session) {
      log.warn({ sessionId: hit.sessionId, teamId: hit.teamId }, 'executing team session missing; skip restore');
      return;
    }
    log.info(
      { sessionId: hit.sessionId, teamId: hit.teamId },
      'restoring session that owns an executing team (window reload)',
    );
    await this.handleLoadSession(hit.sessionId);
    this.runtimeCollabMode = 'team';
    this.collabModeOverride = this.hasRunningTeamMembers() ? 'team' : null;
    // 让前端模式选择器同步，避免"团队还在但 UI 显示专家模式"
    this.post({ type: 'collab_mode_changed', mode: 'team' });
    this.pushTeams(hit.sessionId);
    // v2.8.10 · 异常恢复：恢复暂停成员并把被中断的成员任务重新入队续跑
    this.resumePausedMembers(hit.sessionId);
    void this.resumeInterruptedMemberTasks(hit.sessionId)
      .catch((e) => log.warn({ err: String(e) }, 'resumeInterruptedMemberTasks failed'))
      .finally(() => this.maybeWakeLeaderForPendingWork());
  }

  private async checkInflightInterruption(): Promise<void> {
    const db = this.sqliteDb;
    if (!db) return;
    // webview 重载时扩展宿主仍在跑：任务没断，弹提示是误报
    if (this.taskLoop?.isRunning()) {
      log.info('checkInflightInterruption: task still running, skip');
      return;
    }

    let task: ReturnType<typeof readInflightTask>;
    try {
      task = readInflightTask(db);
    } catch (e) {
      log.warn({ err: String(e) }, 'checkInflightInterruption: read marker failed');
      return;
    }
    if (!task) return;

    const worthPrompting = shouldPromptInflight(task, {
      now: Date.now(),
      sessionExists: (id) => {
        try {
          return this.sessionStore.getSession(id) !== undefined;
        } catch {
          return false;
        }
      },
    });

    // 陈旧 / 会话已删 → 静默清除，不打扰用户
    if (!worthPrompting) {
      try {
        clearInflightTask(db);
      } catch { /* ignore */ }
      return;
    }

    try {
      const RESUME = '从中断点继续';
      const VIEW = '只看会话';
      const pick = await vscode.window.showWarningMessage(
        `${this.getNickname()}：${inflightPromptMessage(task)}`,
        RESUME,
        VIEW,
        '忽略',
      );
      // 提示框是 await 的，用户可能很久才点：期间若已发了新任务，标记已被
      // 新一轮覆盖，此时清掉会取走新任务的恢复点。只在“还是同一条标记”时清。
      let sameMarker = false;
      try {
        const cur = readInflightTask(db);
        sameMarker = !!cur && cur.sessionId === task.sessionId && cur.startedAt === task.startedAt;
      } catch { /* ignore */ }
      if (!sameMarker) {
        log.info({ sessionId: task.sessionId }, 'inflight marker superseded by a newer task; skip');
        return;
      }
      // 用户选了续跑：**先不清标记**。续跑可能因为「已有任务在跑 / 没有可用
      // Provider / 附件过大」而根本没发车，那时标记是用户唯一的恢复入口；
      // 真正发车后 `beginInflightTask` 会用新标记覆盖它。
      if (pick === RESUME) {
        await this.resumeInterruptedTask(task);
        return;
      }
      // 只看 / 忽略：提示过就算完事，清掉避免下次启动重复打扰
      clearInflightTask(db);
      if (pick === VIEW) {
        await this.handleLoadSession(task.sessionId);
        void this.sedimentInterruptedTask(task);
      } else if (pick === '忽略') {
        // v2.6 · 不续跑也要留一条中断记忆：否则用户下次开新会话时没有任何可接续的线索
        void this.sedimentInterruptedTask(task);
        // v2.9.2 · 主任务不再续跑，但成员汇报仍要处理
        this.maybeWakeLeaderForPendingWork();
      }
    } catch (e) {
      log.warn({ err: String(e) }, 'checkInflightInterruption: prompt failed');
    }
  }

  /**
   * v2.6 · 从中断点继续。
   *
   * 先真实加载会话（`currentSession.messages` 即成续跑上下文），再发一条
   * 带中断点位置的 user 消息：模型有历史可看、也知道“别从头重做”。
   * 不自动续跑的场景依旧保留（只弹提示，用户点「只看会话」就是只看）。
   */
  private async resumeInterruptedTask(task: InflightTask): Promise<void> {
    // 已有任务在跑就不再自动续跑：两条 loop 抢同一个会话会互相覆盖快照
    if (this.taskLoop?.isRunning()) {
      log.info({ sessionId: task.sessionId }, 'resumeInterruptedTask: another task is running; skip');
      return;
    }
    await this.handleLoadSession(task.sessionId);
    if (this.currentSession?.id !== task.sessionId) {
      log.warn({ sessionId: task.sessionId }, 'resumeInterruptedTask: session not loaded, abort');
      return;
    }
    log.info(
      { sessionId: task.sessionId, turn: task.progress?.lastTurn, files: task.progress?.editedFiles.length },
      '[v2.6] resuming interrupted task',
    );
    this.post({
      type: 'task_event',
      event: {
        type: 'text_delta',
        taskId: `resume-${task.taskId || task.sessionId}`,
        text: '（已从上次中断点恢复，正在核对当前状态并继续…）\n\n',
      },
    });
    // 团队成员的 loop 已随进程结束，但 team 仍处 executing（终态不可回退）。
    // 不写清这一点，Leader 会以为成员还在跑而白等/重复派发。
    const teamNote = this.hasExecutingTeam()
      ? '注意：中断前的团队执行已随进程结束，成员不再存活。若要继续协作，请按当前团队方案重新派发成员，不要假设它们还在跑。'
      : '';
    // v2.6 · 原任务头取会话首条 user：中断多次也不会把“原任务”写成上一条续跑指令
    const firstUser = this.currentSession.messages.find((m) => m.role === 'user');
    const originHead =
      typeof firstUser?.content === 'string' && firstUser.content.trim()
        ? firstUser.content.slice(0, 200)
        : task.userInputHead;
    await this.startTask(buildResumePrompt({ ...task, userInputHead: originHead }, teamNote), undefined, {
      originHead,
      origin: 'system',
    });
  }

  /**
   * v2.6 · 中断时补写一条“任务连续性”记忆。
   *
   * 用户选择不续跑（只看/忽略）时，这条记忆是下次唯一的线索：
   * 目标、改过哪些文件、最后做到哪。写入走旁路，失败不影响任何主流程。
   */
  private async sedimentInterruptedTask(task: InflightTask): Promise<void> {
    try {
      const cfg = vscode.workspace.getConfiguration('devSeeker');
      if (cfg.get<boolean>('memory.taskContinuity', true) !== true) return;
      const memManager = this.getMemoryManager();
      if (!memManager) return;
      const session = this.sessionStore.getSession(task.sessionId);
      if (!session) return;
      const textOf = (m: Message | undefined): string => {
        if (!m) return '';
        if (typeof m.content === 'string') return m.content;
        if (Array.isArray(m.content)) {
          return m.content
            .map((blk) => (blk.type === 'text' && typeof blk.text === 'string' ? blk.text : ''))
            .join('\n')
            .trim();
        }
        return '';
      };
      const firstUser = session.messages.find((m) => m.role === 'user');
      const lastAssistant = [...session.messages].reverse().find((m) => m.role === 'assistant');
      const root = getPrimaryRootPath();
      await writeTaskContinuity(memManager, {
        sessionTitle: session.title,
        goal: textOf(firstUser),
        editedFiles: [...(task.progress?.editedFiles ?? [])],
        finalAssistantText: textOf(lastAssistant) || task.progress?.lastAssistantHead || '',
        messageCount: session.messages.length,
        ...(root ? { workspaceRoot: root } : {}),
      });
    } catch (e) {
      // 记忆沉淀是旁路：失败不影响启动流程
      log.warn({ err: String(e) }, 'sedimentInterruptedTask failed');
    }
  }

  /**
   * v2.6 · 轮结束：更新中断点进度 + 异步落库本轮快照。
   *
   * 必须是同步、不 await 的回调：写盘走 `scheduleTurnPersist` 的单飞行队列，
   * 主循环不等 I/O。
   */
  private onLoopTurnEnd(loop: TaskLoop, turn: number): void {
    this.markInflightProgress(loop, turn);
    this.appendSessionTurnEvent(loop, turn);
    this.scheduleTurnPersist(loop);
    // FR-10.1 R1 · 打断请求在这里生效：本轮的工具已执行完、结果已进 history，
    // 此刻 abort 不会留下写了一半的文件（AC-10.1.1）。
    if (this.pauseRequestedForLoop === loop) {
      this.enterPausedState(loop);
    }
  }

  /**
   * v2.6 · 把“走到哪了”写回在飞标记（每轮覆盖，只写 meta 一行）。
   *
   * 只更新**本次任务**的标记：会话被换掉、标记已被清、或已换成后来的任务时
   * 直接跳过 —— 否则会把旧任务的轮次/摘录写进新任务的恢复点。
   */
  private markInflightProgress(loop: TaskLoop, turn: number): void {
    const db = this.sqliteDb;
    // v2.6 · 用任务身份（会话 + 任务 id）：用户可能中途切走，进度仍属于原任务
    const identity = this.loopIdentities.get(loop);
    const sessionId = identity?.sessionId ?? this.currentSession?.id;
    if (!db || !sessionId) return;
    try {
      const existing = readInflightTask(db);
      if (!existing || existing.sessionId !== sessionId) return;
      if (identity?.taskId && existing.taskId && existing.taskId !== identity.taskId) return;
      const history = loop.getHistorySnapshot();
      let assistantText = '';
      for (let i = history.length - 1; i >= 0; i--) {
        const m = history[i];
        if (m.role !== 'assistant') continue;
        assistantText = typeof m.content === 'string'
          ? m.content
          : Array.isArray(m.content)
            ? m.content
              .filter((p) => p.type === 'text')
              .map((p) => (p.type === 'text' ? p.text : ''))
              .join('\n')
            : '';
        break;
      }
      writeInflightTask(db, withInflightProgress(existing, buildInflightProgress({
        lastTurn: turn,
        assistantText,
        editedFiles: loop.getEditedFiles(),
        toolCalls: history.filter((m) => m.role === 'tool').length,
      })));
    } catch (e) {
      log.warn({ err: String(e), turn }, 'markInflightProgress failed; swallow');
    }
  }

  /**
   * v2.6 · 单飞行轮级落库。
   *
   * 写期间又结束的轮次只置 dirty，写完后补写一次 —— 最后落库的一定是最新快照，
   * 不会出现“慢的旧快照盖掉新快照”。
   *
   * 待写目标是**每次调用时**的 loop（`turnPersistPendingLoop`），不是闭包里捕获的
   * 那一个：任务 A 的写者还在飞行时任务 B 开始落库，补写必须写 B 的快照，
   * 否则 B 的轮次会被 A 的旧快照顶掉。
   */
  private scheduleTurnPersist(loop: TaskLoop): void {
    this.turnPersistPendingLoop = loop;
    this.turnPersistDirty = true;
    if (this.turnPersistRunning) return;
    this.turnPersistRunning = true;
    void (async () => {
      try {
        while (this.turnPersistDirty) {
          this.turnPersistDirty = false;
          const target = this.turnPersistPendingLoop;
          this.turnPersistPendingLoop = undefined;
          if (!target) continue;
          await this.persistCurrentSession(target, { quiet: true });
        }
      } finally {
        this.turnPersistRunning = false;
      }
    })();
  }

  private async persistCurrentSession(
    loop: TaskLoop,
    opts?: { readonly quiet?: boolean },
  ): Promise<void> {
    try {
      const snapshot = loop.getHistorySnapshot();
      const now = Date.now();
      // v2.6 · 任务归属守卫：任务运行中用户切会话时 `currentSession` 已经换人，
      // 此时必须把快照写回任务自己的会话，且不得改写 `currentSession`。
      const ownerId = this.loopIdentities.get(loop)?.sessionId;
      const isOwner = !ownerId || this.currentSession?.id === ownerId;
      const existing = isOwner
        ? this.currentSession
        : ownerId
          ? this.sessionStore.getSession(ownerId)
          : undefined;
      // 归属会话已被用户删除：不复活它（否则每次收尾都会凭空长出一个会话）
      if (ownerId && !isOwner && !existing) {
        log.info({ ownerId }, 'persistCurrentSession: owner session gone; skip');
        return;
      }
      // C2 · 从 modeManager 获取 plan 文件路径，提取 planId
      // （非归属会话不能用当前模式状态：切会话后 modeManager 也跟着换了）
      const planDocPath = isOwner ? this.modeManager.snapshot().planDoc : undefined;
      let planId: string | undefined;
      if (planDocPath) {
        const basename = planDocPath.split(/[/\\]/).pop() ?? '';
        planId = basename.endsWith('.md') ? basename.slice(0, -3) : basename;
      }
      const effectivePlanId = planId ?? existing?.planId;
      // FR-10.2 R3 · 暂停期入队的消息不在 loop 快照里。暂停收尾的这次 upsert 若只写
      // 快照，会把它们从 DB 里抹掉（用户说过的话凭空消失）。这里按原顺序补回。
      const queuedWhilePaused: Message[] = this.pausedContext
        ? (existing?.messages ?? []).filter(
            (m) => typeof m.content === 'string' && m.content.startsWith(PAUSED_QUEUE_PREFIX),
          )
        : [];

      const nextSession: StoredSession = {
        id: existing?.id ?? ownerId ?? newSessionId(),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        title: existing?.title ?? extractTitleFromMessages(snapshot),
        messages: [...snapshot.filter((m) => m.role !== 'system'), ...queuedWhilePaused],
        // 非归属会话保留原成本：切会话时 costTracker 已 reset，照抄会抹掉它
        sessionCost: isOwner ? this.costTracker.summary().byProvider : (existing?.sessionCost ?? []),
        ...(effectivePlanId ? { planId: effectivePlanId } : {}),
      };
      if (isOwner) this.currentSession = nextSession;
      await this.sessionStore.saveSession(nextSession);
      // v2.6 · 轮级快照（quiet）：只要消息落库，不刷会话列表、不重算总成本
      // —— 每轮都刷 UI 会让列表在长任务里高频抖动，收尾时还会做一次完整版。
      if (opts?.quiet) return;
      await this.sessionStore.saveTotalCost(this.costTracker.serializeTotal());
      this.pushSessionList();
    } catch (e) {
      log.warn({ err: String(e) }, 'persistCurrentSession failed; swallow');
    }
  }

  // ─────────── CodebaseIndex 管理 ───────────

  /** 懒加载 / 初始化 LSP 桥接器（未打开工作区则返回 undefined） */
  private getLspBridge(): LspBridge | undefined {
    if (this.lspBridge) return this.lspBridge;
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) return undefined;
    this.lspBridge = new VSCodeLspBridge({ workspaceRoot });
    return this.lspBridge;
  }

  /** 懒加载 / 初始化 Problems 桥接器（W7e1；未打开工作区则返回 undefined） */
  private getProblemsBridge(): ProblemsBridge | undefined {
    if (this.problemsBridge) return this.problemsBridge;
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) return undefined;
    this.problemsBridge = new VSCodeProblemsBridge({ workspaceRoot });
    return this.problemsBridge;
  }

  // ─── W7e4 · Todo 管理 ───

  /** M5-C1 · 安装（并替换）事件节流器：旧实例先 dispose，panel 销毁时由 dispose() 收尾 */
  private installEventCoalescer(handler: Parameters<typeof coalesceTaskEvents>[0]) {
    this.eventCoalescer?.dispose();
    const coalescer = coalesceTaskEvents(handler);
    this.eventCoalescer = coalescer;
    return coalescer;
  }

  /** 读取当前 todo 列表（从 workspaceState 反序列化） */
  private getTodos(): TodoItem[] {
    return this.context.workspaceState.get<TodoItem[]>(TODO_LIST_KEY, []);
  }

  /** 写入 todo 列表 + 持久化 + 推送 webview */
  private setTodosAndPush(todos: TodoItem[]): void {
    void this.context.workspaceState.update(TODO_LIST_KEY, todos);
    this.pushTodoList(todos);
  }

  /** 推送 todo 列表到 webview */
  private pushTodoList(todos: TodoItem[]): void {
    const payload: TodoListPayload = { todos };
    this.post({ type: 'todo_list', payload });
  }

  /** 懒加载 / 初始化 MemoryManager（Phase 5 Phase A Step 3）+ PrefetchEngine（M4） */
  private getMemoryManager(): MemoryManager | undefined {
    if (this.memoryManager) return this.memoryManager;
    const workspaceRoot = getPrimaryRootPath();
    // P0 · 记忆自动提炼：创建 LLM 提炼器；WP-09 支持独立便宜模型 + 每会话调用成本上限
    const extractor: MemoryExtractorFn = async (prompt: string, maxTokens: number): Promise<string> => {
      const providerId = this.activeProviderId;
      if (!providerId) return '';
      const registry = getProviderRegistry();
      const provider = registry.get(providerId);
      if (!provider) return '';
      const cfg = vscode.workspace.getConfiguration('devSeeker');
      const maxCallsRaw = cfg.get<number>('memory.extractionMaxCallsPerSession', 20);
      const maxCalls = Number.isFinite(maxCallsRaw) ? Math.max(0, Math.floor(maxCallsRaw)) : 20;
      if (maxCalls === 0) return '';
      const sessionKey =
        this.extractionSessionContext.getStore() ?? this.currentSession?.id ?? 'default';
      const calls = this.memoryExtractionCallsBySession.get(sessionKey) ?? 0;
      if (calls >= maxCalls) {
        log.info({ sessionKey, maxCalls }, 'memory extractor: session call budget reached; skip');
        return '';
      }
      // 预算按 sessionKey 独立保存；会话切换不会把旧会话计数清零。
      // Map 上限防止长时间运行积累；被淘汰的会话下次再调用会重新获得预算。
      if (this.memoryExtractionCallsBySession.size >= 500
        && !this.memoryExtractionCallsBySession.has(sessionKey)) {
        const oldest = this.memoryExtractionCallsBySession.keys().next().value;
        if (oldest !== undefined) this.memoryExtractionCallsBySession.delete(oldest);
      }
      this.memoryExtractionCallsBySession.set(sessionKey, calls + 1);
      const extractionModel = cfg.get<string>('memory.extractionModel', '').trim();
      try {
        const stream = provider.createMessage({
          messages: [{ role: 'user', content: prompt }],
          maxTokens,
          temperature: 0,
          toolChoice: 'none',
          thinking: 'off',
          ...(extractionModel ? { modelOverride: extractionModel } : {}),
        });
        let text = '';
        for await (const event of stream) {
          if (event.type === 'stream_restart') {
            // M6-6 · N-01：同轮重试 → 此前交付的提炼文本作废
            text = '';
            continue;
          }
          if (event.type === 'text_delta') {
            text += event.text;
          }
          if (event.type === 'error' || event.type === 'done') break;
        }
        return text;
      } catch (e) {
        log.warn({ err: String(e) }, 'memory extractor: LLM call failed');
        return '';
      }
    };
    const builtin = new BuiltinMemoryProvider(
      { workspaceRoot, embedder: this.getCachedEmbedder() },
      { extractor },
    );
    this.memoryManager = new MemoryManager({ builtin });
    // M4 · 后台预取引擎：下次 send 结束后 queuePrefetch，下次 buildSystemPrompt 时 consumeHit
    this.prefetchEngine = new PrefetchEngine(() => {
      return this.memoryManager!.list().catch(() => []);
    }, this.getCachedEmbedder());
    return this.memoryManager;
  }

  /**
   * 返回已缓存的 embedder（可能为 undefined）。
   * 不同于 buildEmbedderAsync（主动构造），只返回缓存实例。
   */
  private getCachedEmbedder(): Embedder | undefined {
    return this._embedderCache;
  }

  /** 懒加载 / 初始化 RuleLoader（支持 global + workspace 两源；任一存在即创建） */
  private getRuleLoader(): RuleLoader | undefined {
    if (this.ruleLoader) return this.ruleLoader;
    const workspaceRoot = getPrimaryRootPath();
    // 即使没打开工作区，也允许加载 global 规则（~/.devseeker/rules/）
    this.ruleLoader = new RuleLoader({ workspaceRoot });
    return this.ruleLoader;
  }

  /**
   * 推送 `/` 菜单可用的技能列表。
   *
   * 之前只推静态 registry，导致 create_skill 产出的自定义技能（工作区/全局）
   * 即使已经能被 `skill` 工具调用，也不会出现在菜单里。
   */
  private async pushSkillList(): Promise<void> {
    type Item = {
      name: string;
      description: string;
      argsTemplate?: string;
      category: 'workflow' | 'code' | 'review' | 'test' | 'deploy' | 'other';
      usageCount?: number;
    };
    const byName = new Map<string, Item>();
    try {
      const { listSkills } = require('../skills/registry');
      for (const s of listSkills() as Array<Record<string, unknown>>) {
        byName.set(String(s.name), {
          name: String(s.name),
          description: String(s.description ?? ''),
          argsTemplate: s.argsTemplate as string | undefined,
          category: ((s.category ?? 'other') as Item['category']),
          usageCount: s.usageCount as number | undefined,
        });
      }
    } catch {
      /* registry 不可用时仍可返回 loader 的技能 */
    }
    try {
      const loader = this.getSkillLoader();
      if (loader) {
        const { skills } = await loader.load();
        for (const s of skills) {
          const prev = byName.get(s.name);
          byName.set(s.name, {
            name: s.name,
            description: s.description || prev?.description || '',
            argsTemplate: s.argumentsHint ?? prev?.argsTemplate,
            category: prev?.category ?? 'other',
            ...(prev?.usageCount !== undefined ? { usageCount: prev.usageCount } : {}),
          });
        }
      }
    } catch {
      /* 读取失败不阻断菜单 */
    }
    this.post({ type: 'skill_list', skills: Array.from(byName.values()) });
  }

  /** 懒加载 / 初始化 SkillLoader */
  private getSkillLoader(): SkillLoader | undefined {
    if (this.skillLoader) return this.skillLoader;
    const workspaceRoot = getPrimaryRootPath();
    // W8.7：即使未打开工作区也注入内置种子 skill；
    // v2.8.1：用户级（~/.devseeker/skills，或 skills.globalDir 覆盖值）跨工作区共享，工作区同名覆盖，内置最低。
    this.skillLoader = new SkillLoader({
      workspaceRoot,
      globalSkillsDir: this.globalSkillsRoot(),
      builtinSkills: BUILTIN_SKILLS,
    });
    return this.skillLoader;
  }

  /**
   * 用户级 skills 目录（本机所有工作区共享）。
   *
   * 默认 `~/.devseeker/skills`，与全局规则 `~/.devseeker/rules` 同一约定；
   * 不放安装目录：打包后只读，且扩展升级会整目录替换。
   * 关闭 `devSeeker.skills.enableGlobal` 时返回 undefined（只加载工作区 + 内置）。
   */
  private globalSkillsRoot(): string | undefined {
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    if (!cfg.get<boolean>('skills.enableGlobal', true)) return undefined;
    return resolveGlobalSkillsDir(cfg.get<string>('skills.globalDir'));
  }

  /** Phase · 用户级 skills 目录可能在 workspace 之外，单独挂 FileSystemWatcher 做热失效（外部编辑器/文件管理器改动）。 */
  private refreshGlobalSkillsWatcher(): void {
    this.globalSkillsWatcher?.dispose();
    this.globalSkillsWatcher = undefined;
    const dir = this.globalSkillsRoot();
    if (!dir) return;
    try {
      const RelativePatternCtor = (vscode as unknown as {
        RelativePattern?: new (base: unknown, pattern: string) => unknown;
      }).RelativePattern;
      const createWatcher = (vscode.workspace as unknown as {
        createFileSystemWatcher?: (pattern: unknown) => {
          onDidCreate?: (cb: (uri: { fsPath?: string }) => void) => { dispose(): void };
          onDidChange?: (cb: (uri: { fsPath?: string }) => void) => { dispose(): void };
          onDidDelete?: (cb: (uri: { fsPath?: string }) => void) => { dispose(): void };
          dispose(): void;
        };
      }).createFileSystemWatcher;
      if (typeof RelativePatternCtor !== 'function' || typeof createWatcher !== 'function') return;
      const watcher = createWatcher.call(
        vscode.workspace,
        new RelativePatternCtor(dir, '**/*.{md,mdx}'),
      );
      const onSkillChanged = (uri: { fsPath?: string }): void => {
        if (!uri?.fsPath || !this.isSkillFile(uri.fsPath)) return;
        this.skillLoader?.invalidate();
        void this.pushSkillList();
      };
      const subs: Array<{ dispose(): void }> = [watcher];
      const d1 = watcher.onDidCreate?.(onSkillChanged);
      if (d1) subs.push(d1);
      const d2 = watcher.onDidChange?.(onSkillChanged);
      if (d2) subs.push(d2);
      const d3 = watcher.onDidDelete?.(onSkillChanged);
      if (d3) subs.push(d3);
      this.globalSkillsWatcher = {
        dispose: () => {
          for (const s of subs) {
            try { s.dispose(); } catch { /* ignore */ }
          }
        },
      };
    } catch (e) {
      log.debug({ err: String(e), dir }, 'global skills watcher unavailable');
    }
  }

  /**
   * 是否为 skill 定义文件（`.md` / `.mdx`），覆盖两处来源：
   * 1. 工作区 `.devseeker/skills/` 下；
   * 2. 用户级 skills 根目录（`globalSkillsRoot()` 解析后的绝对路径）下——可能在工作区之外。
   * 用于保存监听的热失效：用户级 skill 与工作区相对路径无交集，必须按绝对路径判定。
   */
  private isSkillFile(fsPath: string): boolean {
    return isSkillFilePath(fsPath, {
      workspaceRoot: getPrimaryRootPath(),
      globalSkillsDir: this.globalSkillsRoot(),
    });
  }

  /** W14.4 · 懒加载 / 初始化 AgentLoader（自定义 agents） */
  private getAgentLoader(): AgentLoader | undefined {
    if (this.agentLoader) return this.agentLoader;
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) return undefined;
    this.agentLoader = new AgentLoader({ workspaceRoot });
    return this.agentLoader;
  }

  /**
   * W14.4 · 合成 SubagentRegistry（内置 + 用户自定义）。
   * 异步：首次调用会 load `.devseeker/agents/`；AgentTool 在 execute 中 await。
   * 无工作区 / 加载失败 → 返回 undefined，AgentTool 自行降级到内置 registry。
   */
  private async getSubagentRegistry(): Promise<ReturnType<typeof createSubagentRegistry> | undefined> {
    const loader = this.getAgentLoader();
    if (!loader) return undefined;
    try {
      await loader.load();
    } catch (e) {
      log.warn({ err: String(e) }, 'AgentLoader.load failed');
    }
    // v2.7.1 · 团队成员的**工具集由代码拥有**，不跟随磁盘上的 AGENT.md：
    // 升级后旧团队的文件仍是旧工具列表（例如没有 bash），会让成员继续空转。
    // 这里对 `team*-expertN` 统一覆盖为当前 MEMBER_AGENT_TOOLS / 无固定轮次预算，
    // 保证「升级即生效」，不需要用户重新批准方案。
    const customs = loader.list().map((d) => {
      if (!/^team[a-z0-9]+-expert\d+$/i.test(d.type)) return d;
      return {
        ...d,
        allowedTools: new Set(MEMBER_AGENT_TOOLS),
        maxTurns: MEMBER_AGENT_UNBOUNDED_TURNS,
      };
    });
    return createSubagentRegistry(customs);
  }

  /**
   * 懒加载 / 初始化 HookManager；读取 `.devseeker/hooks.json`（若存在）。
   * 加载失败（配置非法）以 toast 报警但不中断任务。
   */
  private async getHookManager(): Promise<HookManager | undefined> {
    if (this.hookManager) return this.hookManager;
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) return undefined;
    const mgr = createDefaultManager({ workspaceRoot });
    if ((vscode.workspace as unknown as { isTrusted?: boolean }).isTrusted === false) {
      // 工作区 hooks.json 可执行任意命令：未信任工作区不加载工作区配置
      log.warn('workspace is untrusted; skip workspace .devseeker/hooks.json');
      this.hookManager = mgr;
      return mgr;
    }
    try {
      const result = await loadHookConfig(workspaceRoot);
      if (result.error) {
        void vscode.window.showWarningMessage(
          `[DevSeeker] .devseeker/hooks.json 解析失败：${result.error}`,
        );
      } else if (result.config) {
        mgr.setConfig(result.config);
        log.info({ hooks: result.config.hooks.length }, 'hook config loaded');
      }
    } catch (e) {
      log.warn({ err: String(e) }, 'loadHookConfig failed');
    }
    this.hookManager = mgr;
    return mgr;
  }

  /**
   * W11.3 · 外部 listHooks 接口（供 `DevSeeker: Show Hooks` 命令使用）
   * 返回当前已加载的 hook spec 列表。若未初始化则触发一次加载。
   */
  async listLoadedHooks(): Promise<HookSpec[]> {
    const mgr = await this.getHookManager();
    if (!mgr) return [];
    return mgr.list();
  }

  /**
   * B-P3-6 · 导出指定会话（或当前会话）为 md / json 字符串。
   * 当 sessionId 省略时导出 currentSession；找不到时返回 undefined。
   * 实际写盘由 extension.ts 的 `devSeeker.session.export` 命令负责。
   */
  exportSessionContent(
    format: 'md' | 'json',
    sessionId?: string,
  ): { content: string; session: StoredSession } | undefined {
    const id = sessionId ?? this.currentSession?.id;
    if (!id) return undefined;
    const session = this.sessionStore.getSession(id);
    if (!session) return undefined;
    const content = this.sessionStore.exportSession(id, format);
    if (content === undefined) return undefined;
    return { content, session };
  }

  /** B-P3-6 · 列出全部会话摘要（供命令面板 pick 使用） */
  listSessionSummaries(): SessionSummary[] {
    return this.sessionStore.listSessions().map((s) => ({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: s.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length,
    }));
  }

  /**
   * B-P1-10 · 外部命令（如「右键 Ask」）追加一段选区片段到待注入队列，
   * 同时将同等片段作为草稿预填到 Composer（供用户可见确认）。
   * 次次请求的 buildSystemPrompt 会自动将队列注入 L3 的 `<selected_codes>` 块。
   */
  pushSelectedCode(
    input: { filePath: string; startLine: number; endLine: number; text: string },
    opts?: { switchToAsk?: boolean; prefillDraft?: boolean },
  ): void {
    this.pendingSelectedCodes.push({ ...input });
    if (opts?.switchToAsk) {
      this.handleSetModeFromUser('ask');
    }
    if (opts?.prefillDraft !== false) {
      const loc =
        input.startLine === input.endLine
          ? `${input.filePath}:${input.startLine}`
          : `${input.filePath}:${input.startLine}-${input.endLine}`;
      this.prefillInput(`请基于选区片段回答（${loc}）：\n\n`);
    }
    try {
      this.panel.reveal(undefined, true);
    } catch {
      /* panel already disposed */
    }
  }

  /** B-P1-10 · 清空待注入的 selected_codes（服务于"寄出后一次性"语义，供测试 / 手动重置） */
  clearPendingSelectedCodes(): void {
    this.pendingSelectedCodes = [];
  }
  
  /** W15.4c · 设置下次 send 时应用 Inline Edit 约束（一次性消费） */
  setPendingInlineEdit(value: boolean): void {
    this.pendingInlineEdit = value;
  }
  
  /** W15.4c · 消费 pendingInlineEdit 标记（读后清零） */
  private consumePendingInlineEdit(): boolean {
    const val = this.pendingInlineEdit;
    this.pendingInlineEdit = false;
    return val;
  }
  
  /** W15.4b · 获取或懒初始化 InlineEditHistory */
  private getInlineEditHistory(): InlineEditHistory {
    if (!this.inlineEditHistory) {
      this.inlineEditHistory = new InlineEditHistory(this.context.globalState);
    }
    return this.inlineEditHistory;
  }
  
  /** W15.4b · 记录一次 Inline Edit 操作到历史 */
  recordInlineEditHistory(filePath: string, startLine: number, endLine: number, snippet: string): void {
    const hist = this.getInlineEditHistory();
    void hist.record({
      filePath,
      startLine,
      endLine,
      snippetPreview: snippet.slice(0, 500),
    });
  }

  /** B-P1-11 · 设置下次 System Prompt 注入的 git 上下文块（已格式化的文本） */
  setPendingGitContext(block: string | undefined): void {
    this.pendingGitContext = block;
  }

  /**
   * W12.1 · Inline Edit 基线：从 extension 侧向 webview 推送一段草稿，
   * Composer 收到后会拼接到 textarea 末尾（已有内容就用空行隔开）。
   * 面板未打开时由调用方负责先 `createOrShow()` 再调用本函数。
   */
  prefillInput(text: string, opts?: { isInlineEdit?: boolean }): void {
    if (!text) return;
    this.prefillNonceSeq += 1;
    this.post({
      type: 'prefill_input',
      text,
      nonce: this.prefillNonceSeq,
      ...(opts?.isInlineEdit ? { isInlineEdit: true } : {}),
    });
    // 确保面板可见，带入焦点
    try {
      this.panel.reveal(undefined, true);
    } catch {
      // 面板已 dispose 的 fallback，忽略
    }
  }

  /**
   * 懒加载 / 初始化 CheckpointCoordinator。
   * 未打开工作区时返回 undefined（禁用 checkpoint 能力）。
   */
  private getCheckpointCoordinator(): CheckpointCoordinator | undefined {
    if (this.checkpointCoordinator) return this.checkpointCoordinator;
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) return undefined;
    // v1.9.0: 使用 SQLite 存储（自动从 JSON 迁移）
    const store = new SqliteCheckpointStore({ workspaceRoot });
    this.checkpointCoordinator = new CheckpointCoordinator({ store, workspaceRoot });
    return this.checkpointCoordinator;
  }

  /**
   * 通用审批门（DESIGN §M9.5.1 v1.8.0）。
   * 向 Webview 发送内联审批卡片，用户在聊天流中直接点击按钮决策。
   * 不设超时，用户不点击就一直等待。
   */
  private approvalGate: ToolApprovalGate = async ({ tool, args, ctx, reason, command, commandSafety, allowRemember }) => {
    // 会话内已记住 → 跳过审批。
    // 键必须含 operation：否则放行 `browser{operation:'snapshot'}` 会把同一工具的
    // `evaluate`/`navigate` 一并放行（R20）。单用途工具的键保持原样。
    const memoryKey = approvalMemoryKey(tool.name, args, ctx.agentId);
    if (this.approvedExternalTools.has(memoryKey)) return { approved: true };

    // 任务已被中止 → 不弹卡片，直接拒绝
    if (ctx.signal.aborted) return { approved: false };

    // 参数预览（截断，避免卡片过长）
    let argsPreview = '';
    try {
      argsPreview = JSON.stringify(args);
    } catch {
      argsPreview = String(args);
    }
    if (argsPreview.length > 300) argsPreview = argsPreview.slice(0, 300) + '…';

    // 生成 requestId
    const requestId = `approval_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    // 命令风险级别（影响 UI 默认按钮和风险图标）
    const riskLevel = commandSafety === 'safe' ? 'safe' : commandSafety === 'risky' ? 'risky' : undefined;

    // M7-5 · 交接门：git push / vsce / publish / deploy 类命令 → 审批卡片内先展示
    // 本地密钥扫描结果（只读、不上传、失败不阻塞——unavailable ≠ clean 由文案明示）
    let securityFindings: string[] | undefined;
    const handoff = tool.name === 'bash' || tool.name === 'run_in_terminal' ? matchHandoffCommand(command) : undefined;
    if (handoff) {
      securityFindings = await this.scanStagedForHandoff(ctx);
    }

    // 构建 payload 并发送到 Webview（带 toolCallId 关联到已有的 ToolCard）
    const payload: ApprovalRequestPayload = {
      requestId,
      toolCallId: ctx.toolCallId,
      toolName: tool.name,
      // MM-3 · 按参数求级别：聚合工具的 snapshot 是 read_only，evaluate 是 external。
      // 若直接用 tool.safetyLevel（最严的 external），卡片会把只读操作也标成高风险。
      safetyLevel: effectiveSafetyLevel(tool, args),
      riskLevel,
      reason,
      command,
      argsPreview,
      allowRemember,
      ...(securityFindings ? { securityFindings } : {}),
    };
    this.post({ type: 'approval_request', payload });

    // 等待用户在 Webview 中点击（Stop 时由 signal 解除挂起）
    return new Promise<{ approved: boolean; remember?: boolean }>((resolve) => {
      const onAbort = () => {
        const entry = this.approvalPending.get(requestId);
        if (!entry) return;
        this.approvalPending.delete(requestId);
        resolve({ approved: false });
      };
      this.approvalPending.set(requestId, {
        resolve,
        toolName: tool.name,
        memoryKey,
        command: command ?? undefined,
        cwd: (args as Record<string, unknown>)?.cwd as string | undefined,
        onAbort,
        signal: ctx.signal,
        payload,
      });
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  /**
   * M7-5 · 交接门前置扫描：对 staged diff 做本地密钥扫描，返回给审批卡片展示的
   * findings 文案行（已掩码）。任何失败都不阻塞审批——如实返回 "unavailable" 行，
   * 绝不伪装成 "clean"。
   */
  private async scanStagedForHandoff(ctx: { workspaceRoot: string | undefined; signal: AbortSignal }): Promise<string[]> {
    if (!ctx.workspaceRoot) return ['⚠ 安全预扫描 unavailable：未打开工作区（不等同于无问题）'];
    try {
      const res = await defaultGitRunner(['diff', '--cached', '--unified=0'], {
        cwd: ctx.workspaceRoot,
        signal: ctx.signal,
        timeoutMs: 8_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (res.code !== 0 && !res.stdout) {
        return [`⚠ 安全预扫描 unavailable：git diff --cached 失败（不等同于无问题）`];
      }
      const findings = scanDiff(res.stdout);
      if (findings.length === 0) return ['✓ staged 密钥扫描：0 findings（本地执行，未上传任何内容）'];
      return findings.map((f) => `⚠ ${f.severity} · ${f.kind} @ ${f.file}${f.line > 0 ? `#L${f.line}` : ''} → ${f.excerpt}`);
    } catch {
      return ['⚠ 安全预扫描 unavailable：扫描异常（不等同于无问题）'];
    }
  }

  /**
   * 用户终端（终端运行）管理已移至 VscodeTerminalManager.runCommandOnUserTerminal。
   * 删除 sendToUserTerminal 方法，所有终端执行统一走 BashTool → VscodeTerminalManager。
   *
   * 构造动态 System Prompt（W3.6 · DESIGN §M3.6 Cache Priority Ordering）：
   *
   * 采集数据 → 委托 `PromptBuilder.build()` 按四层稳定区拼接：
   *   L0 identity & protocol（永不变）
   *   L1 mode + skills（mode 切换 / skill 文件变动时变）
   *   L2 rules + model_decision + memory_overview（rule/memory 变动时变）
   *   L3 attachments（预留）
   *
   * 此层次让 Prompt Cache 在 mode 不变时基本命中 L0+L1；rule 变动仅破坏 L2+。
   */
  private async buildSystemPrompt(
    options: { hasVision?: boolean; userQuery?: string; retrievalQuery?: string; modelId?: string; providerType?: string } = {},
  ): Promise<string> {
    const loader = this.getRuleLoader();
    const skillLoader = this.getSkillLoader();
    const memManager = this.getMemoryManager();
    // M4-A1 · 检索查询：优先用“近轮融合”的检索查询，缺省退回当前轮原文（D4 修复）
    const retrievalQuery = options.retrievalQuery ?? options.userQuery;

    // ── 规则：load + select（activeFile / recentFiles 驱动 glob 命中） ──
    let allRules: Rule[] = [];
    let selectedRules: Rule[] = [];
    if (loader) {
      try {
        await loader.load();
        allRules = loader.list();
        const activeFile = vscode.window.activeTextEditor
          ? vscode.workspace.asRelativePath(vscode.window.activeTextEditor.document.uri, false)
          : undefined;
        const recentFiles = vscode.workspace.textDocuments
          .filter((d) => d.uri.scheme === 'file')
          .slice(0, 20)
          .map((d) => vscode.workspace.asRelativePath(d.uri, false));
        if (allRules.length > 0) {
          selectedRules = selectForPrompt(allRules, {
            ...(activeFile !== undefined ? { activeFile } : {}),
            recentFiles,
          });
        }
        // M4-A2 · monorepo 就近 AGENTS.md：活动文件的最近祖先 AGENTS.md 一并注入（根 AGENTS.md 已在 load() 中）
        if (activeFile) {
          const nestedAgents = await loader.getAgentsMdForFile(activeFile);
          if (nestedAgents.length > 0) {
            selectedRules = [...selectedRules, ...nestedAgents];
          }
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'buildSystemPrompt(rules) failed; continue');
      }
    }

    // ── 技能 ──
    let skills: Skill[] = [];
    if (skillLoader) {
      try {
        await skillLoader.load();
        skills = skillLoader.list();
      } catch (e) {
        log.warn({ err: String(e) }, 'buildSystemPrompt(skills) failed; continue');
      }
    }

    // ── 记忆（Phase 5 Phase D M2 · 冻结快照） ──
    let memoryOverview: string | undefined;
    let taskContext: string | undefined;
    if (memManager) {
      try {
        // 冻结快照：会话启动时构建；记忆发生变更（自动提炼/update_memory/命中统计）时
        // 在下一轮重建，否则 superseded/decay 排序与新记忆永远不会进入 L0。
        if (!this.frozenMemorySnapshot || this.memoriesDirtyAfterSync) {
          this.frozenMemorySnapshot = await buildFrozenSnapshot(memManager);
          this.memoriesDirtyAfterSync = false;
        }
        memoryOverview = this.frozenMemorySnapshot.systemPromptBlock;
        // taskContext 由当前快照每轮重建（旧实现只在首次构建赋值，第二轮起消失）
        taskContext = renderTaskContextSection(this.frozenMemorySnapshot.memories);
      } catch (e) {
        log.warn({ err: String(e) }, 'buildSystemPrompt(memory_overview) failed; continue');
        // 回退：全量注入
        try {
          const memories = await memManager.list();
          memoryOverview = `<memory_overview>\n${memories.map((m: MemoryRecord) => `- [${m.category}] ${m.title}: ${(m.content || '').slice(0, 200)}`).join('\n')}\n</memory_overview>`;
          taskContext = renderTaskContextSection(memories);
        } catch {}
      }
    }

    // B-P1-11 · 自动采集 git 上下文（branch / 最近 commits / staged stat / status），
    // pending 优先（外部命令明确设置时覆盖默认采集）。
    const workspaceRoot2 = getPrimaryRootPath();
    let gitContext: string | undefined = this.pendingGitContext;
    if (gitContext === undefined && workspaceRoot2) {
      try {
        gitContext = await buildGitContextBlock({ cwd: workspaceRoot2 });
      } catch (e) {
        log.warn({ err: String(e) }, 'buildSystemPrompt(gitContext) failed; continue');
      }
    }

    // T7 · Debug 上下文自动采集（P0-3：诊断块 debug 模式每轮保留，扩展块仅命中轮预注入）
    let debugContext: string | undefined;
    const isDebugModeNow = this.modeManager.getCurrent() === 'debug';
    const collectExtendedDebug = this.debugCollectPending;
    if (collectExtendedDebug) {
      // 增量策略：只在“本轮用户输入含 debug 信号”时采集一次，消费后立即清除
      this.debugCollectPending = false;
    }
    if (isDebugModeNow || collectExtendedDebug) {
      // P1-4 · 注入证据分档：L1/L2 提示 SKIP REPRODUCE，L3 走完整流程
      const tierHints: Record<DebugTier, string> = {
        L1: 'compile/type errors with IDE diagnostics — SKIP REPRODUCE: locate the error, fix it, then verify',
        L2: 'runtime error, stack trace already available — SKIP REPRODUCE: evidence is sufficient, locate & fix, then verify',
        L3: 'vague description without stack/diagnostics — follow the full 6-step flow (REPRODUCE first)',
      };
      // P1-4 · 档位仅在“最近一轮探测命中且当前处于 debug 模式”时注入一次，消费即失效：
      // 避免 debug 会话内跨任务复用旧档位，误导 LLM 跳过 REPRODUCE
      const tierFresh = isDebugModeNow && this.debugTier && this.debugTierFresh;
      const blocks: string[] = tierFresh
        ? [`<debug_tier>${this.debugTier!} — ${tierHints[this.debugTier!]}</debug_tier>`]
        : [];
      if (tierFresh) this.debugTierFresh = false;
      try {
        const bridge = this.getProblemsBridge();
        if (bridge) {
          const diagnostics = await bridge.getDiagnostics({ minSeverity: 'error' });
          if (diagnostics.length > 0) {
            const lines = ['<debug_context>', 'Current diagnostics:'];
            for (const d of diagnostics.slice(0, 10)) {
              lines.push(`- [${d.severity}] ${d.filePath}:${d.line} [${d.source || 'unknown'}] ${d.message}`);
            }
            lines.push('</debug_context>');
            blocks.push(lines.join('\n'));
          }
          // P0-3 · 命中轮附带 warning 级诊断（上限 10 条）
          if (collectExtendedDebug) {
            const all = await bridge.getDiagnostics({ minSeverity: 'warning' });
            const warnings = all.filter((d) => d.severity === 'warning').slice(0, 10);
            if (warnings.length > 0) {
              const wlines = ['<debug_warnings>', 'Current warnings:'];
              for (const d of warnings) {
                wlines.push(`- ${d.filePath}:${d.line} [${d.source || 'unknown'}] ${d.message}`);
              }
              wlines.push('</debug_warnings>');
              blocks.push(wlines.join('\n'));
            }
          }
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'buildSystemPrompt(debugContext) failed; continue');
      }
      // P0-3 · 扩展块（仅命中轮）：活跃文件 ±30 行 / 最近 git diff / 终端尾部，均限额
      if (collectExtendedDebug) {
        try {
          const activeFile = collectActiveFileContext();
          if (activeFile) blocks.push(activeFile);
          if (workspaceRoot2) {
            const diff = await collectRecentGitDiff(workspaceRoot2);
            if (diff) blocks.push(diff);
          }
          const termTail = collectTerminalTail(this.terminalManager);
          if (termTail) blocks.push(termTail);
        } catch (e) {
          log.warn({ err: String(e) }, 'buildSystemPrompt(debugExtendedContext) failed; continue');
        }
      }
      debugContext = blocks.length > 0 ? blocks.join('\n') : undefined;
    }

    // B-P1-13 · M10.1 框架自动注入 4 块（current_open_file / open_tabs /
    //   workspace_tree / git_status / git_diff_staged）
    // 首轮判定提升到函数级：workspace_tree 注入（!isFirstTurn 跳过）与
    // T3 记忆树骨架直建（isFirstTurn || debug）都需要它，且后者在块外
    const isFirstTurn = !this.context.workspaceState.get<boolean>(HAS_EMITTED_WORKSPACE_TREE_KEY, false);
    let frameworkContext: string | undefined;
    if (workspaceRoot2) {
      try {
        frameworkContext = await buildFrameworkContext({
          mode: this.modeManager.getCurrent(),
          isFirstTurn,
          workspaceRoot: workspaceRoot2,
          getActiveFile: () => {
            const ed = vscode.window.activeTextEditor;
            return ed ? vscode.workspace.asRelativePath(ed.document.uri, false) : undefined;
          },
          getOpenTabs: (): readonly OpenTabInfo[] => {
            const tabs: OpenTabInfo[] = [];
            const activeUri = vscode.window.activeTextEditor?.document.uri.fsPath;
            for (const group of vscode.window.tabGroups.all) {
              for (const tab of group.tabs) {
                const input = tab.input as { uri?: vscode.Uri } | undefined;
                const uri = input?.uri;
                if (!uri || uri.scheme !== 'file') continue;
                const rel = vscode.workspace.asRelativePath(uri, false);
                const info: OpenTabInfo = { path: rel };
                if (uri.fsPath === activeUri) info.active = true;
                if (tab.isDirty) info.dirty = true;
                tabs.push(info);
              }
            }
            return tabs;
          },
          getWorkspaceTree: async () => {
            if (!isFirstTurn) return undefined;
            const files = await vscode.workspace.findFiles(
              '**/*',
              '{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/out/**,**/.next/**,**/.turbo/**,**/coverage/**}',
              500,
            );
            return files.map((f) => vscode.workspace.asRelativePath(f, false)).join('\n');
          },
          getGitStatus: async () => {
            const r = await defaultGitCtxRunner(['status', '--porcelain=v1'], {
              cwd: workspaceRoot2,
              timeoutMs: 2000,
              maxBuffer: 256 * 1024,
            });
            return r.code === 0 ? r.stdout : undefined;
          },
          getGitDiffStaged: async () => {
            const r = await defaultGitCtxRunner(['diff', '--cached', '--stat'], {
              cwd: workspaceRoot2,
              timeoutMs: 2000,
              maxBuffer: 256 * 1024,
            });
            return r.code === 0 ? r.stdout : undefined;
          },
        });
        if (isFirstTurn && frameworkContext && frameworkContext.length > 0) {
          await this.context.workspaceState.update(HAS_EMITTED_WORKSPACE_TREE_KEY, true);
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'buildSystemPrompt(frameworkContext) failed; continue');
      }
    }

    // M4 · 消费预取结果（下一轮 user 输入命中上一轮的预取）：
    // 普通命中 → prefetchBlock；T3 记忆树骨架 → memoryTreeBlock（互斥消费同一条目）
    let prefetchBlock: string | undefined;
    let memoryTreeBlock: string | undefined;
    if (this.prefetchEngine && retrievalQuery) {
      const hit = this.prefetchEngine.consumeHit(retrievalQuery);
      if (hit) prefetchBlock = hit;
      const treeHit = this.prefetchEngine.consumeTreeHit(retrievalQuery);
      if (treeHit) memoryTreeBlock = treeHit;
    }

    // 冻结快照：传给 PromptBuilder 的是治理后的快照记录（已过滤 superseded 并按 decay 排序）。
    let snapshotMemories = this.frozenMemorySnapshot?.memories ?? [];

    // T3 · 会话首轮 / debug 模式直建任务相关记忆树骨架（无上一轮可预取时兜底；
    // 命中即跳过 —— 避免与 prefetch 产线重复注入）。
    // 注意不用 isFirstTurn（workspace tree 的发射标志）：单文件场景无 workspace
    // 文件夹时该标志恒 true，会导致每轮重复注入相同骨架；改由会话级内存标志控制
    if (!memoryTreeBlock && retrievalQuery) {
      const debugMode = this.modeManager.getCurrent() === 'debug';
      if (debugMode || !this.memoryTreeEmittedThisSession) {
        try {
          memoryTreeBlock = buildMemoryTreeBlock(snapshotMemories, retrievalQuery, {
            maxTitles: 6,
          });
        } catch {
          // 树骨架构建失败静默（不阻断主流程）
        }
        // 尝试过即记一次（debug 轮的尝试不影响普通轮语义）
        if (!debugMode) this.memoryTreeEmittedThisSession = true;
      }
    }

    // Repo Map · 代码骨架注入（骨架先行）：图索引就绪（size>0）时渲染 <repo_map>。
    // 每 send 注入（不设首轮标志——system prompt 每 send 重建，一次性标志会让骨架
    // 在多轮对话中丢失）；触发懒初始化但不阻塞本轮：图未就绪/空图/异常一律零注入。
    let repoMapBlock: string | undefined;
    if (workspaceRoot2) {
      try {
        void this.getGraphIndex().catch(() => {});
        const gIdx = this.graphIndex;
        if (gIdx && gIdx.size() > 0) {
          const repoMap = buildRepoMap(gIdx);
          if (repoMap.text) repoMapBlock = repoMap.text;
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'buildSystemPrompt(repoMap) failed; continue');
      }
    }

    // T1 · 代码检索提示注入：userQuery 存在且融合搜索就绪 → 自动检索 top-6 并前置到
    // system prompt（降低 agent 探索轮次）。超时护栏：e5-small query 向量化有冷启动
    // 延迟，超时/未就绪/异常只跳过本轮注入，绝不拖慢主流程（与 debugContext 同款软失败）。
    // M2：1s → 3s。实测 1s 在冷启动/大仓库下命中率过低（`fusion.search` 被跳过 → 模型盲搜），
    // 3s 配合 `warmupFusionOnce()` 才能让提示真正送达；仍远低于一轮 LLM 调用耗时。
    let codeHintsBlock: string | undefined;
    let knowledgeHintsBlock: string | undefined;
    // M5-U3 · 计划常驻：todos → `<task_plan>`（空计划零开销，不注入）
    const taskPlanBlock = buildTaskPlanBlock(this.getTodos());
    if (retrievalQuery && workspaceRoot2 && !this.codeHintsCooldown.isCoolingDown()) {
      try {
        const fusion = this.fusionSearcher;
        if (fusion && fusion.getReadySourceCount() > 0) {
          const fused = await withTimeout(fusion.search(retrievalQuery, 6), 3000);
          this.codeHintsCooldown.recordSuccess();
          if (fused.hits.length > 0) {
            const filled = await this.fillHintTexts(fused.hits, workspaceRoot2);
            codeHintsBlock = buildCodeHintsBlock(retrievalQuery, filled);
            // M5-U2 · 检索二跳：命中即展开一跳邻域（调用者/被调者/上下游模块）。
            // 只在本轮已就绪的图索引上做（不主动触发全库构建），异常一律降级为无扩展。
            if (this.graphIndex && filled.length > 0) {
              const seeds = filled.slice(0, 4).map((h) => ({ filePath: h.filePath, text: h.text }));
              const exclude = new Set(filled.map((h) => `${h.filePath}:${h.startLine}`));
              const related = formatExpansionBlock(expandHits(seeds, this.graphIndex, {}, exclude));
              if (related) codeHintsBlock = `${codeHintsBlock}\n\n${related}`;
            }
            // M5-O1 · 观测：检索提示真实送达（>0 才说明预取链路健康）
            if (this.taskLoop) this.taskLoop.noteCodeHintsHit();
            else this.pendingCodeHintsHits++;
          }
        }
      } catch (e) {
        const isTimeout = /timeout after/i.test(String(e));
        const cooldownMs = this.codeHintsCooldown.recordFailure(isTimeout);
        log.warn(
          { err: String(e), cooldownMs },
          'buildSystemPrompt(codeHints) failed; cooling down',
        );
      }

      // T2 · 知识库提示注入：首轮 / debug 模式直建，尝试过即置位（debug 轮不影响普通轮）
      try {
        const debugMode = this.modeManager.getCurrent() === 'debug';
        if (debugMode || !this.knowledgeHintsEmittedThisSession) {
          const kIdx = await this.getKnowledgeIndex();
          if (kIdx && kIdx.size() > 0) {
            const khits = await kIdx.search(retrievalQuery, 3);
            if (khits.length > 0) {
              // BM25 索引自带原文 text，不读盘（text 为空条由块构建器过滤）
              const filled: HintHit[] = khits.map((h) => ({
                filePath: h.filePath,
                startLine: h.startLine,
                endLine: h.endLine,
                score: h.score,
                text: h.text ?? '',
              }));
              knowledgeHintsBlock = buildKnowledgeHintsBlock(retrievalQuery, filled);
            }
          }
          if (!debugMode) this.knowledgeHintsEmittedThisSession = true;
        }
      } catch (e) {
        // 知识库目录未创建属预期状态（INDEX.KB.EMPTY）：静默跳过（目录创建后自然恢复），
        // 不再逐轮 warn（线上曾 17 轮刷 17 条）
        if ((e as { code?: string })?.code !== ErrorCodes.KNOWLEDGE_BASE_EMPTY) {
          log.warn({ err: String(e) }, 'buildSystemPrompt(knowledgeHints) failed; continue');
        }
      }
    }

    // v2.8 · 与 toolFilter 同一判断：协作模式（qa 除外）下 Plan 可直接切回 agent。
    // 契约清单必须与实际可用工具一致，否则提示词会点名一个 schema 里没有的工具。
    const collabEnabledForPrompt = readCollabConfig().enabled;
    const collabModeForPrompt = collabEnabledForPrompt ? this.effectiveCollabMode() : undefined;
    const collabPlanReturnForPrompt =
      collabEnabledForPrompt && collabModeForPrompt !== 'qa';
    const teamLeaderNoEditForPrompt = collabEnabledForPrompt && collabModeForPrompt === 'team';

    // M2 · 工具契约清单：由真实 ToolRegistry schema 生成（单一事实源），
    // 注入 L1（随 mode / 工具档位变化），不再与 L0 手写清单形成双份真相。
    // 生成失败只影响提示质量，不阻断本轮。
    let toolContracts: string | undefined;
    try {
      const contractsMode = this.modeManager.getCurrent();
      const contractsProfile = vscode.workspace
        .getConfiguration('devSeeker')
        .get<ToolsetProfile>('tools.profile', 'core');
      const schemas = this.toolRegistry.toToolSchemas((tool) => {
        if (
          teamLeaderNoEditForPrompt &&
          (EDIT_TOOL_NAMES.has(tool.name.toLowerCase()) ||
            tool.name.toLowerCase() === 'group_create')
        ) {
          return false;
        }
        return (
          (isToolAllowedInMode(tool, contractsMode, contractsProfile, {
            collabPlanReturn: collabPlanReturnForPrompt,
            collabEnabled: collabEnabledForPrompt,
            collabMode: collabModeForPrompt,
          }) || (collabEnabledForPrompt && isCommTool(tool.name)))
          && this.isCommToolAllowed(tool.name)
        );
      });
      if (schemas.length > 0) toolContracts = buildToolContracts(schemas.map((s) => s.function));
    } catch (e) {
      log.warn({ err: String(e) }, 'buildSystemPrompt(toolContracts) failed; continue');
    }

    const { full } = PromptBuilder.build({
      mode: this.modeManager.getCurrent(),
      skills,
      selectedRules,
      allRules,
      memories: snapshotMemories,
      taskContext,
      modelId: options.modelId,
      ...(options.providerType ? { providerType: options.providerType } : {}),
      nickname: this.getNickname(),
      ...(toolContracts ? { toolContracts } : {}),
      planToAgentDirect: collabPlanReturnForPrompt,
      attachments: {
        // B-P3-1 · EnvironmentProbe → L3 注入 `<environment>` 块
        environment: buildEnvironmentBlock({
          ...(getPrimaryRootPath()
            ? { workspaceRoot: getPrimaryRootPath()! }
            : {}),
        }),
        // W13.3 · VLM OCR Policy（本次 turn 含图 → 注入；无图 → 零 token 成本）
        // 历史多轮会话含图但当前 turn 无图时不注入，恰好避开缓存击穿
        ...(options.hasVision
          ? { vlmOcrPolicy: buildVlmOcrBlock(true) }
          : {}),
        // M5-U3 · 计划常驻：每轮由 todos 生成，让长任务不漂目标
        ...(taskPlanBlock ? { taskPlan: taskPlanBlock } : {}),
        // B-P1-13 · M10.1 框架自动注入 4 块
        ...(frameworkContext && frameworkContext.length > 0
          ? { frameworkContext }
          : {}),
        // B-P1-10 · 选区右键「Ask」注入的 selected_codes
        ...(this.pendingSelectedCodes.length > 0
          ? { selectedCodes: this.pendingSelectedCodes }
          : {}),
        // B-P1-11 · git 上下文（优先 pending，其次自动采集）
        ...(gitContext
          ? { gitContext }
          : {}),
        // T7 · Debug 上下文（诊断信息/堆栈/错误日志）
        ...(debugContext
          ? { debugContext }
          : {}),
      },
    });

    // ── P1 补齐 · Spec 上下文注入 ──
    // 当 Spec 工作流激活时，将 spec XML + 阶段提示追加到 system prompt 末尾
    let result = full;

    // M4/T3 · 预取命中与记忆树骨架注入（修复 M4 预取结果从未进入上下文的接线缺失）：
    // 骨架 → 检索提示 → 记忆树 → 预取记忆 → spec（骨架先行定位，片段随后）
    if (repoMapBlock) result = result + '\n\n' + repoMapBlock;
    if (codeHintsBlock) result = result + '\n\n' + codeHintsBlock;
    if (knowledgeHintsBlock) result = result + '\n\n' + knowledgeHintsBlock;
    if (memoryTreeBlock) result = result + '\n\n' + memoryTreeBlock;
    if (prefetchBlock) result = result + '\n\n' + prefetchBlock;

    if (this.specState) {
      const specContext = await this.refreshSpecContext();
      if (specContext) {
        result = result + '\n\n' + specContext;
      }
    }

    // v2.1.8 · 团队阶段约束注入（FR-2.6 R4 / FR-2.7 R1）。
    // 之前 `REQUIREMENT_SYSTEM` 是死导出：团队建了、阶段有了，
    // 但模型从来没被告诉过「需求阶段只澄清需求、不提方案」。
    try {
      const sessionId = this.currentSession?.id ?? 'default';
      const activeTeam = this.teamStore?.list(sessionId)[0];
      const collabBlock = renderTeamPhaseSection({
        mode: this.effectiveCollabMode(),
        ...(activeTeam ? { phase: activeTeam.phase } : {}),
        maxSubAgents: readCollabConfig().maxSubAgents,
      });
      if (collabBlock) result = result + '\n\n' + collabBlock;
    } catch (e) {
      log.warn({ err: String(e) }, 'buildSystemPrompt(collabPhase) failed; continue');
    }

    return result;
  }

  /**
   * T1 · 读盘填充命中 text：索引原文 ≥80 字符直接复用；否则按行范围从磁盘读取
   * （与 search_codebase.executeFusion 同款策略；缺失/读失败给友好 fallback）。
   */
  private async fillHintTexts(
    hits: Array<{
      filePath: string;
      startLine: number;
      endLine: number;
      text?: string;
      score?: number;
      rrfScore?: number;
    }>,
    workspaceRoot: string,
  ): Promise<HintHit[]> {
    const out: HintHit[] = [];
    for (const h of hits) {
      let text = h.text ?? '';
      if (text.length <= 80) {
        text = await readHintText(path.join(workspaceRoot, h.filePath), h.startLine, h.endLine);
      }
      out.push({
        filePath: h.filePath,
        startLine: h.startLine,
        endLine: h.endLine,
        score: h.score ?? h.rrfScore ?? 0,
        text,
      });
    }
    return out;
  }

  /**
   * 丢弃当前 CodebaseIndex 实例（embedding 配置变更后调用）。
   *
   * 实例在构造时捕获了 embedder 与向量维度，配置变了却继续复用会让
   * 手动重建/检索走旧引擎；sql.js 回退时旧实例还持有内存快照，后续落盘
   * 可能覆盖新索引。这里先释放连接，再让下次 getCodebaseIndex() 按新配置重建。
   */
  private invalidateCodebaseIndex(): void {
    const old = this.codebaseIndex;
    this.codebaseIndex = undefined;
    this.codebaseIndexPromise = undefined;
    this._codebaseIndexIsLexical = false;
    if (!old) return;
    const dispose = (old as unknown as { dispose?: () => void | Promise<void> }).dispose;
    if (typeof dispose === 'function') {
      try {
        const pending = dispose.call(old);
        void Promise.resolve(pending).catch((e) => {
          log.warn({ err: String(e) }, 'codebase index dispose failed');
        });
      } catch {
        /* 释放失败不影响后续重建 */
      }
    }
  }

  /** 懒加载 / 初始化 CodebaseIndex（复用已有实例或创建新实例） */
  private getIndexMaxFiles(): number {
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const raw = cfg.get<number>('codebaseIndex.maxFiles', 10_000);
    if (!Number.isFinite(raw)) return 10_000;
    return Math.max(500, Math.min(100_000, Math.floor(raw)));
  }

  async getCodebaseIndex(): Promise<CodebaseIndexLike> {
    if (this.codebaseIndex) return this.codebaseIndex;
    if (this.codebaseIndexPromise) return this.codebaseIndexPromise;

    this.codebaseIndexPromise = this.initCodebaseIndex();
    this.codebaseIndex = await this.codebaseIndexPromise;
    this.codebaseIndexPromise = undefined;
    // M2 · 索引就绪后异步预热一次检索栈（把 e5-small 冷启动挪离首轮实时请求）
    this.warmupFusionOnce();
    // M8-1 · 后台预热词法融合分量：非向量主档时 ensure 内部直接让路（不建库），
    // 向量主档时把 BM25 冷建成本挪离首轮实时检索，使 bm25 源尽快 size>0 参与融合。
    this.hybridLexical?.warmup();
    return this.codebaseIndex;
  }

  /** M2 · fusion 检索预热只做一次（每个 panel 实例） */
  private readonly fusionWarmupOnce = createOnce();
  /** M4-B4 · 图索引激活期预热只做一次（每个 panel 实例） */
  private readonly graphWarmupOnce = createOnce();

  /**
   * M2 · 检索预热。
   *
   * e5-small 的 query 向量编码首次调用需 5–10s，于是 `withTimeout(fusion.search(...), 1s)`
   * 几乎总是超时并被静默跳过 → `<code_hints>` 长期缺失，模型只能盲搜。
   * 索引就绪后立即预热一次，把冷启动成本挪到用户还在输入时（失败静默）。
   */
  private warmupFusionOnce(): void {
    this.fusionWarmupOnce.run(() => {
      void (async () => {
        try {
          const startedAt = Date.now();
          await this.fusionSearcher?.search('warmup', 1);
          log.debug({ elapsedMs: Date.now() - startedAt }, 'fusion warmup done');
        } catch (e) {
          log.debug({ err: String(e) }, 'fusion warmup failed (ignored)');
        }
      })();
    });
  }

  /**
   * M4-B4 · D8 · 激活期预热图索引：
   * 此前只在 `send` 内 `void getGraphIndex()` 懒触发，且要求 `size()>0` 才注入 `<repo_map>`；
   * 建图可达数十秒 → 首轮骨架常缺失。这里在面板激活后立即后台建图（不阻塞 UI），
   * 把建图成本挪到用户还在输入时，使首轮 `<repo_map>` 更可能就绪；懒触发仍保留。
   */
  private warmupGraphOnce(): void {
    this.graphWarmupOnce.run(() => {
      // 启动优化：100MB+ 索引库的首次加载放到首屏渲染之后，避免和 webview 加载抢主线程。
      // 期间用户若先发消息，send 内部的懒触发仍会立即建图，不依赖这个定时器。
      const timer = setTimeout(() => {
        if (DualMindChatPanel.current !== this) return;
        void this.getGraphIndex().catch(() => {
          // 预热失败静默：后续 send 仍会懒触发
        });
      }, 2_000);
      timer.unref?.();
    });
  }

  /**
   * W14.1 · 懒加载 KnowledgeIndex。
   *  - 目录缺失 → 抛 `KNOWLEDGE_BASE_EMPTY`，`search_knowledge` 工具据此软降级
   *  - 首次 create 后自动 reindex 一次（短文档，BM25 冷启动 < 100ms）
   *
   * 失败时清空 promise，下一次调用可以重试（例如用户刚创建了 knowledge 目录）。
   */
  private invalidateKnowledgeIndex(reason: string): void {
    if (!this.knowledgeIndex && !this.knowledgeIndexPromise) return;
    log.info({ reason }, 'knowledge index invalidated');
    this.knowledgeIndex = undefined;
    this.knowledgeIndexPromise = undefined;
  }

  async getKnowledgeIndex(): Promise<KnowledgeIndex> {
    if (this.knowledgeIndex) return this.knowledgeIndex;
    if (this.knowledgeIndexPromise) return this.knowledgeIndexPromise;

    this.knowledgeIndexPromise = this.initKnowledgeIndex().catch((e) => {
      this.knowledgeIndexPromise = undefined;
      throw e;
    });
    this.knowledgeIndex = await this.knowledgeIndexPromise;
    this.knowledgeIndexPromise = undefined;
    return this.knowledgeIndex;
  }

  private async initKnowledgeIndex(): Promise<KnowledgeIndex> {
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) {
      throw new AgentError({
        code: ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
        message: '未打开工作区，无法创建知识库索引',
      });
    }
    const idx = await KnowledgeIndex.create({ workspaceRoot });
    // 无 chunk 时自动建一次（store 损坏/首次使用）
    if (idx.size() === 0) {
      try {
        await idx.reindex();
      } catch (e) {
        log.warn({ err: (e as Error).message }, '[W14.1] knowledge reindex failed on first load');
      }
    }
    return idx;
  }

  /**
   * CVW · 验证门用图索引视图（惰求值代理）。
   *
   * TaskLoop 构造时图索引可能尚未建好，但验证门真正查询发生在“模型改完代码”之后
   * （至少数秒后），彼时大概率已就绪。因此返回一个每次调用才读
   * `this.graphIndex` 的代理；未就绪返回空数组，验证门自动退回约定映射。
   */
  private verificationGraphIndex(): GraphIndexLike {
    return {
      findCallers: (symbolName, filePath) => {
        try {
          return this.graphIndex?.findCallers(symbolName, filePath) ?? [];
        } catch {
          return [];
        }
      },
      findSymbolsByPathPrefix: (prefix, limit) => {
        try {
          return this.graphIndex?.findSymbolsByPathPrefix(prefix, limit) ?? [];
        } catch {
          return [];
        }
      },
    };
  }

  /**
   * §8.15.1 · 编辑上下文用的 codebase 索引代理（惰加载）。
   * TaskLoop 构造时索引可能尚未初始化；每次查询时才解析，失败返回空数组不阻塞编辑。
   */
  private editContextCodebaseIndex(): {
    search(query: string, topK?: number): Promise<{ filePath: string; text: string; startLine: number }[]>;
  } {
    return {
      search: async (query, topK) => {
        try {
          const idx = await this.getCodebaseIndex();
          const hits = await idx.search(query, topK);
          return hits.map((h) => ({
            filePath: h.filePath,
            text: h.text ?? '',
            startLine: h.startLine,
          }));
        } catch {
          return [];
        }
      },
    };
  }

  /** §8.15.1 · 编辑上下文用的图索引视图（惰求值；未就绪返回空） */
  private editContextGraph(): {
    findSymbolsByFile(filePath: string, limit?: number): Array<{
      name: string;
      kind: string;
      filePath: string;
      startLine: number;
      endLine?: number;
      scope?: string;
    }>;
  } {
    return {
      findSymbolsByFile: (filePath, limit) => {
        try {
          return this.graphIndex?.findSymbolsByFile(filePath, limit) ?? [];
        } catch {
          return [];
        }
      },
    };
  }

  /**
   * 编辑上下文的 LSP 符号来源（WP-03 的 LSP → Graph → 正则优先级）。
   * LSP 不可用时返回 undefined，让 retriever 继续降级到图/正则。
   */
  private editContextLsp(): {
    getDocumentSymbols: (relPath: string) => Promise<
      Array<{ name: string; kind: string; line: number }> | undefined
    >;
  } {
    return {
      getDocumentSymbols: async (relPath) => {
        try {
          const bridge = this.getLspBridge();
          if (!bridge) return undefined;
          const symbols = await bridge.documentSymbols(relPath);
          return symbols.map((s) => ({
            name: s.name,
            kind: s.kind,
            line: s.location.range.start.line,
          }));
        } catch {
          return undefined;
        }
      },
    };
  }

  /**
   * P3 补齐 · 懒加载 GraphIndex。
   * 与 CodebaseIndex 共用同一 SQLite 文件（devseeker-index.sqlite），
   * 但打开独立连接（sql.js 为内存数据库，每次 open 独立加载）。
   * 目录不存在或打开失败时返回 undefined（图索引为可选增强）。
   */
  async getGraphIndex(): Promise<GraphIndex | undefined> {
    if (this.graphIndex) {
      // P3 接线补全 · 索引常驻后确保全量构建过（空图时后台建图，防重入）
      void this.ensureGraphBuilt();
      return this.graphIndex;
    }
    if (this.graphIndexPromise) return this.graphIndexPromise;
    // init 失败后本会话禁用 graph 源（原实现每次搜索都会重试打开数据库，形成热循环）
    if (this.graphIndexFailed) return undefined;

    this.graphIndexPromise = this.initGraphIndex().catch((e) => {
      this.graphIndexFailed = true;
      log.warn({ err: String(e) }, '[P3] GraphIndex init failed; graph source disabled');
      return undefined as unknown as GraphIndex;
    });
    const idx = await this.graphIndexPromise;
    this.graphIndexPromise = undefined;
    if (idx) {
      this.graphIndex = idx;
      void this.ensureGraphBuilt();
    }
    return this.graphIndex;
  }

  /**
   * Repo Wiki 专用：等图索引**真正就绪**（含首次全量构建）。
   *
   * `getGraphIndex()` 是懒的：首次调用会立即返回一个 `size() === 0` 的实例，
   * 并在后台 `ensureGraphBuilt()` 里建图。Wiki 是"一次性全量产出"，空图直接生成
   * 会写出一份空 OVERVIEW（用户看到的是"已生成 0 个模块"），所以这里等后台构建
   * 结束后再返回；超时也照样返回，由调用方自己按 `size()` 决定提示语。
   */
  async awaitGraphIndex(timeoutMs = 60_000): Promise<GraphIndex | undefined> {
    const idx = await this.getGraphIndex();
    if (!idx || idx.size() > 0) return idx;
    const building = this.graphBuildPromise;
    if (!building) return idx;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    try {
      await Promise.race([building, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return idx;
  }

  /**
   * P3 接线补全 · 图索引全量构建（后台执行，防重入）。
   * 仅空图（size() === 0）时构建；失败只打日志，graph 源保持空、不影响主流程。
   */
  private ensureGraphBuilt(): Promise<void> {
    if (this.graphBuildPromise) return this.graphBuildPromise;
    this.graphBuildPromise = this.runGraphBuild().catch((e) => {
      log.warn({ err: String(e) }, '[P3] graph full build failed; graph source stays empty');
    }).finally(() => {
      this.graphBuildPromise = undefined;
    });
    return this.graphBuildPromise;
  }

  /** P3 接线补全 · 全量构建执行体：文件集 → 逐个提取 → 跨文件解析 */
  private async runGraphBuild(): Promise<void> {
    const workspaceRoot = getPrimaryRootPath();
    const gIdx = this.graphIndex;
    if (!gIdx || !workspaceRoot) return;
    // 本会话只尝试一次全量构建：空工作区 / 构建结果为空 / 失败都置位，
    // 避免 getGraphIndex 每次搜索触发 findFiles 全库扫描（500 上限兜底）
    if (this.graphBuildAttempted) return;
    try {
      // 文件集直接扫描工作区（与 codebase 索引同一 scanner/上限），不再依赖
      // codebase 索引是否已经建好。旧实现在索引尚未就绪时回退 findFiles(...,500)，
      // 与 2s 预热竞态后会让整个会话的图/Repo Map 只覆盖前 500 个文件。
      let scan: Awaited<ReturnType<typeof scanWorkspace>> | undefined;
      try {
        scan = await scanWorkspace(workspaceRoot, { maxFiles: this.getIndexMaxFiles() });
        if (scan.truncated) {
          log.warn(
            { scanned: scan.files.length },
            '[P3] graph build scan hit maxFiles limit; graph covers only a subset',
          );
        }
      } catch (e) {
        log.warn({ err: String(e) }, '[P3] graph build scan failed');
      }
      if (!scan) return;
      const codeFiles = scan.files.filter((f) => isIndexableCodeFile(f.relPath));
      const hasGraphData = gIdx.size() > 0 || gIdx.listFiles(1).length > 0;

      if (!hasGraphData) {
        if (codeFiles.length > 0) {
          const stats = await buildGraphIndex(
            gIdx,
            workspaceRoot,
            codeFiles.map((f) => f.relPath),
            {
              onProgress: (done, total) => {
                if (done === total || done % 50 === 0) {
                  log.info({ done, total }, '[P3] graph build progress');
                }
              },
            },
          );
          log.info(
            { files: codeFiles.length, filesWithSymbols: stats.filesWithSymbols, symbols: stats.symbols },
            '[P3] graph index built in background',
          );
        }
        await writeGraphManifest(workspaceRoot, codeFiles);
      } else {
        // 持久化图在关闭期间可能被删/改；启动时按 manifest + 当前扫描对账，
        // 不再因为 size()>0 就永远信任旧 SQLite。
        const result = await reconcileGraphFromScan(
          gIdx,
          workspaceRoot,
          { files: codeFiles, truncated: scan.truncated },
          {
            onProgress: (done, total) => {
              if (done === total || done % 50 === 0) {
                log.info({ done, total }, '[P3] graph reconcile progress');
              }
            },
          },
        );
        log.info(
          { files: codeFiles.length, updated: result.updated, removed: result.removed, skipped: result.skipped, manifestMissing: result.manifestMissing },
          '[P3] graph index reconciled in background',
        );
      }
    } finally {
      this.graphBuildAttempted = true;
    }
  }

  private async initGraphIndex(): Promise<GraphIndex> {
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) {
      throw new Error('未打开工作区，无法创建图索引');
    }
    const dbPath = defaultIndexSqlitePath(workspaceRoot);
    const db = await openSqliteDatabase({ dbPath });
    return GraphIndex.create(db);
  }

  private async initCodebaseIndex(): Promise<CodebaseIndexLike> {
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) {
      throw new AgentError({
        code: ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
        message: '未打开工作区，无法创建代码库索引',
      });
    }
    const config = vscode.workspace.getConfiguration('devSeeker');
    // M2 · 云端优先：显式配置了 embedApiKey 时直接走云端（e5-small 冷启动 5–10s 会拖垮首轮检索）
    // M5-O2 · 并叠加平台能力：darwin-x64 等没有 ONNX 原生库的平台自动降级 bm25
    const resolved = resolveEffectiveEmbedProvider(config, {
      localOnnx: probeLocalOnnx(this.context.extensionPath),
    });
    const provider = resolved.provider;
    const maxFiles = this.getIndexMaxFiles();
    const createBm25 = (): Promise<CodebaseIndexLike> =>
      Bm25CodebaseIndex.create({
        workspaceRoot,
        storePath: defaultBm25IndexStorePath(workspaceRoot),
        scanner: { maxFiles },
        onProgress: (p) => {
          try {
            this._indexProgressListener?.(p);
          } catch {
            /* ignore */
          }
        },
      });
    // W13.4-C · BM25 provider 走 lexical 路径，完全绕过 embedder。
    if (provider === 'bm25') {
      if (resolved.fallbackFrom) this.announceEmbedFallback(resolved.fallbackFrom);
      this._codebaseIndexIsLexical = true;
      return createBm25();
    }
    let embedder: Embedder;
    try {
      embedder = await this.buildEmbedderAsync(config);
    } catch (e) {
      // embedder 不可用（原生库缺失 / 模型损坏 / 云端不可达）不能让索引整体失效：
      // 退回 bm25 依然能支撑 search_codebase 与代码检索提示。
      log.warn(
        { err: (e as Error).message, provider },
        'codebaseIndex: embedder 不可用，降级为 BM25 索引',
      );
      this.announceEmbedFallback(provider);
      // review-fix#1 · 运行期降级同样是词法主档：必须记录实际类型，否则
      // isVectorEmbedPrimary 仍报 true → 词法分量重复建第二份 BM25（同 storePath 双写 + RRF 同源双票）
      this._codebaseIndexIsLexical = true;
      // 双保险：若分量此前已建（配置向量→运行期才降级），立即失效杜绝残留
      this.hybridLexical?.invalidate();
      return createBm25();
    }
    const idx = await CodebaseIndex.create({
      workspaceRoot,
      embedder,
      storePath: defaultIndexStorePath(workspaceRoot),
      scanner: { maxFiles },
      // v1.2.2 · 转发到可替换的 listener（reindexCodebase 临时挂载）
      onProgress: (p) => {
        try {
          this._indexProgressListener?.(p);
        } catch {
          /* ignore */
        }
      },
    });
    this._codebaseIndexIsLexical = false;
    return idx;
  }

  /**
   * review-fix#1（M8-1）· 主索引**实际**是否为词法档（BM25）。
   * initCodebaseIndex 三条出口都会写此标志：配置 bm25 / embedder 运行期降级 → true；
   * 向量档建成 → false。未初始化时保守为 false（与配置判据一致，由 ensure() 内实时门控兜底）。
   */
  private _codebaseIndexIsLexical = false;

  /**
   * M8-1 · 主 codebase 索引是否走向量档（单一事实源，与 initCodebaseIndex 实际产出对齐）。
   * 配置解析为 bm25 **或** 主索引已实际降级为 BM25 → false（词法分量让路，避免重复）。
   */
  private isVectorEmbedPrimary(): boolean {
    if (this._codebaseIndexIsLexical) return false;
    const config = vscode.workspace.getConfiguration('devSeeker');
    return resolveEffectiveEmbedProvider(config, {
      localOnnx: probeLocalOnnx(this.context.extensionPath),
    }).provider !== 'bm25';
  }

  /**
   * M8-1 · 构建融合检索的词法分量（独立 BM25 索引）。
   * 落盘沿用 `defaultBm25IndexStorePath`：仅当主索引为向量档时被本分量使用，
   * 与主索引为 bm25 的替代路径互斥（由 isVectorEmbedPrimary 门控），故不冲突。
   */
  private buildHybridLexicalIndex(): Promise<CodebaseIndexLike> {
    const workspaceRoot = getPrimaryRootPath();
    if (!workspaceRoot) {
      return Promise.reject(
        new AgentError({
          code: ErrorCodes.TOOL_EXEC_PERMISSION_DENIED,
          message: '未打开工作区，无法创建词法融合索引',
        }),
      );
    }
    return Bm25CodebaseIndex.create({
      workspaceRoot,
      storePath: defaultBm25IndexStorePath(workspaceRoot),
      scanner: { maxFiles: this.getIndexMaxFiles() },
    });
  }

  /**
   * M5-O2 · 向量链路不可用时的降级提示（会话内只弹一次）。
   * 静默换引擎会让用户以为“索引坏了”，必须说清原因与恢复办法。
   */
  private embedFallbackAnnounced = false;
  private announceEmbedFallback(from: string): void {
    if (this.embedFallbackAnnounced) return;
    this.embedFallbackAnnounced = true;
    log.info({ from }, 'codebaseIndex: 向量检索不可用，已降级为 BM25 索引');
    const message =
      from === 'local-bert'
        ? describeLocalOnnxFallback()
        : `embedding 服务（${from}）当前不可用，已改用 BM25 词法索引；修复配置后重新索引即可恢复向量检索。`;
    void vscode.window.showInformationMessage(message);
  }

  /** v1.2.2 · reindex 期间临时挂载的进度 listener */
  private _indexProgressListener?: (p: IndexProgress) => void;

  /**
   * v1.2.0 W13.5 · embedder 单例缓存。
   * - local-bert 首次加载 ONNX 模型需 5–10s，缓存避免每次 reindex 重载。
   * - DashScope 轻量（只是 HTTP client），也统一缓存让 buildEmbedderSync 可复用。
   */
  private _embedderCache?: Embedder;

  /**
   * 缓存新的 embedder 实例，并丢弃按旧 embedder 构造的 MemoryManager/PrefetchEngine。
   * 这些依赖在构造时捕获 embedder 引用；若 manager 先于 embedder 就绪创建，
   * 记忆写入会一直没有 `_embedding`。
   */
  private setEmbedderCache(embedder: Embedder): void {
    this._embedderCache = embedder;
    if (this.memoryManager || this.prefetchEngine) {
      this.memoryManager = undefined;
      this.prefetchEngine = undefined;
    }
  }

  /**
   * v2.7.2 · 主 loop 最近一次加载的审批策略，供子代理 loop 复用。
   *
   * 成员与专家模式同源（终端可写），必须用**同一份** approval-policy.yaml：
   * 否则 ToolRunner 退回默认表（destructive→confirm），成员的 `cat` 也会弹确认。
   */
  private approvalOverridesCache: import('../core/tools/approval-policy-loader.js').ToolOverride[] = [];
  private approvalPolicyTableCache:
    | Partial<import('../core/tools/approval-policy.js').ApprovalPolicyTable>
    | undefined;

  /**
   * 异步构造 embedder（reindex / 手动检索路径专用）。
   * 根据 `codebaseIndex.embedProvider` 分派：local-bert / dashscope / ollama。
   */
  private async buildEmbedderAsync(
    config: vscode.WorkspaceConfiguration,
  ): Promise<Embedder> {
    if (this._embedderCache) return this._embedderCache;
    const provider = resolveEffectiveEmbedProvider(config, {
      localOnnx: probeLocalOnnx(this.context.extensionPath),
    }).provider;
    if (provider === 'local-bert') {
      // modelDir 传的是「父目录」，hfId/维度由 M7-6 档位表解析（单一事实源）。
      // 真实模型路径：<ext>/models/<spec.subdir>/
      if (probeLocalOnnx(this.context.extensionPath)?.available === false) {
        // 本平台没原生库（如 darwin-x64）：直接失败，由 initCodebaseIndex 降级 bm25，
        // 不必先 fork worker 等 30s 超时
        throw new AgentError({
          code: ErrorCodes.INDEX_EMBEDDER_UNAVAILABLE,
          message: '本平台缺少 ONNX 原生库，local-bert 不可用',
        });
      }
      const modelDir = path.join(this.context.extensionPath, 'models');
      const tierParams = localModelEmbedderParams(config.get<string>('codebaseIndex.localEmbeddingModel'));
      const embedder = await WorkerEmbedder.create({
        modelDir,
        extensionPath: this.context.extensionPath,
        ...tierParams,
      });
      this.setEmbedderCache(embedder);
      return embedder;
    }
    if (provider === 'ollama') {
      const embedder = this.buildOllamaEmbedder(config);
      this.setEmbedderCache(embedder);
      return embedder;
    }
    if (provider === 'qwen') {
      const embedder = this.buildQwenEmbedder(config);
      this.setEmbedderCache(embedder);
      return embedder;
    }
    // dashscope / openai-compatible（OpenAI 兼容协议，T1 泛化）
    const embedder = this.buildOpenAICompatibleEmbedder(
      config,
      provider === 'dashscope' ? 'dashscope' : 'openai-compatible',
    );
    this.setEmbedderCache(embedder);
    return embedder;
  }

  /**
   * 同步构造 embedder（fetch_content::getEmbedder 回调专用）。
   * - 已缓存 → 直接返回
   * - local-bert 未预热 → 返回 undefined（fetch_content relevance 会自动 fallback 到关键词策略）
   * - dashscope / openai-compatible → 同步构造 client
   */
  private buildEmbedderSync(
    config: vscode.WorkspaceConfiguration,
  ): Embedder | undefined {
    if (this._embedderCache) return this._embedderCache;
    const provider = resolveEffectiveEmbedProvider(config, {
      localOnnx: probeLocalOnnx(this.context.extensionPath),
    }).provider;
    if (
      provider !== 'dashscope' &&
      provider !== 'ollama' &&
      provider !== 'openai-compatible' &&
      provider !== 'qwen'
    ) {
      return undefined;
    }
    try {
      const embedder =
        provider === 'ollama'
          ? this.buildOllamaEmbedder(config)
          : provider === 'qwen'
            ? this.buildQwenEmbedder(config)
            : this.buildOpenAICompatibleEmbedder(config, provider as 'dashscope' | 'openai-compatible');
      this.setEmbedderCache(embedder);
      return embedder;
    } catch {
      return undefined;
    }
  }

  /** 同步构造 OllamaEmbedder（本地服务，无 IO 副作用）。未显式配置的参数使用引擎默认值。 */
  private buildOllamaEmbedder(config: vscode.WorkspaceConfiguration): OllamaEmbedder {
    const baseUrl = config.get<string>('codebaseIndex.embedBaseUrl', '').trim();
    const model = config.get<string>('codebaseIndex.embedModel')?.trim() || undefined;
    // v2.7 · 用 inspect() 区分「用户设过」与「吃了 package.json 的 default 1024」，
    // 否则 OPENAI_DIM_BY_MODEL 的按模型查表永远不生效（3-small 会被强制成 1024 维）
    const dimension = explicitEmbedDimension(config);
    const batchSize = config.get<number>('codebaseIndex.embedBatchSize');
    const timeoutMs = config.get<number>('codebaseIndex.embedTimeoutMs');
    return new OllamaEmbedder({
      baseUrl: baseUrl || undefined,
      model,
      dimension: dimension ?? undefined,
      batchSize: batchSize ?? undefined,
      timeoutMs: timeoutMs ?? undefined,
    });
  }

  /**
   * 同步构造 Qwen Embedder（DashScope 原生 embedding 协议）。
   *
   * 端点默认 `https://cn-beijing.maas.qianwenaiapi.com/api/v1`，模型默认
   * `qwen3.7-text-embedding-flash`；两者都可用 `codebaseIndex.embedBaseUrl` /
   * `embedModel` 覆盖，维度用 `embedDimension`（不填按模型表，默认 1024）。
   */
  private buildQwenEmbedder(config: vscode.WorkspaceConfiguration): QwenEmbedder {
    const apiKey =
      config.get<string>('codebaseIndex.embedApiKey', '').trim() ||
      config.get<string>('qwenVl.apiKey', '').trim();
    if (!apiKey) {
      throw new AgentError({
        code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
        message:
          '建立代码库索引需要 Embedding API Key。请填入 devSeeker.codebaseIndex.embedApiKey（留空回退 devSeeker.qwenVl.apiKey）。',
      });
    }
    const baseUrl = config.get<string>('codebaseIndex.embedBaseUrl', '').trim();
    const model = config.get<string>('codebaseIndex.embedModel')?.trim() || undefined;
    const dimension = explicitEmbedDimension(config);
    const batchSize = config.get<number>('codebaseIndex.embedBatchSize', 10);
    const timeoutMs = config.get<number>('codebaseIndex.embedTimeoutMs', 60_000);
    return new QwenEmbedder({
      apiKey,
      baseUrl: baseUrl || QWEN_DEFAULT_BASE,
      model,
      dimension,
      explicitDimension: dimension !== undefined,
      batchSize,
      timeoutMs,
    });
  }

  /** 同步构造 OpenAI 兼容 Embedder（dashscope / openai-compatible 共用，T1 泛化）。 */
  private buildOpenAICompatibleEmbedder(
    config: vscode.WorkspaceConfiguration,
    provider: 'dashscope' | 'openai-compatible',
  ): OpenAICompatibleEmbedder {
    // T2 · 独立密钥优先（embedApiKey），为空回退 qwenVl.apiKey 兼容存量配置
    const apiKey =
      config.get<string>('codebaseIndex.embedApiKey', '').trim() ||
      config.get<string>('qwenVl.apiKey', '').trim();
    // 自定义服务器（openai-compatible）与云端一样需要 API Key：
    // 无鉴权自建服务可填任意非空占位（如 sk-local），但空值一律拦下并给出指引。
    if (!apiKey) {
      throw new AgentError({
        code: ErrorCodes.PROVIDER_AUTH_INVALID_API_KEY,
        message:
          '建立代码库索引需要 Embedding API Key。请在设置页「索引配置」填入 API Key（自建无鉴权服务可填任意非空占位，如 sk-local）；dashscope 也可继续用 devSeeker.qwenVl.apiKey。',
      });
    }
    const embedBaseUrl = config.get<string>('codebaseIndex.embedBaseUrl', '').trim();
    // dashscope 保留 qwenVl.baseUrl 回退（存量行为）；openai-compatible 默认 OpenAI 官方端点
    const baseUrl =
      embedBaseUrl ||
      (provider === 'dashscope' ? config.get<string>('qwenVl.baseUrl', '').trim() : OPENAI_DEFAULT_BASE);
    // T1/A · 维度自适应接线（设计文档警告点）：未显式配置 embedDimension 时必须传 undefined，
    // 由 OpenAICompatibleEmbedder 内部按模型查 OPENAI_DIM_BY_MODEL（3-small=1536 / 3-large=3072）；
    // 否则写死 1024 会把 3-small 强制成 1024 维，服务端返回 1536 向量 → store 维度校验直接失败
    // v2.7 · 用 inspect() 区分「用户设过」与「吃了 package.json 的 default 1024」，
    // 否则 OPENAI_DIM_BY_MODEL 的按模型查表永远不生效（3-small 会被强制成 1024 维）
    const dimension = explicitEmbedDimension(config);
    // T1/A · openai-compatible 分支未配模型时默认 OpenAI 官方 text-embedding-3-small（dashscope 保留 text-embedding-v3）
    const model =
      config.get<string>('codebaseIndex.embedModel')?.trim() ||
      (provider === 'openai-compatible' ? 'text-embedding-3-small' : 'text-embedding-v3');
    const batchSize = config.get<number>('codebaseIndex.embedBatchSize', 10);
    // v1.0.2：允许用户覆盖超时时间（默认 60s），用于服务端冷启动 / 慢网络场景
    const timeoutMs = config.get<number>('codebaseIndex.embedTimeoutMs', 60000);
    return new OpenAICompatibleEmbedder({
      apiKey,
      baseUrl: baseUrl || undefined,
      model,
      dimension,
      batchSize,
      timeoutMs,
    });
  }

  // ─────────── Mode 调度（W6b1） ───────────

  private pushModeStatus(reason?: string): void {
    // v2.8 · 自动进入 Plan（决策树静默切换）必须给用户一个可见回执。
    // 协议里的 switchDetail 之前从未被填充，webview 的 banner 成了死代码；
    // 用户主动切换（user_selected）不打扰。
    const history = this.modeManager.snapshot().history;
    const prev = history.length > 1 ? history[history.length - 2] : undefined;
    const autoSwitch = reason === 'auto_plan' || reason === 'auto_spec';
    const switchDetail =
      autoSwitch && prev && prev.mode !== this.modeManager.getCurrent()
        ? {
            from: prev.mode,
            to: this.modeManager.getCurrent(),
            reason:
              reason === 'auto_spec'
                ? '任务被判定为复杂需求，已自动进入 Plan + Spec 流程'
                : '任务被判定为需要先规划，已自动进入 Plan 模式',
            suggestion:
              '计划确定后会直接开始实施；协作模式下智能体会自行切回 agent，无需额外确认。',
          }
        : undefined;
    const payload: ModeStatusPayload = {
      current: this.modeManager.getCurrent(),
      available: ALL_MODES.map((m) => ({
        id: m,
        label: MODE_INFO[m].label,
        description: MODE_INFO[m].description,
      })),
      ...(reason ? { lastChangeReason: reason } : {}),
      planReady: this.planReadyForSwitch || undefined,
      ...(switchDetail ? { switchDetail } : {}),
    };
    this.post({ type: 'mode_status', payload });
  }

  /** M7-7 · 向 webview 透传当前界面语言（引擎已在 activate 解析 'auto' → 具体标签） */
  private pushLocale(): void {
    this.post({ type: 'locale', locale: readI18nLocale() });
  }

  /** 用户从 Webview 下拉手动切 Mode */
  private handleSetModeFromUser(mode: Mode): void {
    if (mode === 'debug') {
      // P1-4 · 手动进入 debug 模式无本轮探测：陈旧档位必须失效，避免误注入 SKIP REPRODUCE
      this.debugTier = undefined;
      this.debugTierFresh = false;
    }
    const changed = this.modeManager.setMode(mode, 'user_selected');
    if (changed) {
      log.info({ mode }, 'mode switched by user');
      this.planReadyForSwitch = false;
      // 任务运行期切换必须同步：否则 toolFilter 已放开，prompt 还锁着旧模式
      void this.syncModeToActiveLoop('user_selected').catch((e) =>
        log.warn({ err: String(e) }, 'syncModeToActiveLoop(user_selected) failed'),
      );
    }
    this.pushModeStatus(changed ? 'user_selected' : undefined);
  }

  /**
   * switch_mode 工具的审批回调：自动切换模式，无需弹窗确认。
   * Plan 是当前允许的唯一目标（见 SwitchModeTool）。
   */
  private async approveSwitchMode(
    targetMode: Mode,
    _explanation: string | undefined,
  ): Promise<boolean> {
    const current = this.modeManager.getCurrent();
    if (current === targetMode) return true;
    // 协作模式（qa 除外）下 Plan → Agent 直接放行，不弹审批（FR-1.4）。
    // 其余情形保持原设计：非协作模式的 Plan 出口是 create_plan 审批，
    // switch_mode 在 plan 下不可见；这里兜底防止陈旧调用绕过策略。
    if (current === 'plan') {
      const allowed =
        targetMode === 'agent' &&
        readCollabConfig().enabled &&
        this.effectiveCollabMode() !== 'qa';
      if (!allowed) return false;
      this.planReadyForSwitch = false;
    }
    // 自动切换，不弹窗
    this.modeManager.setMode(targetMode, 'switch_mode_tool_approved');
    this.pushModeStatus('switch_mode_tool_approved');
    log.info({ targetMode }, 'mode auto-switched by switch_mode tool');
    // 同一轮内工具白名单已按新模式生效，prompt 必须一起更新
    await this.syncModeToActiveLoop('switch_mode_tool_approved');
    return true;
  }

  /**
   * create_plan 工具写盘成功后的回调（W6b2）。
   * 记录 planDoc 到 ModeManager；下一轮 user 消息会自动注入该路径。
   * 同时弹出模态"审阅并批准"，批准时自动切回 Agent 模式。
   * v1.6.0 · 改为 await 等待用户决策，防止 Agent 在用户未审批前继续执行。
   * P0-9 · 决策结果回传给工具，写入 tool_result，避免模型重复确认。
   */
  private async onPlanWritten(absPath: string): Promise<PlanWrittenOutcome> {
    this.modeManager.setPlanDoc(absPath);
    this.pushModeStatus('plan_written');
    // v1.6.0 · 阻塞等待用户审批决策，防止未审批就继续执行
    return this.promptApprovePlan(absPath);
  }

  /**
   * 向用户弹窗"审阅并批准 Plan"。
   * - 选中"批准并切回 Agent" → 立即切回 Agent，并把决策回传给 create_plan
   * - 选中"继续在 Plan 模式打磨" → 保持在 Plan 模式，在 UI 头部展示"切换到 Agent"按钮
   *   用户点击按钮后才切回 Agent（参见 handleSwitchToAgentAfterPlan）
   */
  private async promptApprovePlan(absPath: string): Promise<PlanWrittenOutcome> {
    const wsRoot = getPrimaryRootPath();
    const rel = wsRoot ? vscode.workspace.asRelativePath(absPath) : absPath;
    const picked = await vscode.window.showInformationMessage(
      `${this.getNickname()} 已产出 Plan 文档：${rel}`,
      { modal: true, detail: '请先打开文件审阅；批准后会自动切回 Agent 模式并把 Plan 路径交给下一轮执行。' },
      '批准并切回 Agent',
      '继续在 Plan 模式打磨',
    );
    if (picked === '批准并切回 Agent') {
      const changed = this.modeManager.setMode('agent', 'plan_approved');
      if (changed) log.info({ planDoc: absPath }, 'plan approved, switched back to agent');
      this.pushModeStatus('plan_approved');
      // 模式已放开工具白名单，但当前 TaskLoop 的 system prompt 还写着 Plan 的
      // READ-ONLY 约束 —— 不同步会让模型在同一轮里看到互相矛盾的信号。
      // 同时把 plan 路径显式写进 prompt：`consumePlanDocPrefix` 只在下一轮 startTask 注入，
      // 当前轮 model 必须立刻看到路径才能开始执行第一步。
      const relPath = vscode.workspace.asRelativePath(absPath);
      await this.syncModeToActiveLoop(
        'plan_approved',
        [
          `[Plan Approved] 用户已批准计划，当前模式已切回 agent。`,
          `计划文件：${relPath}`,
          `请立即按计划开始执行第一步。直接调用工具，不要再次询问确认。`,
        ].join('\n'),
      );
      return { approved: true, switchedTo: 'agent' };
    }
    // 保持在 Plan 模式，在 UI 头部展示"切换到 Agent 执行"按钮
    this.planReadyForSwitch = true;
    this.pushModeStatus('plan_ready_waiting');
    return { approved: false };
  }

  /**
   * 模式在任务运行期间被切换后，把新模式的约束同步给活跃 TaskLoop。
   *
   * 不同步会导致模型在同一轮里看到互相矛盾的信号：工具清单已按新模式放开
   * （`toolFilter` 每轮重算），system prompt 却还是旧模式的快照。模型面对
   * 矛盾只会停下来再问一遍用户，表现为"弹窗选了却没生效"。
   *
   * @param reason 切换原因，写入日志与运行期说明
   * @param note   可选的额外指令，追加在 prompt 末尾
   */
  private async syncModeToActiveLoop(reason: string, note?: string): Promise<void> {
    const loop = this.taskLoop;
    if (!loop) return;
    const mode = this.modeManager.getCurrent();
    try {
      const rebuilt = await this.buildSystemPrompt({ ...(this.lastPromptContext ?? {}) });
      const extra = this.lastPromptContext?.extraConstraint;
      loop.replaceSystemPrompt(extra ? rebuilt + '\n\n' + extra : rebuilt);
      loop.appendSystemNote(
        note ??
          `[Mode Switched] 当前模式已切换为 ${mode}（${reason}）。上文中属于此前模式的限制作废，请按 ${mode} 模式的规则继续当前任务，不要为此再次征求用户确认。`,
      );
      log.info({ mode, reason }, 'active TaskLoop system prompt resynced after mode change');
    } catch (e) {
      // 重建失败时退化为只追加说明：至少让模型知道模式变了
      log.warn({ err: String(e), mode, reason }, 'resync system prompt failed; append note only');
      loop.appendSystemNote(
        `[Mode Switched] 当前模式已切换为 ${mode}（${reason}）。请按 ${mode} 模式的规则继续当前任务。`,
      );
    }
  }

  /** Plan 模式下用户在 UI 点击“切换到 Agent 执行”按钮 */
  private handleSwitchToAgentAfterPlan(): void {
    if (!this.planReadyForSwitch) return;
    this.planReadyForSwitch = false;
    const changed = this.modeManager.setMode('agent', 'plan_approved');
    if (changed) log.info({ planDoc: this.modeManager.snapshot().planDoc }, 'user clicked switch to agent after plan');
    this.pushModeStatus('plan_approved');
    // 任务仍在运行时（模型还在等 create_plan 的后续轮次）同步放开 prompt 约束
    void this.syncModeToActiveLoop('plan_approved');
  }
  
  // ─────────── P1 · Spec 工作流决策与状态管理 ───────────
  
  /**
   * 处理 Plan/Spec 决策结果。
   * - auto_plan → 切到 plan 模式
   * - auto_spec → 切到 plan 模式 + 激活 Spec 工作流
   * - suggest_plan / suggest_spec → 日志记录（未来加 UI 提示）
   */
  private async handlePlanDecision(decision: PlanDecision, userInput: string): Promise<void> {
    const shortInput = userInput.slice(0, 80);
  
    switch (decision) {
      case 'auto_spec':
        log.info({ decision, userInput: shortInput }, 'auto_spec triggered — entering Spec workflow');
        this.modeManager.setMode('plan', 'auto_spec');
        this.pushModeStatus('auto_spec');
        await this.activateSpecWorkflow(userInput);
        break;
  
      case 'auto_plan':
        log.info({ decision, userInput: shortInput }, 'auto_plan triggered by decision tree');
        this.modeManager.setMode('plan', 'auto_plan');
        this.pushModeStatus('auto_plan');
        break;
  
      case 'suggest_spec':
        log.info({ decision, userInput: shortInput }, 'suggest_spec detected (spec-level complexity)');
        // 未来可弹出浮动按钮让用户选择是否走 Spec 流程
        break;
  
      case 'suggest_plan':
        log.info({ decision, userInput: shortInput }, 'suggest_plan detected');
        // 未来可弹出浮动按钮
        break;
  
      case 'no_plan':
        // 简单任务，直接执行
        break;
    }
  }
  
  /**
   * 激活 Spec 工作流。
   * 初始化 SpecManager + OrchestratorState，从用户输入推断 feature 名称，
   * 并创建初始 spec 文件（包含用户原始需求作为 requirement 种子）。
   */
  private async activateSpecWorkflow(userInput: string): Promise<void> {
    const wsRoot = getPrimaryRootPath();
    if (!wsRoot) return;
  
    // 懒初始化 SpecManager
    if (!this.specManager) {
      this.specManager = new SpecManager(wsRoot);
    }
  
    // 从用户输入推断 feature 名称（取前 30 字符，去除特殊字符）
    const feature = userInput
      .slice(0, 30)
      .replace(/[^\w\u4e00-\u9fff\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .toLowerCase() || 'unnamed-feature';
  
    // 初始化 Spec 编排状态
    this.specState = {
      orchestrator: createOrchestratorState('spec'),
      feature,
      cachedXml: '',
    };
  
    // 创建初始 spec 文件（若已存在则跳过，不阻断流程）
    try {
      await this.specManager.create({
        feature,
        requirement: userInput,
      });
      log.info({ feature }, 'P1: Spec workflow activated, initial spec file created');
    } catch (e) {
      // SPEC_ALREADY_EXISTS 或其他错误 → 仅记录日志，不阻断工作流
      log.warn({ feature, err: (e as Error).message }, 'P1: spec file create skipped');
    }
  }
  
  /**
   * 刷新 Spec 上下文：读取 spec 文件 → 格式化 XML → 缓存。
   * 在 buildSystemPrompt 时调用，确保 system prompt 包含最新 spec 状态。
   */
  private async refreshSpecContext(): Promise<string> {
    if (!this.specState || !this.specManager) return '';
  
    try {
      const doc = await this.specManager.read(this.specState.feature);
      const specXml = formatSpecXml(doc);
      const tasksXml = formatSpecTasksXml(doc);
      this.specState.cachedXml = specXml;
  
      // 拼接 spec XML + tasks checklist
      const parts = [specXml];
      if (tasksXml) parts.push(tasksXml);
  
      // 注入当前阶段提示
      const phaseHint = buildSpecPhaseHint(this.specState.orchestrator.phase);
      if (phaseHint) parts.push(phaseHint);
  
      return parts.filter(Boolean).join('\n');
    } catch {
      // spec 文件不存在或读取失败，返回空
      return '';
    }
  }
  
  /**
   * Spec 任务完成后推进阶段。
   * 在 post_task 钩子或任务结束时调用。
   */
  private advanceSpecPhase(): void {
    if (!this.specState) return;
    this.specState.orchestrator = advancePhase(this.specState.orchestrator);
    log.info(
      { feature: this.specState.feature, phase: this.specState.orchestrator.phase },
      'P1: Spec phase advanced',
    );
  }

  /**
   * 消耗 planDoc：返回 plan 文档前缀文本，并缓存 planXml 供 PromptBuilder 消费。
   * 在下一轮 runWithProvider 发起前调用。
   * Phase 5 Phase D：集成 plan-injector 将 plan 解析为 XML 追加到 system prompt。
   */
  private consumePlanDocPrefix(): string | null {
    const snap = this.modeManager.snapshot();
    if (!snap.planDoc) return null;
    const planDoc = snap.planDoc;
    const wsRoot = getPrimaryRootPath();
    this.modeManager.setPlanDoc(undefined);
    this.pushModeStatus('plan_doc_consumed');
    // 异步读取 plan 文件生成 XML，供 PromptSnippetProvider 消费
    if (wsRoot) {
      formatApprovedPlanXml(planDoc, wsRoot)
        .then((xml) => {
          if (xml) this.cachedPlanXml = xml;
        })
        .catch(() => { /* 静默失败 */ });
    }
    return `📋 Plan document: ${planDoc}\n请按此计划执行。\n\n`;
  }

  /** Phase 5 Phase D · 缓存的 approve_plan XML，由 PromptBuilder 消费 */
  private cachedPlanXml: string | undefined;

  /** Phase 5 Phase D M2 · 冻结记忆快照（session 启动时构建，整 session 不更新） */
  private frozenMemorySnapshot: import('../core/memory/snapshot.js').FrozenSnapshot | undefined = undefined;
  /**
   * v2.1 · 本会话内是否发生过记忆提炼（syncTurn）。
   *
   * 冻结快照设计上「整 session 不更新」（`snapshot.ts`），代价是 syncTurn 当轮
   * 新写入的记忆要等到下个会话才可能被召回。这里只用一个布尔标记，
   * 下一轮构建 prompt 时用实时列表覆盖一次记忆树骨架。
   */
  private memoriesDirtyAfterSync = false;

  /** Phase 5 Phase D M4 · 后台预取引擎 */
  private prefetchEngine: PrefetchEngine | undefined;

  /** T3 · 本会话是否已尝试过直建记忆树骨架（防单文件/无 workspace 时每轮重复注入） */
  private memoryTreeEmittedThisSession = false;

  /** T1 · 融合搜索实例（构造器创建；search_codebase 工具与 <code_hints> 注入共用） */
  private fusionSearcher: FusionSearcher | undefined;

  /** T2 · 本会话是否已尝试过直建知识库提示（首轮/debug 尝试，防每轮重复检索注入） */
  private knowledgeHintsEmittedThisSession = false;

  /**
   * 从 VSCode config 构建联网搜索 ProviderRegistry（W6b3 + W8.11）。
   * 每次调用都读最新配置，使 apiKeys 变更无需重启。
   * - W8.11：注册 Bing（有 key 时）+ DuckDuckGo（无需 key，作为兆底 provider）
   * - 多 Key 支持：apiKeys 数组支持多 Key，自动 Pool + failover
   */
  private buildWebSearchRegistry(): WebSearchRegistry {
    const cfg = vscode.workspace.getConfiguration('devSeeker.webResearch');
    const tavilyKeysRaw = cfg.get<string[]>('tavily.apiKeys') ?? [];
    const bochaKeysRaw = cfg.get<string[]>('bocha.apiKeys') ?? [];
    const bingKey = cfg.get<string>('bing.apiKey')?.trim() ?? '';
    const enableDdg = cfg.get<boolean>('duckduckgo.enabled') ?? true;
    const defaultProvider = (cfg.get<string>('defaultProvider')?.trim() ?? 'auto') as
      | SearchProviderId
      | 'auto';
    const providers = new Map<SearchProviderId, ISearchProvider>();

    // 过滤空值
    const tavilyKeyList = tavilyKeysRaw.filter((k) => k.trim());
    const bochaKeyList = bochaKeysRaw.filter((k) => k.trim());

    // ── Tavily：Pool 单例，配置变更时才重建 ──
    const tavilyKeysSnapshot = JSON.stringify(tavilyKeyList);
    if (tavilyKeyList.length > 1) {
      if (tavilyKeysSnapshot !== this.tavilyApiKeysSnapshot || !this.tavilyKeyPool) {
        this.tavilyKeyPool = new ApiKeyPool(tavilyKeyList);
        this.tavilyApiKeysSnapshot = tavilyKeysSnapshot;
      }
      providers.set('tavily', new TavilyProvider({ apiKey: tavilyKeyList[0]!, keyPool: this.tavilyKeyPool }));
    } else if (tavilyKeyList.length === 1) {
      providers.set('tavily', new TavilyProvider({ apiKey: tavilyKeyList[0]! }));
      this.tavilyKeyPool = undefined;
      this.tavilyApiKeysSnapshot = '';
    }

    // ── Bocha：Pool 单例，配置变更时才重建 ──
    const bochaKeysSnapshot = JSON.stringify(bochaKeyList);
    if (bochaKeyList.length > 1) {
      if (bochaKeysSnapshot !== this.bochaApiKeysSnapshot || !this.bochaKeyPool) {
        this.bochaKeyPool = new ApiKeyPool(bochaKeyList);
        this.bochaApiKeysSnapshot = bochaKeysSnapshot;
      }
      providers.set('bocha', new BochaProvider({ apiKey: bochaKeyList[0]!, keyPool: this.bochaKeyPool }));
    } else if (bochaKeyList.length === 1) {
      providers.set('bocha', new BochaProvider({ apiKey: bochaKeyList[0]! }));
      this.bochaKeyPool = undefined;
      this.bochaApiKeysSnapshot = '';
    }

    if (bingKey) providers.set('bing', new BingProvider({ apiKey: bingKey }));
    if (enableDdg) providers.set('duckduckgo', new DuckDuckGoProvider());
    return { providers, defaultProvider };
  }

  /**
   * 从 VSCode config 构建 FetchContentTool 依赖（W6b3 + W8.9 + W8.10）。
   * - W8.9：注入 getEmbedder 以支持语义 relevance；若未配置 DashScope key 则 relevance 自动 fallback 到关键词策略。
   * - W8.10：提供缓存 TTL + QPS 限流配置（默认 1h / 5 rps）。
   */
  private buildFetchContentDeps() {
    const cfg = vscode.workspace.getConfiguration('devSeeker.webResearch');
    const cacheTtlSec = cfg.get<number>('fetch.cacheTtlSec') ?? 3600;
    const rps = cfg.get<number>('fetch.qps') ?? 5;
    return {
      useJinaReader: cfg.get<boolean>('useJinaReader') ?? true,
      blocklist: cfg.get<string[]>('blocklist') ?? [],
      cacheTtlMs: cacheTtlSec * 1000,
      rps,
      getEmbedder: (): Embedder | undefined => {
        try {
          return this.buildEmbedderSync(vscode.workspace.getConfiguration('devSeeker'));
        } catch {
          return undefined;
        }
      },
    };
  }

  /**
   * context_overflow 恢复：常规 heavy 压缩 → 无效时做**紧急裁量**。
   *
   * 单轮长任务（一次 bash 输出几万字、几十次工具调用）下 heavy 丢不了整轮，
   * `savingsPercent` 为 0 → 旧代码直接降级到更大窗口的模型；现在先 trimToBudget，
   * 能压到 85% 以内就同模型重试。
   */
  private buildOverflowRetryMessages(
    priorMessages: readonly Message[],
    provider: IProvider,
  ): Message[] | null {
    const overflowLimits = this.readRequestLimits(provider.id, provider.contextWindow);
    const effectiveWindow = effectiveContextWindow(
      provider.contextWindow,
      overflowLimits?.maxRequestBytes,
    );
    const overflowReserve = resolveOutputReserve(16_384, effectiveWindow);
    const ctxManager = new ContextManager({
      contextWindow: effectiveWindow,
      outputReserve: overflowReserve,
      ...this.readCompactionPolicy(provider.id),
      tokenScale: () => this.getTokenCalibrator(provider.id, provider.modelId).ratio(),
    });
    const compressed = ctxManager.compress(priorMessages, 'heavy');
    if (compressed.savingsPercent > 0) return [...compressed.messages];
    const trimmed = ctxManager.trimToBudget(
      priorMessages,
      Math.max(1_024, effectiveWindow - overflowReserve),
    );
    const before = estimateTokens(priorMessages);
    if (estimateTokens(trimmed) >= before) return null;
    return trimmed;
  }

  /**
   * v2.8.3 · 团队成员（专家）System Prompt：共享 L0/L1/L2/L3 + AGENT.md 身份段。
   *
   * 为什么在派发时组装而不是物化进 AGENT.md：rules / skills / memory 都是运行时快照，
   * 物化时写死会过期。工具契约按**成员实际白名单**生成（skill 已放行、编辑类看 writeScope），
   * 避免提示词点名一个 schema 里不存在的工具。
   */
  private async buildTeamMemberSystemPrompt(args: {
    systemPrompt: string;
    agentType: string;
    writeScope?: readonly string[];
    /** v3.1.0 · 按 scope/职责生成的工作区域现状（repo map + code hints） */
    domainBrief?: string;
  }): Promise<string> {
    let skills: Skill[] = [];
    const skillLoader = this.getSkillLoader();
    if (skillLoader) {
      try {
        await skillLoader.load();
        skills = skillLoader.list();
      } catch (e) {
        log.warn({ err: String(e) }, 'memberPrompt(skills) failed; continue');
      }
    }

    let allRules: Rule[] = [];
    let selectedRules: Rule[] = [];
    const ruleLoader = this.getRuleLoader();
    if (ruleLoader) {
      try {
        await ruleLoader.load();
        allRules = ruleLoader.list();
        const activeFile = vscode.window.activeTextEditor
          ? vscode.workspace.asRelativePath(vscode.window.activeTextEditor.document.uri, false)
          : undefined;
        const recentFiles = vscode.workspace.textDocuments
          .filter((d) => d.uri.scheme === 'file')
          .slice(0, 20)
          .map((d) => vscode.workspace.asRelativePath(d.uri, false));
        if (allRules.length > 0) {
          selectedRules = selectForPrompt(allRules, {
            ...(activeFile !== undefined ? { activeFile } : {}),
            recentFiles,
          });
        }
        if (activeFile) {
          const nested = await ruleLoader.getAgentsMdForFile(activeFile);
          if (nested.length > 0) selectedRules = [...selectedRules, ...nested];
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'memberPrompt(rules) failed; continue');
      }
    }

    let memories: MemoryRecord[] = [];
    const memManager = this.getMemoryManager();
    if (memManager) {
      try {
        memories = await memManager.list();
      } catch (e) {
        log.warn({ err: String(e) }, 'memberPrompt(memory) failed; continue');
      }
    }

    // 成员工具契约：与 runner 的 toolFilter 同一判据（MEMBER_EXCLUSIVE_DENY + 委托黑名单）
    let toolContracts: string | undefined;
    try {
      const ctx: DelegateContext = {
        mode: 'team',
        role: 'worker',
        depth: 1,
        maxDepth: MAX_DELEGATION_DEPTH,
        ...(args.writeScope && args.writeScope.length > 0
          ? { writeScope: args.writeScope }
          : {}),
      };
      const schemas = this.toolRegistry.toToolSchemas(
        (tool) =>
          !MEMBER_EXCLUSIVE_DENY.includes(tool.name.toLowerCase()) &&
          !isDelegateBlockedFor(args.agentType, tool.name, ctx),
      );
      if (schemas.length > 0) toolContracts = buildToolContracts(schemas.map((s) => s.function));
    } catch (e) {
      log.warn({ err: String(e) }, 'memberPrompt(toolContracts) failed; continue');
    }

    const workspaceRoot = getPrimaryRootPath();
    const memberPrompt = args.domainBrief
      ? `${args.systemPrompt.trim()}\n\n${args.domainBrief}`
      : args.systemPrompt;
    return composeMemberSystemPrompt({
      memberPrompt,
      skills,
      selectedRules,
      allRules,
      memories,
      ...(toolContracts ? { toolContracts } : {}),
      nickname: this.getNickname(),
      ...(workspaceRoot ? { environmentBlock: buildEnvironmentBlock({ workspaceRoot }) } : {}),
    });
  }

  /**
   * v3.1.0 · 成员领域 brief：只注入该成员职责/scope 相关的代码骨架与检索命中，
   * 避免每个成员从零重新探索整个仓库；控制在固定字符预算内。
   */
  private async buildMemberDomainBrief(
    member: TeamMemberRecord,
  ): Promise<string | undefined> {
    const root = getPrimaryRootPath();
    if (!root) return undefined;
    const scope = member.scope ?? [];
    const query = [member.name, member.role, member.goal ?? '', ...scope]
      .filter((x) => x.trim().length > 0)
      .join(' ');
    const parts: string[] = [];

    // v3.1.0 · 团队名册：成员需要知道谁负责哪个域，才能跨域确认接口。
    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => (t.members ?? []).some((m) => m.id === member.id));
    if (team) {
      const roster = (team.members ?? []).map((m) => {
        const ws = (team.plan?.workstreams ?? []).find((w) => w.owner === m.name);
        return `- ${m.id === member.id ? '你' : m.name}（${m.role}）`
          + `${ws ? ` workstream=${ws.id}` : ''}`
          + `${ws?.ownedPaths?.length ? ` 路径=${ws.ownedPaths.join('、')}` : ''}`;
      }).join('\n');
      parts.push(
        `<team_roster>\n${roster}\n跨域接口/实现问题先找对应 owner（send_message）；`
        + '需要 Leader 裁决先用 request_clarification。\n</team_roster>',
      );
      // 群聊摘要：只带最近的讨论，避免把整个群历史塞进成员上下文。
      try {
        const db = this.sqliteDb;
        if (db) {
          const threadKey = `group--${this.teamReviewGroupId(team.teamId)}`;
          const page = new ThreadStore(db).getPage(threadKey, { limit: 8 });
          const digest = page.messages
            .filter((m) => m.kind !== 'system')
            .map((m) => `${m.sender.name}: ${m.content.text.replace(/\s+/g, ' ').slice(0, 300)}`)
            .join('\n');
          if (digest) parts.push(`<group_digest>\n${digest}\n</group_digest>`);
        }
      } catch {
        /* 群摘要失败不影响成员启动 */
      }
    }

    try {
      void this.getGraphIndex().catch(() => {});
      const gIdx = this.graphIndex;
      if (gIdx && gIdx.size() > 0) {
        // buildRepoMap 已返回带 <repo_map> 标签的完整文本，不能再包一层/硬切 5000
        // （旧实现会嵌套标签并截断在符号行中间）。用 token 预算控制长度即可。
        const repoMap = buildRepoMap(gIdx, { maxTokens: 1100 });
        if (repoMap.text) parts.push(repoMap.text);
      }
    } catch (e) {
      log.debug({ err: String(e), member: member.name }, 'member domainBrief(repoMap) skipped');
    }

    try {
      const fusion = this.fusionSearcher;
      if (fusion && fusion.getReadySourceCount() > 0 && !this.codeHintsCooldown.isCoolingDown()) {
        const fused = await withTimeout(fusion.search(query, 6), 2000);
        this.codeHintsCooldown.recordSuccess();
        if (fused.hits.length > 0) {
          const filled = await this.fillHintTexts(fused.hits, root);
          const hints = buildCodeHintsBlock(query, filled);
          if (hints) parts.push(hints.slice(0, 4500));
        }
      }
    } catch (e) {
      const isTimeout = /timeout after/i.test(String(e));
      this.codeHintsCooldown.recordFailure(isTimeout);
      log.debug({ err: String(e), member: member.name }, 'member domainBrief(codeHints) skipped');
    }

    if (parts.length === 0) return undefined;
    return [
      '<domain_brief>',
      `你的职责域：${member.role || member.name}`,
      scope.length > 0 ? `你的可写范围：${scope.join('、')}` : '你的可写范围：只读',
      '以下是你职责域相关的代码骨架/检索命中；动手前先核对调用方与现有实现，不要重复造已有能力。',
      parts.join('\n\n'),
      '</domain_brief>',
    ].join('\n');
  }

  /** Leader 身份判定（缺省调用视为 Leader，兼容旧工具调用/测试）。 */
  private isLeaderCaller(callerAgentId: string | undefined, leaderId: string): boolean {
    const caller = callerAgentId?.trim();
    return !caller || caller === 'leader' || caller === 'main' || caller === leaderId;
  }

  /**
   * 统一解析「当前执行中的团队 + 目标成员」。
   * assign_task / list_agents / wait_agent / interrupt_agent 共用，避免四套寻址逻辑漂移。
   */
  private resolveExecutingTeamMember(agentKey: string, callerAgentId?: string):
    | {
        ok: true;
        sessionId: string;
        team: TeamSnapshot;
        member: TeamMemberRecord;
        index: number;
        agentName: string;
      }
    | { ok: false; message: string } {
    const sessionId = this.currentSession?.id ?? 'default';
    if (!readCollabConfig().enabled || this.effectiveCollabMode() !== 'team') {
      return { ok: false, message: '仅在团队模式可用（当前不是团队）' };
    }
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0);
    if (!team?.members?.length) {
      return { ok: false, message: '当前没有执行中的团队或成员' };
    }
    if (!this.isLeaderCaller(callerAgentId, team.leaderId)) {
      return { ok: false, message: '只有主智能体可以使用成员调度/监督工具' };
    }
    const members = team.members;
    const key = agentKey.trim().toLowerCase();
    const index = members.findIndex(
      (m, i) =>
        m.id.toLowerCase() === key ||
        m.name.toLowerCase() === key ||
        m.role.toLowerCase() === key ||
        memberAgentName(team.teamId, i + 1).toLowerCase() === key,
    );
    if (index < 0) {
      return {
        ok: false,
        message: `未找到成员 "${agentKey}"。可用成员：${members.map((m) => m.name).join('、')}`,
      };
    }
    return {
      ok: true,
      sessionId,
      team,
      member: members[index]!,
      index,
      agentName: memberAgentName(team.teamId, index + 1),
    };
  }

  /** v3.1.0 · 健康监督：运行时长/队列/最近结束，供 list_agents 与 wait 超时使用。 */
  /** v3.4.0 · 当前会话里执行中的团队 id（测试锁/成员定义审计共用）。 */
  private currentExecutingTeamId(): string | undefined {
    return this.teamStore
      ?.list(this.currentSession?.id ?? 'default')
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0)
      ?.teamId;
  }

  /**
   * v3.4.0 · bash 重型测试命令的团队级互斥守卫。
   *
   * @param teamId 缺省取当前执行中团队；成员运行时必须显式传自己的 teamId。
   * @returns 拒绝原因；放行返回 null。
   */
  private guardTeamTestCommand(
    name: string,
    args: Record<string, unknown>,
    agentId: string,
    ownerName: string,
    teamId?: string,
  ): string | null {
    if (name.toLowerCase() !== 'bash') return null;
    const command = typeof args.command === 'string' ? args.command : '';
    if (!isHeavyTestCommand(command)) return null;
    const tid = teamId ?? this.currentExecutingTeamId();
    if (!tid) return null;
    const got = this.teamTestLocks.acquire(tid, agentId, ownerName, command, Date.now());
    if (got.ok) return null;
    const mins = Math.max(1, Math.ceil(got.heldMs / 60_000));
    return `已有 ${got.owner} 正在跑测试（已 ${mins}m，命令：${got.command.slice(0, 120)}）；`
      + '请等待其结束，或只运行任务指定的测试文件。';
  }

  /** v3.4.0 · 测试命令结束后释放锁（只释放持有者）。 */
  private releaseTeamTestCommand(
    name: string,
    args: Record<string, unknown>,
    agentId: string,
    teamId?: string,
  ): void {
    if (name.toLowerCase() !== 'bash') return;
    const command = typeof args.command === 'string' ? args.command : '';
    if (!isHeavyTestCommand(command)) return;
    const tid = teamId ?? this.currentExecutingTeamId();
    if (tid) this.teamTestLocks.release(tid, agentId);
  }

  private isTerminalMemberTaskState(state: string): boolean {
    return state === 'done' || state === 'accepted' || state === 'failed'
      || state === 'cancelled' || state === 'in_review';
  }

  private describeMemberHealth(team: TeamSnapshot): string {
    const store = this.getMemberTaskStore();
    const now = Date.now();
    const lines = (team.members ?? []).map((m) => {
      const runtime = this.memberRuntimes.get(m.id);
      const snap = runtime?.snapshot();
      const pending = store?.countPending(m.id) ?? 0;
      const currentRow = snap?.current ? store?.get(snap.current.id) : undefined;
      const stale = snap?.state === 'running'
        && !!currentRow
        && this.isTerminalMemberTaskState(currentRow.state);
      if (stale) {
        log.warn(
          { member: m.name, taskId: currentRow?.taskId, state: currentRow?.state },
          'member runtime still running after terminal task; requesting interrupt',
        );
        runtime?.interrupt('任务状态已终态，停止残留运行时', 'fail');
      }
      const audit = this.memberAgentAuditByAgent.get(m.id);
      const definition = audit && audit.status !== 'current' && audit.status !== 'future'
        ? `，定义=${audit.status}`
        : '';
      if (snap?.state === 'running' && !stale && snap.currentStartedAt) {
        const mins = Math.floor((now - snap.currentStartedAt) / 60_000);
        const idleMins = snap.lastEventAt ? Math.floor((now - snap.lastEventAt) / 60_000) : mins;
        const flag = idleMins >= 5
          ? `已 ${idleMins}m 无工具/轮次进展，建议询问或中断`
          : mins >= 10
            ? '长任务，建议询问进度或中断'
            : '执行中';
        return `${m.name}: running ${mins}m（${flag}，队列 ${snap.queued}${definition}）`;
      }
      if (snap?.state === 'paused') return `${m.name}: paused（队列 ${pending}${definition}）`;
      return `${m.name}: idle（待办 ${pending}${definition}）`;
    });
    return lines.join('\n');
  }

  /**
   * v3.1.0 · 成员视角的团队名册（不暴露 Leader 的任务板/邮箱细节）。
   */
  private buildMemberRoster(team: TeamSnapshot, self: TeamMemberRecord): string {
    const lines = [`团队：${team.name}  阶段：${team.phase}`, ''];
    for (const m of team.members ?? []) {
      const ws = (team.plan?.workstreams ?? []).find((w) => w.owner === m.name);
      const runtime = this.memberRuntimes.get(m.id);
      const status = runtime?.snapshot().state ?? (m.state === 'paused' ? 'paused' : 'inactive');
      lines.push(
        `- ${m.id === self.id ? '你' : m.name}（${m.role}）`
        + `${ws ? ` workstream=${ws.id}` : ''}`
        + `${ws?.ownedPaths?.length ? ` 路径=${ws.ownedPaths.join('、')}` : ''}`
        + ` 状态=${status}`,
      );
    }
    const selfWs = (team.plan?.workstreams ?? []).find((w) => w.owner === self.name);
    lines.push(
      '',
      `你的域：${self.role}${selfWs ? `；workstream=${selfWs.id}` : ''}`
      + `${selfWs?.ownedPaths?.length ? `；路径=${selfWs.ownedPaths.join('、')}` : ''}`,
      '跨域接口/实现问题先 send_message 给对应 owner；需要 Leader 裁决/澄清用 request_clarification。',
    );
    return lines.join('\n');
  }

  /**
   * v2.10.0 · list_agents：Leader 查看成员实时状态与任务板容量，不激活任何成员。
   */
  private async handleListAgents(req: {
    includeInactive: boolean;
    callerAgentId?: string;
  }): Promise<ListAgentsOutcome> {
    if (!readCollabConfig().enabled || this.effectiveCollabMode() !== 'team') {
      return { ok: false, message: 'list_agents 仅在团队模式可用（当前不是团队）' };
    }
    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0);
    if (!team?.members?.length) {
      return { ok: false, message: '当前没有执行中的团队或成员' };
    }
    const caller = req.callerAgentId?.trim();
    // v3.1.0 · 成员也可以发现队友，但只返回本团队名册（不含 Leader 的任务板细节）。
    if (caller && !this.isLeaderCaller(caller, team.leaderId)) {
      const self = team.members.find(
        (m) => m.id === caller || m.name === caller || m.role === caller,
      );
      if (!self) return { ok: false, message: '当前调用者不是该团队成员' };
      return { ok: true, message: this.buildMemberRoster(team, self) };
    }
    if (!this.isLeaderCaller(req.callerAgentId, team.leaderId)) {
      return { ok: false, message: '只有主智能体可以列出成员状态' };
    }
    // v3.4.0 · 列表同时给出成员定义状态；这里只审计，不产生写盘副作用
    this.auditTeamMemberAgents(team);
    const store = this.getMemberTaskStore();
    const limit = readCollabConfig().maxSubAgents;
    let running = 0;
    const lines: string[] = [
      `团队：${team.name}（${team.teamId}）  阶段：${team.phase}  容量：${team.members.length}/${limit}`,
    ];
    for (const member of team.members) {
      const runtime = this.memberRuntimes.get(member.id);
      const snap = runtime?.snapshot();
      const pending = store?.countPending(member.id) ?? 0;
      const descriptor = store?.loadDescriptor(member.id);
      const rows = store?.list(member.id, 200) ?? [];
      const currentRow = snap?.current
        ? rows.find((r) => r.taskId === snap.current?.id) ?? store?.get(snap.current.id)
        : undefined;
      const stale = snap?.state === 'running'
        && !!currentRow
        && this.isTerminalMemberTaskState(currentRow.state);
      if (stale) {
        log.warn(
          { member: member.name, taskId: currentRow?.taskId, state: currentRow?.state },
          'member runtime still running after terminal task; requesting interrupt',
        );
        runtime?.interrupt('任务状态已终态，停止残留运行时', 'fail');
      }
      const isRunning = snap?.state === 'running' && !stale;
      if (isRunning) running += 1;
      const queuedRows = rows.filter((r) => r.state === 'queued');
      const blocked = queuedRows.filter(
        (r) => r.blockedBy.length > 0 && store && !store.areDependenciesDone(r),
      );
      if (!req.includeInactive && !isRunning && pending === 0) continue;
      const live = isRunning
        ? (rows.find((r) => r.taskId === snap?.current?.id)?.state === 'waiting_clarification'
            ? 'waiting clarification'
            : `running${snap?.currentStartedAt ? ` ${Math.floor((Date.now() - snap.currentStartedAt) / 60_000)}m` : ''}${snap?.current ? `：${snap.current.prompt.split('\n')[0]?.slice(0, 80) ?? ''}` : ''}`)
        : snap?.state === 'paused'
          ? 'paused'
          : member.state === 'paused'
            ? 'paused（模式切换）'
            : runtime
              ? 'idle'
              : '未激活（无运行时）';
      const scope = member.scope && member.scope.length > 0 ? member.scope.join('、') : '只读';
      const audit = this.memberAgentAuditByAgent.get(member.id);
      lines.push(
        `- ${member.name}（${member.role}） id=${member.id} 状态=${live} `
        + `待办=${pending}（排队 ${queuedRows.length}，阻塞 ${blocked.length}） scope=${scope}`,
      );
      if (audit) {
        lines.push(
          `  定义：${audit.status}（模板 ${audit.template ?? '无'}`
          + `${audit.version !== undefined ? ` v${audit.version}` : ''}）`
          + `${audit.status !== 'current' ? ` — ${audit.message}` : ''}`,
        );
      }
      if (blocked.length > 0) {
        lines.push(`  阻塞任务：${blocked.map((r) => `${r.taskId}←[${r.blockedBy.join(',')}]`).join('；')}`);
      }
      if (descriptor) {
        lines.push(
          `  快照：agent=${descriptor.agentName} provider=${descriptor.providerId ?? '?'} `
          + `prompt=${descriptor.promptLength ?? '?'} 创建于 ${new Date(descriptor.createdAt).toISOString()}`,
        );
      }
    }
    const board = store?.listTeam(team.teamId) ?? [];
    const reviewRound = this.getReviewRoundStore()
      ?.listActiveByTeam(team.teamId)
      .find((r) => isActiveReviewRoundStatus(r.status));
    if (reviewRound) {
      lines.push(`评审：${formatReviewRoundBrief(reviewRound)}`);
    }
    const testLock = this.teamTestLocks.get(team.teamId);
    if (testLock) {
      lines.push(
        `测试锁：${testLock.ownerName} 正在运行 ${testLock.command.slice(0, 100)}`
        + `（已 ${Math.max(1, Math.ceil((Date.now() - testLock.acquiredAt) / 60_000))}m）`,
      );
    }
    const count = (state: string): number => board.filter((t) => t.state === state).length;
    lines.push(
      `任务板：pending=${count('queued') + count('running') + count('waiting_clarification')} `
      + `(queued=${count('queued')}, running=${count('running')}, waiting=${count('waiting_clarification')}, `
      + `done=${count('done')}, failed=${count('failed')}, cancelled=${count('cancelled')})`,
    );
    const reviewed = board.filter((t) => !!t.review).length;
    if (reviewed > 0) lines.push(`评审：${reviewed} 个任务已有 reviewer 结论`);
    const capacity = running < limit ? '可继续派发' : '已满（需等待成员空闲）';
    lines.push(`容量：running=${running}/${limit}，${capacity}`);
    return { ok: true, message: lines.join('\n') };
  }

  /**
   * v2.10.0 · wait_agent：等待下一条成员消息，或 drain 整个团队。
   *
   * 只读邮箱/任务板，不消费、不启动成员；超时返回 timedOut=true。
   */
  private async handleWaitAgent(req: {
    agent?: string;
    timeoutMs: number;
    drainAll: boolean;
    signal: AbortSignal;
    callerAgentId?: string;
  }): Promise<WaitAgentOutcome> {
    if (!readCollabConfig().enabled || this.effectiveCollabMode() !== 'team') {
      return { ok: false, message: 'wait_agent 仅在团队模式可用（当前不是团队）' };
    }
    const team = this.teamStore
      ?.list(this.currentSession?.id ?? 'default')
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0);
    if (!team?.members?.length) {
      return { ok: false, message: '当前没有执行中的团队或成员' };
    }
    if (!this.isLeaderCaller(req.callerAgentId, team.leaderId)) {
      return { ok: false, message: '只有主智能体可以等待成员进度' };
    }
    const db = this.sqliteDb;
    if (!db) return { ok: false, message: '会话库不可用，无法读取邮箱' };

    let target: TeamMemberRecord | undefined;
    if (req.agent) {
      const hit = this.resolveExecutingTeamMember(req.agent, req.callerAgentId);
      if (!hit.ok) return { ok: false, message: hit.message };
      target = hit.member;
    }
    const store = this.getMemberTaskStore();
    if (req.drainAll && !store) {
      return { ok: false, message: '任务板不可用，无法判断团队是否完成' };
    }
    const mailbox = new Mailbox(db, true);
    const deadline = Date.now() + req.timeoutMs;
    const sleep = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = setTimeout(done, ms);
        const onAbort = (): void => done();
        function done(): void {
          clearTimeout(timer);
          req.signal.removeEventListener('abort', onAbort);
          resolve();
        }
        req.signal.addEventListener('abort', onAbort, { once: true });
      });

    const hasMessage = (): boolean => {
      const inbox = mailbox.pendingByThread('leader');
      if (!target) return inbox.total > 0;
      return inbox.byThread.some((t) => t.threadKey.includes(target!.id));
    };
    const drained = (): boolean =>
      !!store
      && store.countOpenTeam(team.teamId) === 0
      && this.memberRuntimes.allIdle();

    if (req.drainAll) {
      this.releaseReadyMemberTasks(team.teamId);
      while (!req.signal.aborted && !drained() && Date.now() < deadline) {
        this.releaseReadyMemberTasks(team.teamId);
        await sleep(Math.min(250, Math.max(25, deadline - Date.now())));
      }
      if (req.signal.aborted) return { ok: false, message: '等待已取消' };
      const pending = store?.countOpenTeam(team.teamId) ?? 0;
      if (drained()) {
        return { ok: true, message: '团队成员已全部空闲，任务板没有未完成任务。' };
      }
      return {
        ok: true,
        timedOut: true,
        message:
          `等待超时：仍有 ${pending} 个未完成任务`
          + `${this.memberRuntimes.allIdle() ? '（成员已空闲但任务板有阻塞/排队）' : '（成员仍在执行）'}。\n`
          + this.describeMemberHealth(team),
      };
    }

    while (!req.signal.aborted && !hasMessage() && Date.now() < deadline) {
      await sleep(Math.min(500, Math.max(25, deadline - Date.now())));
    }
    if (req.signal.aborted) return { ok: false, message: '等待已取消' };
    if (hasMessage()) {
      return {
        ok: true,
        message: target
          ? `${target.name} 有新消息/汇报进入你的邮箱（不会自动消费，下一轮边界处理）。`
          : '有新成员消息/汇报进入你的邮箱（不会自动消费，下一轮边界处理）。',
      };
    }
    return {
      ok: true,
      timedOut: true,
      message: `等待超时：本次没有收到成员消息。\n${this.describeMemberHealth(team)}`,
    };
  }

  /**
   * v2.10.0 · interrupt_agent：停止成员当前任务，保留队列。
   */
  private async handleInterruptAgent(req: {
    agent: string;
    reason?: string;
    disposition?: 'fail' | 'review';
    callerAgentId?: string;
  }): Promise<InterruptAgentOutcome> {
    const hit = this.resolveExecutingTeamMember(req.agent, req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    const { member, team } = hit;
    const runtime = this.memberRuntimes.get(member.id);
    if (!runtime) {
      return { ok: false, message: `${member.name} 当前没有运行时/正在执行的任务` };
    }
    const before = runtime.snapshot();
    if (before.state !== 'running' || !before.current) {
      return { ok: false, message: `${member.name} 当前没有正在执行的任务（状态：${before.state}）` };
    }
    const disposition = req.disposition ?? 'fail';
    const ok = runtime.interrupt(req.reason, disposition);
    if (!ok) {
      return { ok: false, message: `中断 ${member.name} 失败（任务可能刚好结束）` };
    }
    const headline = before.current.prompt.split('\n')[0]?.slice(0, 100) ?? before.current.id;
    log.info(
      { member: member.name, taskId: before.current.id, reason: req.reason ?? '', disposition },
      'interrupt_agent requested',
    );
    this.pushTeams(team.sessionId);
    return {
      ok: true,
      message:
        `已中断 ${member.name} 当前任务：${headline}。`
        + (disposition === 'review'
          ? '若任务已有改动，将进入 in_review 并由你接管验收（verify_task(leaderTakeover=true)）；'
            + '没有改动则仍按失败结算。队列中的后续任务保留。'
          : '当前任务会以中断/失败结算，队列中的后续任务保留。'),
    };
  }

  /** v3.1.0 · 解析当前成员正在执行的任务（证据/评审工具用）。 */
  private resolveCallerMemberTask(callerAgentId?: string):
    | {
        ok: true;
        sessionId: string;
        team: TeamSnapshot;
        member: TeamMemberRecord;
        taskId: string;
        row: MemberTaskRow;
      }
    | { ok: false; message: string } {
    if (!readCollabConfig().enabled || this.effectiveCollabMode() !== 'team') {
      return { ok: false, message: '仅在团队模式可用' };
    }
    const caller = callerAgentId?.trim();
    if (!caller || caller === 'leader' || caller === 'main') {
      return { ok: false, message: '只有团队成员可以提交任务证据/评审结论' };
    }
    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0);
    if (!team) return { ok: false, message: '当前没有执行中的团队' };
    const member = (team.members ?? []).find(
      (m) => m.id === caller || m.name === caller || m.role === caller,
    );
    if (!member) return { ok: false, message: '当前调用者不是该团队成员' };
    const runtime = this.memberRuntimes.get(member.id);
    const taskId = runtime?.snapshot().current?.id;
    if (!taskId) return { ok: false, message: '当前没有正在执行的成员任务' };
    const row = this.getMemberTaskStore()?.get(taskId);
    if (!row) return { ok: false, message: '当前任务未持久化，无法提交证据/评审' };
    return { ok: true, sessionId, team, member, taskId, row };
  }

  /** v3.2.0 · 任务板调用者解析：Leader 全量；成员只能看自己。 */
  private resolveTeamTaskBoardCaller(callerAgentId?: string):
    | {
        ok: true;
        team: TeamSnapshot;
        isLeader: boolean;
        member?: TeamMemberRecord;
      }
    | { ok: false; message: string } {
    if (!readCollabConfig().enabled || this.effectiveCollabMode() !== 'team') {
      return { ok: false, message: '仅在团队模式可用' };
    }
    const caller = callerAgentId?.trim();
    const team = this.teamStore
      ?.list(this.currentSession?.id ?? 'default')
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0);
    if (!team) return { ok: false, message: '当前没有执行中的团队' };
    if (this.isLeaderCaller(caller, team.leaderId)) {
      return { ok: true, team, isLeader: true };
    }
    if (!caller) return { ok: false, message: '缺少调用者身份' };
    const member = (team.members ?? []).find(
      (m) => m.id === caller || m.name === caller || m.role === caller,
    );
    if (!member) return { ok: false, message: '当前调用者不是该团队成员' };
    return { ok: true, team, isLeader: false, member };
  }

  private formatTaskRow(row: MemberTaskRow): string {
    const head = row.prompt.split('\n')[0]?.slice(0, 100) ?? row.taskId;
    const evidence = row.meta.verification && typeof row.meta.verification === 'object'
      ? 'evidence=yes'
      : 'evidence=no';
    const review = row.review ? `review=${row.review.verdict}` : 'review=none';
    const confirm = row.meta.confirmation && typeof row.meta.confirmation === 'object'
      ? `confirm=${(row.meta.confirmation as Record<string, unknown>).status ?? 'unknown'}`
      : 'confirm=none';
    return `${row.taskId} [${row.state}] owner=${row.memberName} ${evidence} ${review} ${confirm} — ${head}`;
  }

  private async handleTeamTaskList(req: {
    callerAgentId?: string;
    status?: string;
    agent?: string;
    limit: number;
  }): Promise<TeamTaskListOutcome> {
    const hit = this.resolveTeamTaskBoardCaller(req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    const store = this.getMemberTaskStore();
    if (!store) return { ok: false, message: '任务板不可用' };
    let rows = store.listTeam(hit.team.teamId, 500);
    if (!hit.isLeader) {
      rows = rows.filter((r) => r.agentId === hit.member!.id);
    } else if (req.agent) {
      const owner = (hit.team.members ?? []).find(
        (m) => m.id === req.agent || m.name === req.agent || m.role === req.agent,
      );
      if (owner) rows = rows.filter((r) => r.agentId === owner.id);
    }
    if (req.status) rows = rows.filter((r) => r.state === req.status);
    const open = store.countOpenTeam(hit.team.teamId);
    const shown = rows.slice(0, req.limit);
    return {
      ok: true,
      message: [
        `团队任务板：open=${open}（包含待验收 done / 待处理 failed）`,
        ...(shown.length > 0 ? shown.map((r) => this.formatTaskRow(r)) : ['（没有匹配任务）']),
      ].join('\n'),
    };
  }

  private async handleTeamTaskGet(req: {
    callerAgentId?: string;
    taskId: string;
  }): Promise<TeamTaskGetOutcome> {
    const hit = this.resolveTeamTaskBoardCaller(req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    const row = this.getMemberTaskStore()?.get(req.taskId);
    if (!row || row.teamId !== hit.team.teamId) {
      return { ok: false, message: `任务 ${req.taskId} 不存在或不属于当前团队` };
    }
    if (!hit.isLeader && row.agentId !== hit.member!.id) {
      return { ok: false, message: '成员只能查看自己的任务' };
    }
    const changedFiles = Array.isArray(row.meta.changedFiles)
      ? (row.meta.changedFiles as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const confirmation = row.meta.confirmation && typeof row.meta.confirmation === 'object'
      ? row.meta.confirmation as Record<string, unknown>
      : undefined;
    const verification = row.meta.verification && typeof row.meta.verification === 'object'
      ? row.meta.verification as Record<string, unknown>
      : undefined;
    const verificationCheck = row.meta.verificationCheck && typeof row.meta.verificationCheck === 'object'
      ? row.meta.verificationCheck as Record<string, unknown>
      : undefined;
    return {
      ok: true,
      message: [
        `任务 ${row.taskId}`,
        `状态：${row.state}  owner：${row.memberName}  revision：${row.revision}`,
        `创建：${new Date(row.createdAt).toISOString()}`,
        `任务：${row.prompt}`,
        row.blockedBy.length > 0 ? `依赖：${row.blockedBy.join('、')}` : '',
        row.resultSummary ? `结果摘要：${row.resultSummary}` : '',
        row.error ? `错误/驳回原因：${row.error}` : '',
        changedFiles.length > 0 ? `变更文件：${changedFiles.join('、')}` : '变更文件：无',
        confirmation ? `任务确认：${String(confirmation.status ?? 'unknown')}` : '任务确认：无',
        confirmation && typeof confirmation.understanding === 'string'
          ? `确认理解：${confirmation.understanding}`
          : '',
        confirmation && Array.isArray(confirmation.plan)
          ? `确认计划：${(confirmation.plan as unknown[]).map((x) => String(x)).join('；')}`
          : '',
        confirmation && Array.isArray(confirmation.files) && confirmation.files.length > 0
          ? `确认涉及文件：${(confirmation.files as unknown[]).map((x) => String(x)).join('、')}`
          : '',
        confirmation && Array.isArray(confirmation.risks) && confirmation.risks.length > 0
          ? `确认风险：${(confirmation.risks as unknown[]).map((x) => String(x)).join('；')}`
          : '',
        verification ? `验收证据：${JSON.stringify(verification)}` : '验收证据：无',
        verificationCheck ? `验证检查：${JSON.stringify(verificationCheck)}` : '验证检查：未执行 verify_task',
        row.review ? `评审：${JSON.stringify(row.review)}` : '评审：无',
      ].filter(Boolean).join('\n'),
    };
  }

  private async handleTeamTaskUpdate(req: {
    callerAgentId?: string;
    taskId: string;
    action: 'accept' | 'reject' | 'reopen' | 'cancel';
    reason?: string;
    expectedRevision?: number;
  }): Promise<TeamTaskUpdateOutcome> {
    const hit = this.resolveTeamTaskBoardCaller(req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    if (!hit.isLeader) return { ok: false, message: '只有主智能体可以验收/驳回任务' };
    const store = this.getMemberTaskStore();
    if (!store) return { ok: false, message: '任务板不可用' };
    const row = store.get(req.taskId);
    if (!row || row.teamId !== hit.team.teamId) {
      return { ok: false, message: `任务 ${req.taskId} 不存在或不属于当前团队` };
    }
    const now = Date.now();
    // 终态幂等：重复 accept/cancel 直接成功，避免 Leader 在 revision 重试循环里空转
    if (req.action === 'accept' && row.state === 'accepted') {
      return { ok: true, message: '任务已验收（幂等，无需重复）' };
    }
    if (req.action === 'cancel' && row.state === 'cancelled') {
      return { ok: true, message: '任务已取消（幂等，无需重复）' };
    }
    let ok = false;
    if (req.action === 'accept') {
      const check = row.meta.verificationCheck && typeof row.meta.verificationCheck === 'object'
        ? row.meta.verificationCheck as Record<string, unknown>
        : undefined;
      if (
        check?.passed !== true
        || typeof check.checkedRevision !== 'number'
        || check.checkedRevision + 1 !== row.revision
      ) {
        return {
          ok: false,
          message: '验收前请先调用 verify_task 并在任务未变化时立即 accept（验证结果过期或缺失）',
        };
      }
      ok = store.accept(req.taskId, now, req.expectedRevision);
    } else if (req.action === 'reject') {
      if (!req.reason?.trim()) return { ok: false, message: 'reject 必须提供 reason' };
      ok = store.requestChanges(req.taskId, req.reason.trim(), now, req.expectedRevision);
    } else if (req.action === 'cancel') {
      if (row.state === 'running') {
        return {
          ok: false,
          message: '任务正在执行：请先 interrupt_agent 停止，再 cancel；避免与执行器结算竞争',
        };
      }
      ok = store.cancel(req.taskId, now, req.expectedRevision);
      if (ok && req.reason?.trim()) {
        try {
          store.patchMeta(req.taskId, { cancelReason: req.reason.trim() });
        } catch {
          /* 原因写入失败不影响取消 */
        }
      }
    } else {
      ok = store.reopen(req.taskId, req.expectedRevision);
    }
    if (!ok) return { ok: false, message: '任务状态或 revision 已变化，更新失败' };
    // v3.4.0 · 验收后依赖已满足（accepted），立即释放下游排队任务
    if (req.action === 'accept') this.releaseReadyMemberTasks(hit.team.teamId);
    if (req.action === 'reopen') {
      const updated = store.get(req.taskId);
      let runtime = updated ? this.memberRuntimes.get(updated.agentId) : undefined;
      if (updated && !runtime) {
        const owner = (hit.team.members ?? []).find((m) => m.id === updated.agentId);
        if (owner) runtime = await this.ensureRuntimeForTeamMember(hit.team, owner);
      }
      if (
        updated
        && runtime
        && !runtime.has(updated.taskId)
        && store.areDependenciesDone(updated)
      ) {
        runtime.submit({
          id: updated.taskId,
          prompt: updated.prompt,
          kind: updated.kind,
          createdAt: updated.createdAt,
          delivery: 'parent',
          ...(Object.keys(updated.meta).length > 0 ? { meta: updated.meta } : {}),
        });
      }
    }
    this.pushTeams(hit.team.sessionId);
    return {
      ok: true,
      message: req.action === 'accept'
        ? `已验收 ${req.taskId}`
        : req.action === 'reject'
          ? `已驳回 ${req.taskId}，等待重新派发修复`
          : req.action === 'cancel'
            ? `已取消 ${req.taskId}，不再阻塞收口`
            : `已重新排队 ${req.taskId}`,
    };
  }

  /** v3.4.0 · 刷新成员 AGENT.md（保留任务板/历史），不重建团队。 */
  private async handleRefreshMemberAgents(req: {
    callerAgentId?: string;
    agent?: string;
    overwriteModified: boolean;
  }): Promise<RefreshMemberAgentsOutcome> {
    const hit = this.resolveTeamTaskBoardCaller(req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    if (!hit.isLeader) return { ok: false, message: '只有主智能体可以刷新成员定义' };
    if (!hit.team.plan) return { ok: false, message: '当前团队没有可用的组织方案' };
    const root = getPrimaryRootPath();
    if (!root) return { ok: false, message: '未打开工作区，无法刷新成员定义' };

    // 只处理本次选中的成员；未选中的手改/旧模板保持原样
    const specs = this.buildTeamMemberAgentSpecs(hit.team);
    const members = hit.team.members ?? [];
    let targets = specs.map((spec, i) => ({ spec, member: members[i] }));
    if (req.agent) {
      const needle = req.agent.trim();
      const matched = targets.filter(({ spec, member }) =>
        spec.agentName === needle
        || member?.id === needle
        || member?.name === needle
        || member?.role === needle);
      if (matched.length === 0) return { ok: false, message: `未找到成员：${needle}` };
      targets = matched;
    }

    const updated: string[] = [];
    const skipped: string[] = [];
    const blocked: string[] = [];
    const failed: string[] = [];
    for (const { spec, member } of targets) {
      const audit = inspectMemberAgentDefinition({ root, spec });
      if (audit.status === 'current' || audit.status === 'future') {
        skipped.push(spec.agentName);
        continue;
      }
      if (audit.needsAttention && !req.overwriteModified) {
        blocked.push(`${spec.agentName}（${audit.status}：${audit.message}）`);
        continue;
      }
      if (audit.needsAttention) {
        log.warn(
          { teamId: hit.team.teamId, agent: spec.agentName, status: audit.status },
          'refresh_member_agents overwrites modified AGENT.md',
        );
      }
      try {
        writeMemberAgentDefinition(root, spec);
      } catch (e) {
        failed.push(`${spec.agentName}：${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      updated.push(spec.agentName);
      if (member) {
        const runtime = this.memberRuntimes.get(member.id);
        if (runtime && runtime.snapshot().state !== 'running') {
          this.memberRuntimes.dispose(member.id);
          this.releaseMemberResources(member.id);
        }
        this.memberRuntimeSignatures.delete(member.id);
      }
    }

    if (updated.length > 0) {
      this.agentLoader?.invalidate();
      this.auditTeamMemberAgents(hit.team);
      this.pushTeams(hit.team.sessionId);
    }

    const lines = [
      `成员定义刷新：更新 ${updated.length} 个${updated.length ? `（${updated.join('、')}）` : ''}；`
        + `跳过 ${skipped.length} 个（已是当前版本）`,
      blocked.length > 0
        ? `未覆盖 ${blocked.length} 个手改/未知定义：\n- ${blocked.join('\n- ')}\n`
          + '如确认要覆盖，请再调用 refresh_member_agents(overwriteModified=true)。'
        : '',
      failed.length > 0
        ? `写入失败 ${failed.length} 个：\n- ${failed.join('\n- ')}`
        : '',
      updated.length > 0
        ? '运行时会在下一次派发时按新定义自动重建；任务板与历史保持不变。'
        : '',
    ].filter(Boolean);
    return { ok: failed.length === 0, message: lines.join('\n') };
  }

  /** v3.2.0 · Leader 结构化团队工作简报。 */
  private async handleReportTeamBrief(req: {
    callerAgentId?: string;
    summary: string;
    workstreams: string[];
    files?: string[];
    tests?: string[];
    risks?: string[];
    next?: string[];
  }): Promise<ReportTeamBriefOutcome> {
    const hit = this.resolveTeamTaskBoardCaller(req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    if (!hit.isLeader) return { ok: false, message: '只有主智能体可以输出团队简报' };
    const lines = [
      `## 团队工作简报 · ${hit.team.name}`,
      '',
      `**结论**：${req.summary}`,
      '',
      '**工作流**',
      ...req.workstreams.map((w) => `- ${w}`),
      ...(req.files?.length ? ['', '**改动文件**', ...req.files.map((f) => `- ${f}`)] : []),
      ...(req.tests?.length ? ['', '**测试/验证**', ...req.tests.map((t) => `- ${t}`)] : []),
      ...(req.risks?.length ? ['', '**风险/未决项**', ...req.risks.map((r) => `- ${r}`)] : []),
      ...(req.next?.length ? ['', '**下一步**', ...req.next.map((n) => `- ${n}`)] : []),
    ];
    return { ok: true, message: lines.join('\n') };
  }

  /**
   * v3.2.0 · 每次派发时的任务级代码提示：按 relevantPaths/任务文本检索，
   * 避免成员只依赖 runtime 创建时的旧 domain brief。
   */
  private async buildTaskBrief(
    relevantPaths: readonly string[],
    queryText: string,
  ): Promise<string | undefined> {
    if (relevantPaths.length === 0) return undefined;
    const root = getPrimaryRootPath();
    if (!root) return undefined;
    const query = `${queryText} ${relevantPaths.join(' ')}`.trim();
    try {
      const fusion = this.fusionSearcher;
      if (!fusion || fusion.getReadySourceCount() === 0) return undefined;
      const fused = await withTimeout(fusion.search(query, 5), 2000);
      if (fused.hits.length === 0) return undefined;
      const filled = await this.fillHintTexts(fused.hits, root);
      const hints = buildCodeHintsBlock(query, filled);
      if (!hints) return undefined;
      return [
        '<task_brief>',
        `重点路径：${relevantPaths.join('、')}`,
        '以下是本任务相关的代码命中；先核对当前实现/调用方，再修改。',
        hints.slice(0, 4000),
        '</task_brief>',
      ].join('\n');
    } catch (e) {
      log.debug({ err: String(e) }, 'buildTaskBrief failed');
      return undefined;
    }
  }

  /** v3.3.0 · 执行 git 命令并捕获结果（用于 verify_task）。 */
  private gitCapture(args: string[], cwd: string): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
      execFile('git', args, { cwd, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        const out = `${stdout ?? ''}${stderr ?? ''}`.trim();
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, out });
      });
    });
  }

  /** v3.3.0 · 执行任务的 testCommand（有界超时 + 输出截断）。 */
  private runVerificationCommand(command: string, cwd: string): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
      exec(command, { cwd, timeout: 180_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        const out = `${stdout ?? ''}${stderr ?? ''}`.trim();
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, out: out.slice(-4000) });
      });
    });
  }

  /**
   * v3.3.0 · Leader 低成本验证：scope/diff/evidence/test/review。
   */
  private async handleVerifyTask(req: {
    callerAgentId?: string;
    taskId: string;
    runTests: boolean;
    leaderTakeover?: boolean;
    leaderOwnedPaths?: string[];
  }): Promise<VerifyTaskOutcome> {
    const hit = this.resolveTeamTaskBoardCaller(req.callerAgentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    if (!hit.isLeader) return { ok: false, message: '只有主智能体可以验证交付' };
    const store = this.getMemberTaskStore();
    if (!store) return { ok: false, message: '任务板不可用' };
    const row = store.get(req.taskId);
    if (!row || row.teamId !== hit.team.teamId) {
      return { ok: false, message: `任务 ${req.taskId} 不存在或不属于当前团队` };
    }
    const meta = row.meta;
    const isReviewTask = meta.review === true || typeof meta.reviewOf === 'string';
    const metaFiles = Array.isArray(meta.changedFiles)
      ? (meta.changedFiles as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const verification = meta.verification && typeof meta.verification === 'object'
      ? meta.verification as Record<string, unknown>
      : undefined;
    const evidenceFiles = verification && Array.isArray(verification.files)
      ? (verification.files as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const changedFiles = [...new Set([...metaFiles, ...evidenceFiles])];
    // v3.9.4 · git diff / tier / 指纹只看工作区内文件；工作区外文件走 scope 认领审计
    const { internal: internalChangedFiles } = partitionVerifyFiles(changedFiles);
    const interfaces = Array.isArray(meta.interfaces)
      ? (meta.interfaces as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const testCommand = typeof meta.testCommand === 'string' ? meta.testCommand : '';
    const tier = classifyVerificationTier({
      changedFiles: internalChangedFiles,
      interfaces,
      ...(testCommand ? { testCommand } : {}),
      prompt: row.prompt,
    });

    const member = (hit.team.members ?? []).find((m) => m.id === row.agentId);
    const allowedScope = member?.scope?.length ? member.scope : [];
    const root = getPrimaryRootPath();
    // v3.9.3 · 越界豁免：Leader 显式传入 + 当前 session 中 Leader 实际成功写入的路径
    const explicitOwned: string[] = [];
    const rawOwned = Array.isArray(req.leaderOwnedPaths) ? req.leaderOwnedPaths : [];
    for (const raw of rawOwned) {
      const trimmed = String(raw ?? '').trim();
      if (!trimmed) continue;
      const rel = normalizeRelPath(root ? toWorkspaceRelPath(trimmed, root) : trimmed);
      if (!rel || rel.includes('\0')) {
        return { ok: false, message: `leaderOwnedPaths 含非法路径：${trimmed}` };
      }
      // v3.9.4 · 工作区外临时路径（如 ../../tmp/...）不再整单拒绝；作用域评估会单列 externalFiles 审计
      explicitOwned.push(rel);
    }
    const sessionId = this.currentSession?.id ?? 'default';
    const leaderEdits = this.leaderEditedPathsBySession?.get(sessionId);
    const autoOwned = leaderEdits
      ? [...leaderEdits.entries()]
          .filter(([, editedAt]) => editedAt >= row.createdAt)
          .map(([p]) => p)
      : [];
    const scopeEval = evaluateVerifyScope({
      changedFiles,
      allowedScope,
      leaderOwnedPaths: [...new Set([...autoOwned, ...explicitOwned])],
    });
    const scopeOk = scopeEval.scopeOk;

    let diffOk = true;
    let diffStat = '';
    if (root && internalChangedFiles.length > 0) {
      const repo = await this.gitCapture(['rev-parse', '--is-inside-work-tree'], root);
      if (repo.code === 0 && repo.out.includes('true')) {
        const check = await this.gitCapture(['diff', '--check', '--', ...internalChangedFiles], root);
        const stat = await this.gitCapture(['diff', '--stat', '--', ...internalChangedFiles], root);
        diffOk = check.code === 0;
        diffStat = stat.out.slice(0, 4000);
      }
    }

    const expectedFingerprint = typeof verification?.evidenceFingerprint === 'string'
      ? verification.evidenceFingerprint
      : undefined;
    const evidenceFileSet = new Set(evidenceFiles);
    const evidenceCoversChanges = evidenceFiles.length > 0
      && changedFiles.length === evidenceFiles.length
      && changedFiles.every((f) => evidenceFileSet.has(f));
    const fingerprintTargets = partitionVerifyFiles(
      evidenceFiles.length > 0 ? evidenceFiles : changedFiles,
    ).internal;
    const currentFingerprint = this.fingerprintFiles(fingerprintTargets);
    // v3.4.0 · Leader 接管：成员被中断、来不及提交证据时，用当前工作树作为证据来源。
    // 仅对 interruptedByLeader 的 in_review 任务生效，且必须由 Leader 显式传 leaderTakeover。
    const leaderTakeover = req.leaderTakeover === true
      && row.state === 'in_review'
      && meta.interruptedByLeader === true
      && changedFiles.length > 0;
    const evidenceFresh = changedFiles.length === 0
      || leaderTakeover
      || (evidenceCoversChanges && !!expectedFingerprint && expectedFingerprint === currentFingerprint);
    const evidenceSource = leaderTakeover
      ? 'leader-takeover'
      : evidenceCoversChanges ? 'member' : evidenceFiles.length > 0 ? 'member-stale' : 'none';

    let testsPassed = true;
    let testExitCode: number | undefined;
    let testTail = '';
    if (isReviewTask) {
      // 只读评审任务没有代码变更与 testCommand 义务：结构校验只看评审结论
      testsPassed = true;
    } else if (tier >= 1 && testCommand) {
      if (!req.runTests) {
        // T1+ 有测试命令时必须实际执行；runTests=false 只用于 T0 文档类任务。
        testsPassed = false;
      } else if (root) {
        const result = await this.runVerificationCommand(testCommand, root);
        testsPassed = result.code === 0;
        testExitCode = result.code;
        testTail = result.out;
      } else {
        testsPassed = false;
      }
    } else if (tier >= 2 && !testCommand) {
      testsPassed = false;
    }

    const reviewApproved = isReviewTask
      ? row.review?.verdict === 'approved'
      : (tier < 2 || row.review?.verdict === 'approved');
    const passed = scopeOk && diffOk && evidenceFresh && testsPassed && reviewApproved;
    const check = {
      passed,
      tier,
      scopeOk,
      ...(scopeEval.exempted.length > 0 ? { scopeExempted: scopeEval.exempted } : {}),
      ...(scopeEval.outOfScope.length > 0 ? { scopeOutOfScope: scopeEval.outOfScope } : {}),
      ...(scopeEval.externalFiles.length > 0 ? { scopeExternalFiles: scopeEval.externalFiles } : {}),
      ...(scopeEval.externalUnapproved.length > 0
        ? { scopeExternalUnapproved: scopeEval.externalUnapproved }
        : {}),
      diffOk,
      evidenceFresh,
      evidenceSource,
      testsPassed,
      reviewApproved,
      changedFiles,
      ...(diffStat ? { diffStat } : {}),
      ...(testCommand ? { testCommand } : {}),
      ...(testExitCode !== undefined ? { testExitCode } : {}),
      ...(testTail ? { testTail } : {}),
      checkedRevision: row.revision,
      checkedAt: Date.now(),
    };
    const stored = store.patchMeta(row.taskId, {
      verificationTier: tier,
      verificationCheck: check,
    });
    if (!stored) return { ok: false, message: '验证结果写入任务板失败' };

    const scopeFailureParts: string[] = [];
    if (scopeEval.outOfScope.length > 0) {
      scopeFailureParts.push(
        `变更越出 ownedPaths/relevantPaths：${scopeEval.outOfScope.join('、')}`
        + (explicitOwned.length === 0 && autoOwned.length === 0
          ? '（若其中部分文件确由 Leader 代改，请把这些路径传入 leaderOwnedPaths 重新 verify_task）'
          : '（其余越界文件需成员修改或由 Leader 代改后传入 leaderOwnedPaths）'),
      );
    }
    if (scopeEval.externalUnapproved.length > 0) {
      scopeFailureParts.push(
        `工作区外文件未经 Leader 认领：${scopeEval.externalUnapproved.join('、')}`
        + '（如确为临时产物，请在 leaderOwnedPaths 中显式列出）',
      );
    }
    const failures = [
      !scopeOk ? scopeFailureParts.join('；') : '',
      !diffOk ? 'git diff --check 失败' : '',
      !evidenceFresh
        ? '证据指纹过期（文件在证据提交后变化或缺少指纹）'
          + (row.state === 'in_review' && meta.interruptedByLeader === true && !leaderTakeover
            ? '；该任务可传 leaderTakeover=true 用当前工作树验收'
            : req.leaderTakeover === true && !leaderTakeover
              ? '；leaderTakeover 仅适用于被 Leader 中断且状态为 in_review 的任务'
              : '')
        : '',
      !testsPassed ? `目标测试失败${testExitCode !== undefined ? `（exit=${testExitCode}）` : '或缺少 testCommand'}` : '',
      !reviewApproved
        ? (isReviewTask ? '评审任务缺少 approved 评审结论（请先 submit_review）' : 'T2/T3 任务缺少 approved review')
        : '',
    ].filter(Boolean);
    if (!passed) {
      log.warn(
        {
          taskId: row.taskId,
          tier,
          scopeOk,
          outOfScope: scopeEval.outOfScope,
          exempted: scopeEval.exempted,
          externalFiles: scopeEval.externalFiles,
          externalUnapproved: scopeEval.externalUnapproved,
          diffOk,
          evidenceFresh,
          evidenceSource,
          testsPassed,
          testExitCode,
          reviewApproved,
          changedFiles,
          runTests: req.runTests,
          leaderTakeover: req.leaderTakeover === true,
          leaderOwnedPaths: explicitOwned,
        },
        'verify_task failed',
      );
    }
    return {
      ok: true,
      passed,
      message: [
        `verify_task: ${passed ? 'PASS' : 'FAIL'}  tier=T${tier}`,
        `files=${changedFiles.length}${scopeEval.externalFiles.length > 0 ? ` external=${scopeEval.externalFiles.length}` : ''} `
          + `scope=${scopeOk ? 'ok' : 'fail'} diff=${diffOk ? 'ok' : 'fail'} `
          + `evidence=${evidenceFresh ? 'fresh' : 'stale'} tests=${testsPassed ? 'pass' : 'fail'} review=${reviewApproved ? 'ok' : 'missing'}`,
        ...(diffStat ? ['', diffStat] : []),
        ...(failures.length ? ['', '失败项：', ...failures.map((f) => `- ${f}`)] : []),
      ].join('\n'),
    };
  }

  /** v3.2.0 · 成员确认任务理解与计划（写入任务 meta + 主↔成员线程）。 */
  private async handleConfirmTask(req: {
    agentId?: string;
    understanding: string;
    plan: string[];
    files?: string[];
    risks?: string[];
    questions?: string[];
  }): Promise<ConfirmTaskOutcome> {
    const hit = this.resolveCallerMemberTask(req.agentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    const existingConfirmation = this.getMemberTaskStore()?.get(hit.taskId)?.meta.confirmation;
    if (existingConfirmation && typeof existingConfirmation === 'object'
      && (existingConfirmation as Record<string, unknown>).status === 'confirmed') {
      // 模型重复调用 confirm_task 时不要在聊天窗口刷出第二条几乎相同的确认。
      return { ok: true, message: '任务确认已记录（重复确认已忽略）。' };
    }
    if (req.questions && req.questions.length > 0) {
      this.getMemberTaskStore()?.patchMeta(hit.taskId, {
        confirmation: {
          understanding: req.understanding,
          plan: req.plan,
          ...(req.files?.length ? { files: req.files } : {}),
          ...(req.risks?.length ? { risks: req.risks } : {}),
          questions: req.questions,
          status: 'needs_clarification',
          confirmedAt: Date.now(),
        },
      });
      return {
        ok: false,
        message: '仍有疑问，请调用 request_clarification 等待 Leader 明确答复后再执行',
      };
    }

    const confirmation = {
      understanding: req.understanding,
      plan: req.plan,
      ...(req.files?.length ? { files: req.files } : {}),
      ...(req.risks?.length ? { risks: req.risks } : {}),
      status: 'confirmed' as const,
      confirmedAt: Date.now(),
    };
    const stored = this.getMemberTaskStore()?.patchMeta(hit.taskId, { confirmation });
    if (!stored) return { ok: false, message: '任务状态已变化，确认未写入' };

    try {
      const db = this.sqliteDb;
      if (db) {
        const threadKey = deriveThreadKey({
          kind: 'agent-agent',
          participantIds: [hit.member.id, 'leader'],
        });
        const threads = new ThreadStore(db);
        threads.ensureThread({
          threadKey,
          sessionId: hit.sessionId,
          kind: 'agent-agent',
          mode: 'team',
          participants: [
            { id: hit.member.id, name: hit.member.name, type: 'agent', role: 'worker' },
            { id: 'leader', name: hit.team.name, type: 'agent', role: 'main' },
          ],
          now: Date.now(),
        });
        threads.appendMessage({
          threadKey,
          messageId: `confirm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          ts: Date.now(),
          sender: { id: hit.member.id, name: hit.member.name, type: 'agent', role: 'worker' },
          recipientIds: [],
          kind: 'text',
          content: {
            text: [
              '[任务确认]',
              `理解：${req.understanding}`,
              `计划：${req.plan.map((x, i) => `${i + 1}. ${x}`).join('；')}`,
              req.files?.length ? `涉及文件：${req.files.join('、')}` : '',
              req.risks?.length ? `风险：${req.risks.join('；')}` : '',
            ].filter(Boolean).join('\n'),
          },
          delivery: { priority: 'P3', requiresReply: false },
        });
        this.pushThreads(hit.sessionId);
        this.handleGetThreadMessages(threadKey);
      }
    } catch (e) {
      log.warn({ err: String(e), taskId: hit.taskId }, 'confirm_task thread note failed');
    }
    return { ok: true, message: '任务确认已记录，可以按计划执行。' };
  }

  /** v3.1.0 · 成员提交验收证据（任务带 acceptance/testCommand 时必需）。 */
  private async handleReportTaskEvidence(req: {
    agentId?: string;
    acceptanceResults: string[];
    testCommand?: string;
    testResult?: string;
    files?: string[];
  }): Promise<ReportTaskEvidenceOutcome> {
    const caller = req.agentId?.trim();
    const hit = this.resolveCallerMemberTask(req.agentId);
    if (!hit.ok) {
      if (caller) this.memberEvidenceErrors.set(caller, hit.message);
      return { ok: false, message: hit.message };
    }
    const store = this.getMemberTaskStore();
    if (!store) {
      if (caller) this.memberEvidenceErrors.set(caller, '任务板不可用');
      return { ok: false, message: '任务板不可用' };
    }
    const captured = Array.isArray(hit.row.meta.changedFiles)
      ? (hit.row.meta.changedFiles as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const files = [...new Set([...captured, ...(req.files ?? [])])];
    const evidenceFingerprint = this.fingerprintFiles(files);
    const ok = store.patchMeta(hit.taskId, {
      ...(files.length > 0 ? { changedFiles: files } : {}),
      verification: {
        acceptanceResults: req.acceptanceResults,
        ...(req.testCommand ? { testCommand: req.testCommand } : {}),
        ...(req.testResult ? { testResult: req.testResult } : {}),
        ...(files.length ? { files } : {}),
        ...(evidenceFingerprint ? { evidenceFingerprint } : {}),
        reportedAt: Date.now(),
      },
    });
    if (!ok) {
      if (caller) this.memberEvidenceErrors.set(caller, '任务状态已变化，证据未写入');
      return { ok: false, message: '任务状态已变化，证据未写入' };
    }
    if (caller) this.memberEvidenceErrors.delete(caller);
    return { ok: true, message: `已记录 ${req.acceptanceResults.length} 条验收证据。` };
  }

  /** v3.3.0 · 变更文件内容指纹；证据与 verify_task 用它判断是否过期。 */
  private fingerprintFiles(files: readonly string[]): string | undefined {
    if (files.length === 0) return undefined;
    const root = getPrimaryRootPath();
    if (!root) return undefined;
    try {
      // v3.9.4 · 工作区外临时文件不参与内容指纹（/tmp 产物删除/重建不应让证据指纹过期）
      const internal = partitionVerifyFiles(files).internal;
      if (internal.length === 0) return undefined;
      const entries = [...new Set(internal)].sort().map((rel) => {
        const abs = path.join(root, rel);
        const content = fsSync.existsSync(abs) ? fsSync.readFileSync(abs) : Buffer.from('[missing]');
        return `${rel}:${createHash('sha256').update(content).digest('hex')}`;
      });
      return createHash('sha256').update(entries.join('\n')).digest('hex');
    } catch {
      return undefined;
    }
  }

  /** v3.1.0 · reviewer 提交结论：写回当前评审任务与目标任务板。 */
  private async handleSubmitReview(req: {
    agentId?: string;
    verdict: 'approved' | 'changes_requested';
    findings: string[];
    files?: string[];
    tests?: string[];
  }): Promise<SubmitReviewOutcome> {
    const hit = this.resolveCallerMemberTask(req.agentId);
    if (!hit.ok) return { ok: false, message: hit.message };
    const store = this.getMemberTaskStore();
    if (!store) return { ok: false, message: '任务板不可用' };
    const reviewOf = hit.row.meta.reviewOf;
    if (typeof reviewOf !== 'string' || !reviewOf) {
      return { ok: false, message: '当前任务不是评审任务（缺少 reviewOf）' };
    }
    const target = store.get(reviewOf);
    if (!target) return { ok: false, message: `评审目标任务 ${reviewOf} 不存在` };
    const review: TaskReview = {
      verdict: req.verdict,
      findings: req.findings,
      reviewerId: hit.member.id,
      reviewerName: hit.member.name,
      reviewedAt: Date.now(),
      ...(req.files?.length ? { files: req.files } : {}),
      ...(req.tests?.length ? { tests: req.tests } : {}),
    };
    if (!store.saveReview(reviewOf, review)) {
      return { ok: false, message: '评审结论写入目标任务失败' };
    }
    store.saveReview(hit.taskId, review);
    store.patchMeta(hit.taskId, { review });
    // 群聊展示评审摘要（事实源仍是任务板）。
    try {
      const db = this.sqliteDb;
      if (db) {
        const threadKey = `group--${this.teamReviewGroupId(hit.team.teamId)}`;
        const threads = new ThreadStore(db);
        if (threads.getThread(threadKey)) {
          const now = Date.now();
          threads.appendMessage({
            threadKey,
            messageId: `review-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
            ts: now,
            sender: { id: hit.member.id, name: hit.member.name, type: 'agent', role: 'worker' },
            recipientIds: [],
            kind: 'text',
            content: {
              text: `[评审结论] ${req.verdict === 'approved' ? '通过' : '需修改'} — ${target.memberName}\n`
                + req.findings.map((f) => `- ${f}`).join('\n'),
            },
            delivery: { priority: 'P2', requiresReply: false },
          });
          this.pushThreads(hit.sessionId);
          this.handleGetThreadMessages(threadKey);
        }
      }
    } catch (e) {
      log.warn({ err: String(e), taskId: hit.taskId }, 'submit_review group note failed');
    }
    return {
      ok: true,
      message: `评审结论已写入 ${reviewOf}：${req.verdict === 'approved' ? '通过' : '需修改'}（${req.findings.length} 条发现）。`,
    };
  }

  /**
   * v3.1.0 · 成员澄清：写回 Leader 并暂停成员，直到 Leader 用 send_message 答复。
   */
  private async handleRequestClarification(req: {
    agentId?: string;
    question: string;
    context?: string;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<RequestClarificationOutcome> {
    if (!readCollabConfig().enabled || this.effectiveCollabMode() !== 'team') {
      return { ok: false, message: 'request_clarification 仅在团队模式可用' };
    }
    const caller = req.agentId?.trim();
    if (!caller) return { ok: false, message: '缺少调用者身份，只有团队成员可以请求澄清' };
    if (caller === 'leader' || caller === 'main') {
      return { ok: false, message: 'Leader 不需要向自己请求澄清' };
    }
    const sessionId = this.currentSession?.id ?? 'default';
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => t.phase === 'executing' && (t.members?.length ?? 0) > 0);
    if (!team) return { ok: false, message: '当前没有执行中的团队' };
    const member = (team.members ?? []).find(
      (m) => m.id === caller || m.name === caller || m.role === caller,
    );
    if (!member) return { ok: false, message: '当前调用者不是该团队成员' };
    if (this.pendingClarifications.has(member.id)) {
      return { ok: false, message: '已有等待 Leader 答复的澄清问题，请勿重复提问' };
    }
    const db = this.sqliteDb;
    if (!db) return { ok: false, message: '会话库不可用，无法发送澄清请求' };
    const runtime = this.memberRuntimes.get(member.id);
    const taskId = runtime?.snapshot().current?.id;
    if (!taskId) return { ok: false, message: '当前没有正在执行的成员任务，无法发起澄清' };
    const taskStore = this.getMemberTaskStore();

    const now = Date.now();
    const threadKey = deriveThreadKey({
      kind: 'agent-agent',
      participantIds: [member.id, 'leader'],
    });
    const text = `[需要澄清] ${req.question}${req.context ? `\n\n[已确认/我的理解]\n${req.context}` : ''}`;
    const messageId = `clarify-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      const threads = new ThreadStore(db);
      threads.ensureThread({
        threadKey,
        sessionId,
        kind: 'agent-agent',
        mode: 'team',
        participants: [
          { id: member.id, name: member.name, type: 'agent', role: 'worker' },
          { id: 'leader', name: team.name, type: 'agent', role: 'main' },
        ],
        now,
      });
      threads.appendMessage({
        threadKey,
        messageId,
        ts: now,
        sender: { id: member.id, name: member.name, type: 'agent', role: 'worker' },
        recipientIds: ['leader'],
        kind: 'text',
        content: { text },
        delivery: { priority: 'P1', requiresReply: true },
      });
      this.pushThreads(sessionId);
      this.enqueueLeaderSteering(sessionId, threadKey, messageId, text, now);
      this.pushCollabInbox(sessionId);
    } catch (e) {
      return { ok: false, message: `澄清请求发送失败：${e instanceof Error ? e.message : String(e)}` };
    }
    if (taskStore && !taskStore.markWaitingClarification(taskId, {
      question: req.question,
      ...(req.context ? { context: req.context } : {}),
    }, now)) {
      return { ok: false, message: '任务状态已变化，无法进入等待澄清状态' };
    }

    return new Promise<RequestClarificationOutcome>((resolve) => {
      let settled = false;
      const finish = (answer?: string, timedOut = false, aborted = false): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal.removeEventListener('abort', onAbort);
        this.pendingClarifications.delete(member.id);
        if (answer?.trim()) {
          taskStore?.markClarificationAnswered(taskId, answer.trim(), Date.now());
        } else if (timedOut) {
          taskStore?.markClarificationTimeout(taskId, Date.now());
          // 澄清超时不能继续猜：直接中止当前任务，交由 Leader 重新派发。
          this.memberRuntimes.get(member.id)?.interrupt('等待 Leader 澄清超时');
        } else {
          taskStore?.patchMeta(taskId, {
            clarification: {
              question: req.question,
              status: 'aborted',
              abortedAt: Date.now(),
            },
          });
        }
        resolve({
          ok: !timedOut && !aborted && !!answer?.trim(),
          message: aborted
            ? '澄清等待已取消'
            : timedOut
              ? '等待 Leader 答复超时'
              : answer?.trim() || 'Leader 未给出有效答复',
          ...(answer?.trim() ? { answer: answer.trim() } : {}),
          ...(timedOut ? { timedOut: true } : {}),
          ...(aborted ? { aborted: true } : {}),
        });
      };
      const onAbort = (): void => finish(undefined, false, true);
      req.signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => finish(undefined, true), req.timeoutMs);
      this.pendingClarifications.set(member.id, { finish });
      // v3.9.3 · 若 Leader 正阻塞等待该成员（assign_task wait=true / send_message resume），
      // 立刻把「需要澄清」结果交回 Leader，避免 Leader 等成员、成员等 Leader 的互相死锁。
      const released = runtime?.detachWaiter(taskId, {
        ok: false,
        summary: '',
        error: `成员 ${member.name}（agentId=${member.id}）需要澄清：${req.question}\n`
          + '请先调用 send_message 回答该成员；答复后成员会继续执行，并在完成时重新汇报结果。',
        needsClarification: true,
      }) ?? false;
      if (released) {
        log.info(
          { member: member.name, taskId, question: req.question.slice(0, 120) },
          'released leader blocking wait for member clarification',
        );
      }
      this.wakeLeaderIfIdle(`${member.name} 需要澄清，请查看并答复。`);
    });
  }

  /** Leader 答复成员澄清时调用；返回是否命中了等待中的请求。 */
  private resolvePendingClarification(agentId: string, answer: string): boolean {
    const pending = this.pendingClarifications.get(agentId);
    if (!pending) return false;
    pending.finish(answer);
    return true;
  }

  private cancelPendingClarification(agentId: string): void {
    this.pendingClarifications.get(agentId)?.finish(undefined, false, true);
  }

  private async handleAssignTask(req: {
    agent: string;
    task: string;
    context?: string;
    wait: boolean;
    dependsOn?: string[];
    workstreamId?: string;
    acceptance?: string[];
    relevantPaths?: string[];
    interfaces?: string[];
    testCommand?: string;
    reviewOf?: string;
  }): Promise<AssignTaskOutcome> {
    const hit = this.resolveExecutingTeamMember(req.agent);
    if (!hit.ok) return { ok: false, message: hit.message };
    const { sessionId, team, member, agentName } = hit;
    // v3.4.0 · 派发前审计/自动升级成员定义；手改或未知旧文件只提示，不阻断派发
    this.ensureMemberAgentsFresh(team);
    const definitionWarning = this.memberDefinitionWarning(member.id);
    let scopeWarning = '';
    const withDefinitionWarning = (message: string): string =>
      [message, definitionWarning, scopeWarning].filter(Boolean).join('\n');
    if (member.state === 'paused') {
      return { ok: false, message: withDefinitionWarning(`${member.name} 当前已暂停（切回团队模式后恢复）`) };
    }
    let def = (await this.getSubagentRegistry())?.resolve(agentName);
    if (!def) {
      // v2.8.8 · 自愈：早于物化功能批准的老团队从未写过 AGENT.md；
      // 或用户手写了 AGENT.md，但 AgentLoader 仍缓存旧集合。这里重新物化并重试。
      const specs = this.materializeTeamMemberAgents(team);
      if (specs.length > 0) {
        def = (await this.getSubagentRegistry())?.resolve(agentName);
      }
    }
    if (!def) {
      // 最后兜底：强制失效缓存，让手写文件（名字匹配）也能被读到
      this.agentLoader?.invalidate();
      def = (await this.getSubagentRegistry())?.resolve(agentName);
    }
    if (!def) {
      return {
        ok: false,
        message: withDefinitionWarning(`成员定义 ${agentName} 未找到（AGENT.md 可能尚未物化）`),
      };
    }
    // v2.8.8 · scope / AGENT.md 变化后丢弃旧运行时，按新定义重建
    const signature = this.memberDefinitionSignature(member, agentName, def);
    if (this.memberRuntimeSignatures.get(member.id) !== signature) {
      if (this.memberRuntimes.dispose(member.id)) {
        this.releaseMemberResources(member.id);
        log.info({ member: member.name, agentName }, 'member runtime rebuilt (definition/scope changed)');
      }
      this.memberRuntimeSignatures.delete(member.id);
    }
    const runtime = await this.ensureMemberRuntime(member, agentName, def, team.teamId).catch((e) => {
      log.warn({ err: String(e), member: member.name }, 'ensureMemberRuntime failed');
      return undefined;
    });
    if (!runtime) {
      return {
        ok: false,
        message: withDefinitionWarning(
          `成员 ${member.name} 的运行时初始化失败（Provider/工作区不可用？）`,
        ),
      };
    }
    this.memberRuntimeSignatures.set(member.id, signature);

    const store = this.getMemberTaskStore();
    const dependsOn = [...new Set((req.dependsOn ?? []).map((x) => x.trim()).filter(Boolean))];
    if (dependsOn.length > 0) {
      if (!store) return { ok: false, message: '任务板不可用，无法处理 dependsOn' };
      for (const depId of dependsOn) {
        const dep = store.get(depId);
        if (!dep || dep.teamId !== team.teamId) {
          return { ok: false, message: `依赖任务 ${depId} 不存在或不属于当前团队` };
        }
      }
      const issues = validateTaskDependencies(
        store.listTeam(team.teamId).map((row) => ({
          taskId: row.taskId,
          blockedBy: row.blockedBy,
          state: row.state,
        })),
        { taskId: '__candidate__', blockedBy: dependsOn },
      );
      if (issues.length > 0) {
        return {
          ok: false,
          message: `任务依赖不合法：${issues.map((issue) => issue.message).join('；')}`,
        };
      }
    }
    let reviewTarget: MemberTaskRow | undefined;
    if (req.reviewOf) {
      if (!store) return { ok: false, message: '任务板不可用，无法创建评审任务' };
      reviewTarget = store.get(req.reviewOf);
      if (!reviewTarget || reviewTarget.teamId !== team.teamId) {
        return { ok: false, message: `评审目标 ${req.reviewOf} 不存在或不属于当前团队` };
      }
      if (reviewTarget.state !== 'done') {
        return { ok: false, message: `评审目标 ${req.reviewOf} 尚未完成（当前 ${reviewTarget.state}）` };
      }
      if (reviewTarget.agentId === member.id) {
        return { ok: false, message: '不能评审自己的任务，请指定非 owner 成员' };
      }
    }

    const targetMeta = reviewTarget?.meta ?? {};
    const reviewAcceptance = req.acceptance?.length
      ? req.acceptance
      : (Array.isArray(targetMeta.acceptance)
          ? (targetMeta.acceptance as unknown[]).filter((x): x is string => typeof x === 'string')
          : []);
    const reviewInterfaces = req.interfaces?.length
      ? req.interfaces
      : (Array.isArray(targetMeta.interfaces)
          ? (targetMeta.interfaces as unknown[]).filter((x): x is string => typeof x === 'string')
          : []);
    const reviewTestCommand = req.testCommand
      || (typeof targetMeta.testCommand === 'string' ? targetMeta.testCommand : undefined);
    const taskBrief = await this.buildTaskBrief(req.relevantPaths ?? [], req.task).catch((e) => {
      log.debug({ err: String(e) }, 'buildTaskBrief failed');
      return undefined;
    });
    // 派发前写作用域预检：非评审任务的重点路径若超出成员写作用域，提前写进任务 prompt 与返回提示，
    // 避免成员跑到一半才发现写不进去（日志中大量 Leader 取消/代执行返工）。
    const memberWriteScope = (member.scope ?? []).map(normalizeScopeEntry).filter(Boolean);
    const outOfScopePaths = !reviewTarget && memberWriteScope.length > 0 && req.relevantPaths?.length
      ? req.relevantPaths.filter((p) => !isPathInScope(p, memberWriteScope))
      : [];
    const scopeNotice = outOfScopePaths.length > 0
      ? `\n[写作用域提醒] 你的写作用域仅包含 ${memberWriteScope.join('、')}；`
        + `以下重点路径不在其中，写操作会被拒绝：${outOfScopePaths.join('、')}。`
        + '请只做只读分析并给出方案，或先 request_clarification 请 Leader 调整。'
      : '';

    const prompt = [
      `[Leader 指派任务] ${req.task}`,
      reviewTarget
        ? `\n[评审任务] 你是 reviewer，不是实现者：只读检查 ${reviewTarget.taskId}（owner=${reviewTarget.memberName}），`
          + '不要修改 owner 的文件；发现问题写清文件/行号/接口/测试证据。\n'
          + `被评审任务摘要：${(reviewTarget.resultSummary ?? '').slice(0, 1500) || '（无摘要）'}`
        : '\n[开工前置] 本任务要求先调用 confirm_task 提交理解/计划/风险；'
          + '未确认前写工具会被拒绝，任务结束时未确认会被判失败。'
          + '若仍有疑问，改用 request_clarification 等待 Leader 答复。',
      req.context ? `\n[补充上下文]\n${req.context}` : '',
      scopeNotice,
      taskBrief ? `\n${taskBrief}` : '',
      req.workstreamId || req.relevantPaths?.length || reviewInterfaces.length
        || reviewAcceptance.length || reviewTestCommand
        ? [
            '\n[任务契约]',
            req.workstreamId ? `- workstream: ${req.workstreamId}` : '',
            req.relevantPaths?.length ? `- 重点路径（先读再改）: ${req.relevantPaths.join('、')}` : '',
            reviewInterfaces.length ? `- 接口/约定: ${reviewInterfaces.join('；')}` : '',
            reviewAcceptance.length ? `- 验收标准: ${reviewAcceptance.join('；')}` : '',
            reviewTestCommand ? `- 验证命令: ${reviewTestCommand}` : '',
            reviewTestCommand ? '- 只运行上述验证命令/指定测试文件，不要启动全量测试（团队并发会互相拖慢）。' : '',
          ].filter(Boolean).join('\n')
        : '',
      reviewTarget
        ? '\n完成评审后必须调用 submit_review 写回结论；不要在群里只发一句“看过”。'
        : '\n完成任务前，如本任务有 acceptance/testCommand，必须调用 report_task_evidence 提交证据。',
      '\n完成后把结论 / 改动 / 风险整理成简报；系统会自动转交给 Leader。',
    ].join('\n');
    const meta: Record<string, unknown> = {
      ...(req.workstreamId ? { workstreamId: req.workstreamId } : {}),
      ...(req.relevantPaths?.length ? { relevantPaths: req.relevantPaths } : {}),
      ...(reviewInterfaces.length ? { interfaces: reviewInterfaces } : {}),
      ...(reviewAcceptance.length ? { acceptance: reviewAcceptance } : {}),
      ...(reviewTestCommand ? { testCommand: reviewTestCommand } : {}),
      ...(reviewTarget ? {
        reviewOf: reviewTarget.taskId,
        review: true,
        readOnly: true,
        reviewTargetOwner: reviewTarget.memberName,
      } : {}),
      requireConfirmation: true,
    };
    const task: MemberTask = {
      id: `mtask-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      prompt,
      kind: 'assign',
      createdAt: Date.now(),
      delivery: req.wait ? 'caller' : 'parent',
      ...(dependsOn.length > 0 ? { blockedBy: dependsOn } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    };
    const scopeConflicts = store
      ? findWriteScopeConflicts(
          store.listTeam(team.teamId).map((row) => ({
            taskId: row.taskId,
            state: row.state,
            writeScopes: Array.isArray(row.meta.relevantPaths)
              ? (row.meta.relevantPaths as unknown[]).filter((x): x is string => typeof x === 'string')
              : [],
          })),
          req.relevantPaths ?? [],
        )
      : [];
    const scopeConflictWarning = scopeConflicts.length > 0
      ? '[写作用域重叠提醒] '
        + scopeConflicts.slice(0, 3)
          .map((c) => `${c.candidateScope} ↔ ${c.taskId}:${c.existingScope}`)
          .join('；')
        + '（仅提醒，不阻断；请确认没有并发写同一路径）'
      : '';
    const scopeMismatchWarning = outOfScopePaths.length > 0
      ? `[写作用域不匹配] ${member.name} 的写作用域（${memberWriteScope.join('、')}）`
        + `不包含：${outOfScopePaths.join('、')}（任务仍会派发但写操作会被拒绝）`
      : '';
    scopeWarning = [scopeMismatchWarning, scopeConflictWarning].filter(Boolean).join('\n');
    // v2.8.6 · 先落库再入队：重载/崩溃后任务不丢
    const persisted = this.persistMemberTask({
      task,
      sessionId,
      teamId: team.teamId,
      agentId: member.id,
      memberName: member.name,
      ...(dependsOn.length > 0 ? { blockedBy: dependsOn } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    });
    if (!persisted.ok) {
      return { ok: false, message: withDefinitionWarning(persisted.message ?? '任务登记失败') };
    }
    // v2.8.9 · 把「Leader 指派」写进 主↔成员 窗口，保证窗口是双向对话而不是只有汇报
    this.appendLeaderTaskToMemberThread(sessionId, team, member, task.createdAt, req.task, req.context);
    // v2.9.2 · 刷新团队快照里的 pendingTaskCount，让 UI 立刻显示「团队成员执行中」
    this.pushTeams(sessionId);

    const blocked = store ? !store.areDependenciesDone({ blockedBy: dependsOn }) : dependsOn.length > 0;
    if (blocked) {
      return {
        ok: true,
        taskId: task.id,
        message: withDefinitionWarning(
          `已登记给 ${member.name}，但依赖任务尚未完成（${dependsOn.join('、')}），`
          + '完成后会自动释放执行。',
        ),
      };
    }
    if (req.wait) {
      const r = await runtime.submitAndWait(task);
      if (r.needsClarification) {
        return {
          ok: true,
          taskId: task.id,
          message: withDefinitionWarning(
            `已派发给 ${member.name}，成员暂停等待澄清。${r.error ?? ''}`,
          ),
        };
      }
      return {
        ok: r.ok,
        taskId: task.id,
        message: withDefinitionWarning(
          r.ok
            ? `${member.name} 已完成任务`
            : `${member.name} 执行失败${r.error ? `：${r.error}` : ''}`,
        ),
        ...(r.summary ? { summary: r.summary } : {}),
      };
    }
    const before = runtime.snapshot();
    runtime.submit(task);
    const runningMins = before.currentStartedAt
      ? Math.floor((Date.now() - before.currentStartedAt) / 60_000)
      : 0;
    const note =
      before.state === 'paused'
        ? '已入队（成员当前暂停，切回团队后执行）'
        : before.state === 'running'
          ? `已入队（${member.name} 正在执行上一项${runningMins > 0 ? `，已运行 ${runningMins}m` : ''}，完成后按序执行）`
            + (runningMins >= 10 ? '；长任务建议先 list_agents 检查健康状态或询问进度。' : '')
          : '已开始执行';
    return {
      ok: true,
      taskId: task.id,
      message: withDefinitionWarning(
        `已派发给 ${member.name}：${note}。完成后汇报会写入你的邮箱。`,
      ),
    };
  }

  /**
   * v2.8.6 · 成员任务持久化（懒初始化）。sqlite 未就绪/写失败都不阻断派发。
   */
  private getMemberTaskStore(): MemberTaskStore | undefined {
    if (this.memberTaskStore) return this.memberTaskStore;
    if (!this.sqliteDb) return undefined;
    try {
      this.memberTaskStore = new MemberTaskStore(this.sqliteDb);
      return this.memberTaskStore;
    } catch (e) {
      log.warn({ err: String(e) }, 'MemberTaskStore init failed');
      return undefined;
    }
  }

  private getReviewRoundStore(): ReviewRoundStore | undefined {
    if (this.reviewRoundStore) return this.reviewRoundStore;
    if (!this.sqliteDb) return undefined;
    try {
      this.reviewRoundStore = new ReviewRoundStore(this.sqliteDb);
      return this.reviewRoundStore;
    } catch (e) {
      log.warn({ err: String(e) }, 'ReviewRoundStore init failed');
      return undefined;
    }
  }

  private getCompactionCheckpointStore(): CompactionCheckpointStore | undefined {
    if (this.compactionCheckpointStore) return this.compactionCheckpointStore;
    if (!this.sqliteDb) return undefined;
    try {
      this.compactionCheckpointStore = new CompactionCheckpointStore(this.sqliteDb);
      return this.compactionCheckpointStore;
    } catch (e) {
      log.warn({ err: String(e) }, 'CompactionCheckpointStore init failed');
      return undefined;
    }
  }

  private getCompactionEventStore(): CompactionEventStore | undefined {
    if (this.compactionEventStore) return this.compactionEventStore;
    if (!this.sqliteDb) return undefined;
    try {
      const cfg = vscode.workspace.getConfiguration('devSeeker');
      const maxEvents = cfg.get<number>('agent.compactionEventMaxPerSession', 50);
      const retentionDays = cfg.get<number>('agent.compactionEventRetentionDays', 30);
      this.compactionEventStore = new CompactionEventStore(this.sqliteDb, {
        maxEventsPerSession: Number.isFinite(maxEvents) ? Math.max(1, Math.floor(maxEvents)) : 50,
        retentionDays: Number.isFinite(retentionDays) ? Math.max(0, Math.floor(retentionDays)) : 30,
      });
      return this.compactionEventStore;
    } catch (e) {
      log.warn({ err: String(e) }, 'CompactionEventStore init failed');
      return undefined;
    }
  }

  private getWriteReservations(): WriteReservationStore {
    if (!this.writeReservationStore) {
      if (this.sqliteDb?.crossProcessSafe === false) {
        if (!this.writeReservationCrossProcessWarned) {
          this.writeReservationCrossProcessWarned = true;
          log.warn(
            { backend: this.sqliteDb.backend },
            'sqlite backend is not cross-process safe; write reservations fall back to in-memory',
          );
        }
        this.writeReservationStore = new WriteScopeReservationTable();
        return this.writeReservationStore;
      }
      if (this.sqliteDb) {
        try {
          const store = new SqliteWriteReservationTable(this.sqliteDb);
          // 探测表是否存在；旧库/内存 fallback 时退回进程内租约。
          store.list('__probe__');
          this.writeReservationStore = store;
          return store;
        } catch (e) {
          log.warn({ err: String(e) }, 'write reservation sqlite unavailable; falling back to memory');
        }
      }
      this.writeReservationStore = new WriteScopeReservationTable();
    }
    return this.writeReservationStore;
  }

  private getWorktreeManager(root: string): GitWorktreeManager {
    if (!this.worktreeManager) {
      this.worktreeManager = new GitWorktreeManager(root);
    }
    return this.worktreeManager;
  }

  /** 同一工作区的 patch 应用串行化，避免多个成员同时 git apply 竞争。 */
  private runSerializedMerge<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mergeQueue.then(operation, operation);
    this.mergeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 跨 VS Code 窗口的合并锁；避免两个扩展宿主同时 patch 主工作区。 */
  private async withWorkspaceMergeLock<T>(operation: () => Promise<T>): Promise<T> {
    const root = getPrimaryRootPath();
    if (!root) return operation();
    const lockDir = path.join(root, '.devseeker', 'locks');
    await fs.mkdir(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, 'worktree-merge.lock');
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const handle = await fs.open(lockPath, 'wx');
        try {
          await handle.writeFile(String(process.pid), 'utf8');
        } finally {
          await handle.close();
        }
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        try {
          const stat = await fs.stat(lockPath);
          if (Date.now() - stat.mtimeMs > 10 * 60_000) {
            await fs.unlink(lockPath).catch(() => undefined);
            continue;
          }
        } catch {
          /* 锁刚被释放，重试 */
        }
        if (Date.now() > deadline) throw new Error('等待 worktree 合并锁超时');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    try {
      return await operation();
    } finally {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  }

  private isOutsideWorkspace(root: string | undefined, target: string): boolean {
    if (!root) return true;
    const rel = path.relative(path.resolve(root), path.resolve(root, target));
    return rel.length > 0 && (rel.startsWith('..') || path.isAbsolute(rel));
  }

  private async backupWorktreeTargets(
    root: string,
    taskId: string,
    files: readonly string[],
  ): Promise<string | undefined> {
    if (files.length === 0) return undefined;
    const dir = path.join(root, '.devseeker', 'backups', 'worktree-merges');
    await fs.mkdir(dir, { recursive: true });
    const entries: Array<{ path: string; existed: boolean; content?: string; skipped?: boolean }> = [];
    let total = 0;
    for (const rel of files) {
      const absolute = path.resolve(root, rel);
      if (this.isOutsideWorkspace(root, absolute)) continue;
      try {
        const content = await fs.readFile(absolute);
        if (content.length > 10 * 1024 * 1024 || total > 50 * 1024 * 1024) {
          entries.push({ path: rel, existed: true, skipped: true });
          continue;
        }
        total += content.length;
        entries.push({ path: rel, existed: true, content: content.toString('base64') });
      } catch {
        entries.push({ path: rel, existed: false });
      }
    }
    const backupPath = path.join(
      dir,
      `${taskId.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80) || 'task'}-${Date.now()}.json`,
    );
    await fs.writeFile(
      backupPath,
      JSON.stringify({ taskId, createdAt: Date.now(), files: entries }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    return backupPath;
  }

  private getSessionEventStore(): SessionEventStore | undefined {
    if (this.sessionEventStore) return this.sessionEventStore;
    if (!this.sqliteDb) return undefined;
    try {
      const cfg = vscode.workspace.getConfiguration('devSeeker.agent');
      const maxEvents = Number(cfg.get<number>('sessionEventMaxPerSession', 200));
      const retentionDays = Number(cfg.get<number>('sessionEventRetentionDays', 14));
      this.sessionEventStore = new SessionEventStore(this.sqliteDb, {
        maxEventsPerStream: Number.isFinite(maxEvents) ? Math.max(1, Math.floor(maxEvents)) : 200,
        retentionDays: Number.isFinite(retentionDays) ? Math.max(0, Math.floor(retentionDays)) : 14,
      });
      return this.sessionEventStore;
    } catch (e) {
      log.warn({ err: String(e) }, 'SessionEventStore init failed');
      return undefined;
    }
  }

  private sessionEventCursorKey(
    sessionId: string,
    scope: 'main' | 'member',
    ownerId: string,
  ): string {
    return `${sessionId}\u0000${scope}\u0000${ownerId}`;
  }

  /** v3.6.4 · 压缩基线 + 同流后续 turn 事件的可回放 history。 */
  private getReplayedSessionMessages(
    sessionId: string,
    scope: 'main' | 'member' = 'main',
    ownerId?: string,
  ): Message[] | undefined {
    const owner = ownerId ?? sessionId;
    const store = this.getCompactionEventStore();
    const selected = store?.latest(sessionId, scope, owner)
      ?? (scope === 'main' ? store?.latest(sessionId, 'main') : undefined);
    if (!selected?.afterMessages) return undefined;
    // 只有带 baseEventSeq 的事件才能与同流 turn 事件拼接；旧事件只回放 after 快照。
    const later = selected.baseEventSeq !== undefined
      ? this.getSessionEventStore()?.listAfter(
        selected.sessionId,
        selected.baseEventSeq,
        selected.scope,
        selected.scope === 'main' ? selected.sessionId : selected.ownerId,
      ) ?? []
      : [];
    // v3.9.4 · 清洗回放流：过期事件/重复事件/边界重叠都会造成 snapshot 与 replay 假分叉
    const merged = mergeReplayMessages(selected.afterMessages, later, {
      since: selected.createdAt,
    });
    if (merged.timeFilteredEvents > 0 || merged.duplicateEvents > 0 || merged.overlapTrimmed > 0) {
      log.warn(
        {
          sessionId,
          scope: selected.scope,
          ownerId: selected.ownerId,
          selectedEventId: selected.id,
          baseEventSeq: selected.baseEventSeq,
          baseEventCreatedAt: selected.createdAt,
          afterCount: selected.afterMessages.length,
          laterEventCount: later.length,
          timeFilteredEvents: merged.timeFilteredEvents,
          duplicateEvents: merged.duplicateEvents,
          overlapTrimmed: merged.overlapTrimmed,
          resultCount: merged.messages.length,
        },
        'session replay sanitized',
      );
    }
    return merged.messages;
  }

  /** v3.7.1 · 当前会话所有可回放流（main + 每个成员），按最近压缩时间排序。 */
  private listReplayStreams(sessionId: string): Array<{
    event: CompactionEvent & { afterMessages: readonly Message[] };
    scope: 'main' | 'member';
    ownerId: string;
  }> {
    const events = this.getCompactionEventStore()?.listBySession(sessionId, 500) ?? [];
    const seen = new Set<string>();
    const streams: Array<{
      event: CompactionEvent & { afterMessages: readonly Message[] };
      scope: 'main' | 'member';
      ownerId: string;
    }> = [];
    for (const event of events) {
      if (!event.afterMessages) continue;
      const key = `${event.scope}\u0000${event.ownerId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      streams.push({
        event: { ...event, afterMessages: event.afterMessages },
        scope: event.scope,
        ownerId: event.ownerId,
      });
    }
    return streams;
  }


  /** v3.7.1 · 主/成员 loop 轮结束：把本轮新增消息写入对应 session event 流。 */
  private appendSessionTurnEvent(
    loop: TaskLoop,
    turn: number,
    stream?: { sessionId?: string; scope: 'main' | 'member'; ownerId: string },
  ): void {
    const sessionId = stream?.sessionId
      ?? this.loopIdentities.get(loop)?.sessionId
      ?? this.currentSession?.id;
    if (!sessionId) return;
    const scope = stream?.scope ?? 'main';
    const ownerId = stream?.ownerId ?? sessionId;
    const cursorKey = this.sessionEventCursorKey(sessionId, scope, ownerId);
    const store = this.getSessionEventStore();
    if (!store) return;
    const history = loop.getHistorySnapshot();
    const cursor = this.sessionEventCursors.get(cursorKey);
    if (cursor === undefined) {
      // 首次任务没有 event 起点；从本轮之后开始记，压缩事件会保存 after 基线。
      this.sessionEventCursors.set(cursorKey, history.length);
      return;
    }
    if (history.length <= cursor) return;
    const added = history.slice(cursor);
    try {
      store.appendTurn({
        sessionId,
        scope,
        ownerId,
        turnId: `${sessionId}:${ownerId}:${turn}`,
        messages: added,
        createdAt: Date.now(),
      });
      this.sessionEventCursors.set(cursorKey, history.length);
    } catch (e) {
      log.warn({ err: String(e), sessionId, scope, ownerId, turn }, 'session turn event append failed');
    }
  }

  /** v3.6.1 · 压缩检查点落库：history 已写回摘要，这里保留原始消息用于审计/回放。 */
  private saveCompactionCheckpoint(
    scope: 'main' | 'member',
    ownerId: string,
    draft: CompactionCheckpointDraft,
    sessionId?: string,
  ): void {
    const store = this.getCompactionCheckpointStore();
    if (!store) return;
    const now = Date.now();
    const effectiveSessionId = draft.sessionId ?? sessionId ?? this.currentSession?.id ?? ownerId;
    const effectiveTaskId = draft.taskId ?? this.taskLoop?.taskId;
    const streamOwnerId = scope === 'main' ? effectiveSessionId : ownerId;
    const baseEventSeq = this.getSessionEventStore()?.latestSeq(
      effectiveSessionId,
      scope,
      streamOwnerId,
    ) ?? 0;
    try {
      store.save({
        id: `cc-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        scope,
        ownerId,
        sessionId: effectiveSessionId,
        ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
        summary: draft.summary,
        summaryBytes: Buffer.byteLength(draft.summary, 'utf8'),
        removedMessages: draft.removedMessages,
        reason: draft.reason,
        ...(draft.rangeStart !== undefined ? { rangeStart: draft.rangeStart } : {}),
        ...(draft.rangeEnd !== undefined ? { rangeEnd: draft.rangeEnd } : {}),
        ...(draft.providerId ? { providerId: draft.providerId } : {}),
        ...(draft.model ? { model: draft.model } : {}),
        ...(draft.usage ? { usage: draft.usage } : {}),
        ...(draft.beforeBytes !== undefined ? { beforeBytes: draft.beforeBytes } : {}),
        ...(draft.afterBytes !== undefined ? { afterBytes: draft.afterBytes } : {}),
        ...(draft.marker ? { marker: draft.marker } : {}),
        createdAt: now,
      });
    } catch (e) {
      log.warn({ err: String(e), scope, ownerId }, 'compaction checkpoint save failed');
    }

    try {
      this.getCompactionEventStore()?.append({
        sessionId: effectiveSessionId,
        scope,
        ownerId,
        ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
        reason: draft.reason,
        summary: draft.summary,
        removedMessages: draft.removedMessages,
        ...(draft.beforeMessages ? { beforeMessages: draft.beforeMessages } : {}),
        ...(draft.afterMessages ? { afterMessages: draft.afterMessages } : {}),
        ...(draft.providerId ? { providerId: draft.providerId } : {}),
        ...(draft.model ? { model: draft.model } : {}),
        ...(draft.usage ? { usage: draft.usage } : {}),
        ...(draft.beforeBytes !== undefined ? { beforeBytes: draft.beforeBytes } : {}),
        ...(draft.afterBytes !== undefined ? { afterBytes: draft.afterBytes } : {}),
        ...(draft.marker ? { marker: draft.marker } : {}),
        baseEventSeq,
        createdAt: now,
      });
      // 压缩后 history 已被替换；后续 turn 只记录压缩后的新增消息。
      const cursorLength = draft.afterMessages?.length
        ?? (scope === 'main' ? this.taskLoop?.getHistorySnapshot().length : undefined);
      if (cursorLength !== undefined) {
        this.sessionEventCursors.set(
          this.sessionEventCursorKey(effectiveSessionId, scope, streamOwnerId),
          cursorLength,
        );
      }
    } catch (e) {
      log.warn({ err: String(e), scope, ownerId }, 'compaction event append failed');
    }
  }

  private persistMemberTask(args: {
    task: MemberTask;
    sessionId: string;
    teamId: string;
    agentId: string;
    memberName: string;
    blockedBy?: readonly string[];
    meta?: Readonly<Record<string, unknown>>;
  }): { ok: boolean; message?: string } {
    const store = this.getMemberTaskStore();
    if (!store) return { ok: false, message: '任务板不可用，任务未登记' };
    const check = store.validateCreate({
      taskId: args.task.id,
      teamId: args.teamId,
      blockedBy: args.blockedBy ?? [],
    });
    if (!check.ok) {
      return { ok: false, message: check.message ?? '任务依赖不合法' };
    }
    try {
      store.enqueue({
        taskId: args.task.id,
        sessionId: args.sessionId,
        teamId: args.teamId,
        agentId: args.agentId,
        memberName: args.memberName,
        kind: args.task.kind,
        prompt: args.task.prompt,
        createdAt: args.task.createdAt,
        ...(args.blockedBy && args.blockedBy.length > 0 ? { blockedBy: args.blockedBy } : {}),
        ...(args.meta && Object.keys(args.meta).length > 0 ? { meta: args.meta } : {}),
      });
      return { ok: true };
    } catch (e) {
      log.warn({ err: String(e), taskId: args.task.id }, 'persistMemberTask failed');
      return { ok: false, message: '任务登记失败' };
    }
  }

  /**
   * v2.8.8 · 成员运行时签名：agentName + scope + AGENT.md mtime。
   * 任一变化都应丢弃旧 TaskLoop（它捕获了旧的 systemPrompt / writeScope）。
   */
  private memberDefinitionSignature(
    member: TeamMemberRecord,
    agentName: string,
    def: SubagentDefinition,
  ): string {
    let mtime = 0;
    if (def.filePath) {
      try {
        mtime = fsSync.statSync(def.filePath).mtimeMs;
      } catch {
        /* 文件被删也不影响签名计算 */
      }
    }
    return `${agentName}|${(member.scope ?? []).join(',')}|${def.systemPrompt.length}|${mtime}`;
  }

  /**
   * 常驻成员运行时（懒创建）：一个成员一个 TaskLoop，上下文跨任务保留。
   */
  private async ensureMemberRuntime(
    member: TeamMemberRecord,
    agentName: string,
    def: SubagentDefinition,
    teamId: string,
  ): Promise<MemberRuntime> {
    const existing = this.memberRuntimes.get(member.id);
    if (existing) return existing;
    const inflight = this.memberRuntimePromises.get(member.id);
    if (inflight) return inflight;
    const p = this.createMemberRuntime(member, agentName, def, teamId).finally(() => {
      this.memberRuntimePromises.delete(member.id);
    });
    this.memberRuntimePromises.set(member.id, p);
    return p;
  }

  private async createMemberRuntime(
    member: TeamMemberRecord,
    agentName: string,
    def: SubagentDefinition,
    teamId: string,
  ): Promise<MemberRuntime> {
    const deps = this.buildSubagentRunnerDeps();
    const writeScope = member.scope;
    const basePrompt = def.systemPrompt?.trim()
      ? def.systemPrompt
      : `你是团队「${member.name}」（${member.role}）。`;
    const domainBrief = await this.buildMemberDomainBrief(member).catch((e) => {
      log.debug({ err: String(e), member: member.name }, 'buildMemberDomainBrief failed');
      return undefined;
    });
    const systemPrompt = await this.buildTeamMemberSystemPrompt({
      systemPrompt: basePrompt,
      agentType: agentName,
      ...(writeScope && writeScope.length > 0 ? { writeScope } : {}),
      ...(domainBrief ? { domainBrief } : {}),
    });
    // v2.10.0 · 创建时快照：恢复/排障时不依赖可能已被改写的 AGENT.md
    const now = Date.now();
    const memberTaskStore = this.getMemberTaskStore();
    const priorDescriptor = memberTaskStore?.loadDescriptor(member.id);
    const descriptor: MemberDescriptor = {
      agentId: member.id,
      agentName,
      memberName: member.name,
      role: member.role,
      scope: writeScope ?? [],
      providerId: deps.provider.id,
      promptLength: systemPrompt.length,
      createdAt: priorDescriptor?.createdAt ?? now,
      updatedAt: now,
    };
    memberTaskStore?.saveDescriptor(member.id, descriptor);

    const delegateCtx: DelegateContext = {
      mode: 'team',
      role: 'worker',
      depth: 1,
      maxDepth: MAX_DELEGATION_DEPTH,
      ...(writeScope && writeScope.length > 0 ? { writeScope } : {}),
    };
    const toolFilter = (tool: { name: string }): boolean =>
      !MEMBER_EXCLUSIVE_DENY.includes(tool.name.toLowerCase()) &&
      !isDelegateBlockedFor(agentName, tool.name, delegateCtx);
    const toolGuard = ({
      name,
      args,
    }: {
      name: string;
      args: Record<string, unknown>;
    }): string | null => {
      if (currentTaskReadOnly && EDIT_TOOL_NAMES.has(name.toLowerCase())) {
        return '当前是评审任务（只读）：不能编辑文件，请把修改建议写进评审结论';
      }
      if (activeTaskId && isWriteTool(name)) {
        const row = this.getMemberTaskStore()?.get(activeTaskId);
        const meta = row?.meta;
        const confirmation = meta?.confirmation && typeof meta.confirmation === 'object'
          ? meta.confirmation as Record<string, unknown>
          : undefined;
        if (meta?.requireConfirmation === true && confirmation?.status !== 'confirmed') {
          return '任务尚未确认：请先调用 confirm_task 提交理解/计划/风险，再执行写操作';
        }
      }
      const readDenied = checkReadDeny({
        name,
        args,
        ...(activeWorkspaceRoot ? { workspaceRoot: activeWorkspaceRoot } : {}),
      });
      if (readDenied) return readDenied;
      const scopeDenied = checkWriteScope({
        name,
        args,
        scope: writeScope,
        ...(activeWorkspaceRoot ? { workspaceRoot: activeWorkspaceRoot } : {}),
      });
      if (scopeDenied) return scopeDenied;
      if (activeTaskId && name.toLowerCase() === 'bash') {
        const command = typeof args.command === 'string' ? args.command : '';
        const analysis = analyzeBashWrites(command);
        if (analysis.mayWrite) {
          if (currentTaskReadOnly) {
            return '当前是评审任务（只读）：不能通过 bash 修改工作区，请把修改建议写进评审结论';
          }
          const dependencyInstall = /包管理器|pip|cargo|go 依赖/.test(analysis.reason ?? '')
            || analysis.paths.some((p) => (
              /(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|Cargo\.lock|go\.sum)$/.test(p)
            ));
          if (activeIsolatedWorktree && dependencyInstall) {
            return '当前任务运行在 worktree 隔离区，依赖安装会穿透 node_modules 软链影响主工作区；'
              + '请先由 Leader 在主工作区安装依赖，或切换 collab.taskIsolation=shared 后再执行。';
          }
          if (activeIsolatedWorktree) {
            if (analysis.uncertain) {
              return 'worktree 隔离区无法可靠解析该 Bash 命令的写入路径，已拒绝执行；'
                + '请拆分为带明确路径的写命令。';
            }
            for (const target of analysis.paths) {
              if (this.isOutsideWorkspace(activeWorkspaceRoot, target)) {
                return `worktree 隔离区禁止写入外部路径：${target}`;
              }
            }
          }
          const row = this.getMemberTaskStore()?.get(activeTaskId);
          const meta = row?.meta;
          const confirmation = meta?.confirmation && typeof meta.confirmation === 'object'
            ? meta.confirmation as Record<string, unknown>
            : undefined;
          if (meta?.requireConfirmation === true && confirmation?.status !== 'confirmed') {
            return '任务尚未确认：请先调用 confirm_task 提交理解/计划/风险，再执行写操作';
          }
          const collabCfg = vscode.workspace.getConfiguration('devSeeker.collab');
          // v3.9.4 · bash 自身写作用域与 edit 工具对齐：默认 block，避免先越界落盘再在 verify 阶段死循环
          const bashEnforcement = collabCfg.get<string>('bashWriteScopeEnforcement', 'block');
          const reservationEnforcement = collabCfg.get<string>('writeScopeEnforcement', 'warn');
          if (bashEnforcement !== 'off' || reservationEnforcement !== 'off') {
            const reservations = this.getWriteReservations();
            const ownScopes = (writeScope ?? []).map(normalizeScopeEntry).filter(Boolean);
            // git 元操作（无显式路径）沿用原 reservation 策略；依赖安装豁免仅按目标路径生效
            const gitMetaWrite = /git 写操作/.test(analysis.reason ?? '') && analysis.paths.length === 0;
            if (ownScopes.length === 0 && bashEnforcement === 'block' && !dependencyInstall && !gitMetaWrite) {
              return '当前成员没有写作用域（只读），不能通过 bash 修改工作区';
            }
            for (const target of analysis.paths) {
              const rel = toWorkspaceRelPath(target, activeWorkspaceRoot);
              if (ownScopes.length === 0 || !isPathInScope(rel, ownScopes)) {
                const ownMessage = `Bash 越界写：${rel || target} 不在你的写作用域（${ownScopes.join('、') || '只读'}）内；`
                  + '请只修改自己作用域内的文件，或先 request_clarification 请 Leader 调整任务范围';
                // v3.9.4 · 仅 lockfile/node_modules 目标按依赖安装豁免；混合命令中的其他越界目标仍拒绝
                const allowOutOfScope = dependencyInstall && isDependencyWriteTarget(rel);
                if (bashEnforcement === 'block' && !allowOutOfScope) return ownMessage;
                if (bashEnforcement === 'warn' || (bashEnforcement === 'block' && allowOutOfScope)) {
                  log.warn(
                    { member: member.name, taskId: activeTaskId, target: rel, reason: analysis.reason },
                    'advisory bash write outside member scope',
                  );
                }
                if (bashEnforcement !== 'off') continue;
              }
              if (reservationEnforcement === 'off') continue;
              const conflict = reservations.check(teamId, activeTaskId, rel);
              if (!conflict) continue;
              const message = `Bash 写作用域冲突：${rel} 已被任务 ${conflict.taskId}（成员 ${conflict.agentId}）预留`
                + `（范围 ${conflict.scope}）。请先等待其完成或由 Leader 调整任务范围。`;
              if (reservationEnforcement === 'block') return message;
              log.warn(
                { member: member.name, taskId: activeTaskId, target: rel, conflict, reason: analysis.reason },
                'advisory bash write scope conflict',
              );
            }
            if (analysis.uncertain) {
              const others = reservations.list(teamId).filter((r) => r.taskId !== activeTaskId);
              const uncertainBlocked = others.length > 0
                && (
                  reservationEnforcement === 'block'
                  || (bashEnforcement === 'block' && !dependencyInstall && !gitMetaWrite)
                );
              if (uncertainBlocked) {
                return `Bash 命令可能写工作区，但写入路径无法可靠解析（${analysis.reason ?? '动态/脚本命令'}），`
                  + '且团队内还有其他活跃写作用域任务。请拆分为可解析的写命令，或等待其他任务完成。';
              }
              if (bashEnforcement !== 'off') {
                log.warn(
                  { member: member.name, taskId: activeTaskId, reason: analysis.reason, paths: analysis.paths },
                  'advisory bash write path unresolved',
                );
              }
            }
          }
        }
      }
      if (activeTaskId && isWriteTool(name)) {
        if (activeIsolatedWorktree) {
          for (const target of extractWriteTargets(name, args)) {
            if (this.isOutsideWorkspace(activeWorkspaceRoot, target)) {
              return `worktree 隔离区禁止写入外部路径：${target}`;
            }
          }
        }
        const enforcement = vscode.workspace
          .getConfiguration('devSeeker.collab')
          .get<string>('writeScopeEnforcement', 'warn');
        if (enforcement !== 'off') {
          for (const target of extractWriteTargets(name, args)) {
            const rel = toWorkspaceRelPath(target, activeWorkspaceRoot);
            const conflict = this.getWriteReservations().check(teamId, activeTaskId, rel);
            if (!conflict) continue;
            const message = `写作用域冲突：${rel} 已被任务 ${conflict.taskId}（成员 ${conflict.agentId}）预留`
              + `（范围 ${conflict.scope}）。请先等待其完成或由 Leader 调整任务范围。`;
            if (enforcement === 'block') return message;
            log.warn(
              { member: member.name, taskId: activeTaskId, target: rel, conflict },
              'advisory write scope conflict',
            );
          }
        }
      }
      if (deps.writeLocks && isWriteTool(name)) {
        for (const target of extractWriteTargets(name, args)) {
          const rel = toWorkspaceRelPath(target, activeWorkspaceRoot);
          const got = deps.writeLocks.acquire(rel, member.id);
          if (!got.ok) {
            return `文件正被 ${got.owner ?? '其他成员'} 写入（同一文件同一时刻只允许一个成员写），请稍后重试或改让主智能体处理`;
          }
        }
      }
      // v3.4.0 · 重型测试并发互斥：同一团队同一时刻只允许一个成员跑 vitest/jest
      const testDenied = this.guardTeamTestCommand(name, args, member.id, member.name, teamId);
      if (testDenied) return testDenied;
      return null;
    };
    const onToolSettled = ({
      name,
      args,
      ok,
      phase,
    }: {
      name: string;
      args: Record<string, unknown>;
      ok: boolean;
      phase?: 'empty-args' | 'filtered' | 'parse-error' | 'repeat-blocked' | 'executed';
    }): void => {
      // v3.4.0 · 测试命令结束/失败都释放团队测试锁
      this.releaseTeamTestCommand(name, args, member.id, teamId);
      let metaDirty = false;
      if (isWriteTool(name)) {
        for (const target of extractWriteTargets(name, args)) {
          const rel = toWorkspaceRelPath(target, activeWorkspaceRoot);
          if (ok) {
            activeChangedFiles.add(rel);
            metaDirty = true;
          }
          deps.writeLocks?.release(rel, member.id);
        }
      } else if ((ok || phase === 'executed') && activeTaskId && (name.toLowerCase() === 'bash' || name.toLowerCase() === 'run_in_terminal')) {
        // v3.9.4 · bash 实际执行过写入（含命令后续非 0 退出）也计入变更清单与来源，避免 verify 漏看改动
        const command = typeof args.command === 'string'
          ? args.command
          : typeof args.cmd === 'string' ? args.cmd : '';
        const analysis = analyzeBashWrites(command);
        if (analysis.mayWrite && analysis.paths.length > 0) {
          for (const target of analysis.paths) {
            const rel = toWorkspaceRelPath(target, activeWorkspaceRoot);
            if (!rel) continue;
            activeChangedFiles.add(rel);
            activeBashChangedFiles.add(rel);
            metaDirty = true;
          }
        }
      }
      if (ok && activeTaskId && metaDirty) {
        try {
          this.getMemberTaskStore()?.patchMeta(activeTaskId, {
            changedFiles: [...activeChangedFiles],
            ...(activeBashChangedFiles.size > 0
              ? { bashChangedFiles: [...activeBashChangedFiles] }
              : {}),
          });
        } catch {
          /* 变更清单失败不阻断执行 */
        }
      }
    };

    /**
     * v2.8.10 · 成员执行过程的 UI 旁路。
     *
     * 常驻成员直接跑 TaskLoop，不像 Agent 工具那样自带事件桥；若不接，
     * 成员详情页上半部的「执行过程」永远是空的。这里复用同一事件桥：
     * 仅转发给 webview（不进 Leader 邮箱、不进 LLM 上下文）。
     */
    let activeBridge: SubagentEventBridge | undefined;
    let activeToolCalls = 0;
    /** v2.10.0 · 当前任务的主动中断原因（interrupt_agent） */
    let interruptReason: string | undefined;
    /** v3.4.0 · 中断处置：fail=失败结算，review=进入 in_review 等待 Leader 接管验收 */
    let interruptDisposition: 'fail' | 'review' = 'fail';
    /** v3.1.0 · 评审任务只读：禁止编辑类工具（bash 仍可用于跑测试） */
    let currentTaskReadOnly = false;
    /** v3.8.0 · 当前任务的实际工作区（共享工作区或任务 worktree） */
    let activeWorkspaceRoot: string | undefined = deps.workspaceRoot;
    /** v3.8.0 · 当前任务是否运行在隔离 worktree 中 */
    let activeIsolatedWorktree = false;
    /** v3.2.0 · 写工具前强制任务确认（requireConfirmation 任务） */
    let activeTaskId: string | undefined;
    /** v3.2.0 · 任务级变更清单（写工具成功后记录） */
    let activeChangedFiles = new Set<string>();
    /** v3.9.4 · 成员通过 bash 实际写入的路径（成功执行后记录，供 verify 审计/作用域判定） */
    let activeBashChangedFiles = new Set<string>();
    /** v3.2.0 · 健康监督：工具/轮次活动时间回写运行时快照 */
    const memberRuntimeRef: { current?: MemberRuntime } = {};
    // v2.8.10 · 恢复该成员上一次持久化的对话上下文（跨任务 + 崩溃续接）
    const priorContext = this.getMemberTaskStore()?.loadContext(member.id);
    const memberRequestLimits = this.readRequestLimits(
      deps.provider.id,
      deps.provider.contextWindow ?? deps.contextWindow,
    );
    const memberEffectiveWindow = effectiveContextWindow(
      deps.contextWindow ?? deps.provider.contextWindow ?? 128_000,
      memberRequestLimits?.maxRequestBytes,
    );
    const memberCheckpointSessionId = this.currentSession?.id;
    const memberCfg = vscode.workspace.getConfiguration('devSeeker');
    const memberTaskBudget = {
      maxTokens: memberCfg.get<number>('agent.taskMaxTokens', 0),
      maxDurationMs: Math.max(0, memberCfg.get<number>('agent.taskMaxDurationMinutes', 0)) * 60_000,
      noProgressTurns: memberCfg.get<number>('agent.taskNoProgressTurns', 25),
    };

    const loop = new TaskLoop({
      provider: deps.provider,
      toolRegistry: deps.toolRegistry,
      systemPrompt,
      ...(activeWorkspaceRoot ? { workspaceRoot: activeWorkspaceRoot } : {}),
      agentId: member.id,
      maxTurns: MEMBER_AGENT_UNBOUNDED_TURNS,
      taskBudget: memberTaskBudget,
      ...(priorContext && priorContext.length > 0 ? { initialMessages: priorContext } : {}),
      toolFilter,
      toolGuard,
      onToolSettled,
      // §8.15.1 · 成员 loop 同样注入编辑上下文（主索引 / 图索引惰求值代理）
      ...(this.editContextCodebaseIndex ? { codebaseIndex: this.editContextCodebaseIndex() } : {}),
      ...(this.editContextGraph ? { editContext: {
        graph: this.editContextGraph(),
        ...(this.editContextLsp ? { getDocumentSymbols: this.editContextLsp().getDocumentSymbols } : {}),
      } } : {}),
      onEvent: (ev) => {
        if (ev.type === 'tool_exec_start') activeToolCalls += 1;
        memberRuntimeRef.current?.noteActivity();
        activeBridge?.onEvent(ev);
      },
      onSafePoint: (turn) => {
        const inject = this.drainAgentMailbox(member.id, turn);
        this.persistMemberContext(member.id, loop);
        return inject;
      },
      // v2.8.10 · 每轮结束落盘上下文；v3.7.1 同时记录成员独立回放事件。
      onTurnEnd: (turn) => {
        this.appendSessionTurnEvent(loop, turn, {
          ...(memberCheckpointSessionId ? { sessionId: memberCheckpointSessionId } : {}),
          scope: 'member',
          ownerId: member.id,
        });
        this.persistMemberContext(member.id, loop);
      },
      ...(deps.approvalGate ? { approvalGate: deps.approvalGate } : {}),
      ...(deps.auditSink ? { auditSink: deps.auditSink } : {}),
      ...(this.approvalOverridesCache.length > 0
        ? { approvalOverrides: this.approvalOverridesCache }
        : {}),
      ...(this.approvalPolicyTableCache ? { approvalPolicyTable: this.approvalPolicyTableCache } : {}),
      delegate: { role: agentName, allowBashWrite: deps.writeEnabled !== false },
      contextManager: new ContextManager({
        contextWindow: memberEffectiveWindow,
        outputReserve: resolveOutputReserve(16_384, memberEffectiveWindow),
        ...this.readCompactionPolicy(deps.provider.id, 'member'),
        tokenScale: () => this.getTokenCalibrator(deps.provider.id, deps.provider.modelId).ratio(),
      }),
      ...(memberRequestLimits ? { requestLimits: memberRequestLimits } : {}),
      tokenCalibrator: this.getTokenCalibrator(deps.provider.id, deps.provider.modelId),
      onCompactionCheckpoint: (draft) => this.saveCompactionCheckpoint(
        'member',
        member.id,
        draft,
        memberCheckpointSessionId,
      ),
    });

    if (memberCheckpointSessionId) {
      this.sessionEventCursors.set(
        this.sessionEventCursorKey(memberCheckpointSessionId, 'member', member.id),
        loop.getHistorySnapshot().length,
      );
    }

    const timeoutMinutesRaw = vscode.workspace
      .getConfiguration('devSeeker.collab')
      .get<number>('memberTaskTimeoutMinutes', 30);
    const timeoutMinutes = Number.isFinite(timeoutMinutesRaw)
      ? Math.max(1, Math.min(240, Math.floor(timeoutMinutesRaw)))
      : 30;
    const runtime = this.memberRuntimes.ensure({
      agentId: member.id,
      displayName: member.name,
      taskTimeoutMs: timeoutMinutes * 60_000,
      execute: async (task: MemberTask) => {        const store = this.getMemberTaskStore();
        interruptReason = undefined;
        interruptDisposition = 'fail';
        this.memberEvidenceErrors.delete(member.id);
        currentTaskReadOnly = task.meta?.readOnly === true;
        activeTaskId = task.id;
        activeChangedFiles = new Set<string>();
        activeBashChangedFiles = new Set<string>();
        const taskScopes = Array.isArray(task.meta?.relevantPaths)
          ? (task.meta.relevantPaths as unknown[]).filter((x): x is string => typeof x === 'string')
          : [];
        let worktreeHandle: WorktreeHandle | undefined;
        let worktreeManager: GitWorktreeManager | undefined;
        let keepWorktree = false;
        const isolation = vscode.workspace
          .getConfiguration('devSeeker.collab')
          .get<string>('taskIsolation', 'shared');
        const shouldIsolate = !currentTaskReadOnly
          && (taskScopes.length > 0 || (writeScope?.length ?? 0) > 0);
        if (isolation === 'worktree' && shouldIsolate && deps.workspaceRoot) {
          try {
            worktreeManager = this.getWorktreeManager(deps.workspaceRoot);
            worktreeHandle = await worktreeManager.create(task.id);
            loop.setWorkspaceRoot(worktreeHandle.path);
            activeWorkspaceRoot = worktreeHandle.path;
            activeIsolatedWorktree = true;
            log.info(
              { member: member.name, taskId: task.id, worktree: worktreeHandle.path },
              'member task running in isolated worktree',
            );
          } catch (e) {
            // 隔离失败不应阻断任务：回退共享工作区，并保留诊断。
            log.warn(
              { err: String(e), member: member.name, taskId: task.id },
              'task worktree unavailable; falling back to shared workspace',
            );
            if (worktreeHandle && worktreeManager) {
              await worktreeManager.remove(worktreeHandle).catch((cleanupError) => {
                log.warn(
                  { err: String(cleanupError), taskId: task.id },
                  'failed worktree cleanup failed',
                );
              });
            }
            worktreeHandle = undefined;
            worktreeManager = undefined;
            activeIsolatedWorktree = false;
            loop.setWorkspaceRoot(deps.workspaceRoot);
            activeWorkspaceRoot = deps.workspaceRoot;
          }
        }
        const reservations = this.getWriteReservations();
        try {
          reservations.reserve({
            teamId,
            taskId: task.id,
            agentId: member.id,
            scopes: taskScopes,
          });
        } catch (e) {
          if (worktreeHandle && worktreeManager) {
            await worktreeManager.remove(worktreeHandle).catch((cleanupError) => {
              log.warn({ err: String(cleanupError), taskId: task.id }, 'worktree cleanup failed');
            });
          }
          activeIsolatedWorktree = false;
          loop.setWorkspaceRoot(deps.workspaceRoot);
          activeWorkspaceRoot = deps.workspaceRoot;
          throw e;
        }
        // 跨进程租约：任务运行期间定期续租，崩溃后最多一个 lease 周期自动回收。
        const reservationHeartbeat = setInterval(() => {
          try {
            reservations.heartbeat(teamId, task.id, 60_000);
          } catch (e) {
            log.warn({ err: String(e), taskId: task.id }, 'write reservation heartbeat failed');
          }
        }, 20_000);
        reservationHeartbeat.unref?.();
        try {
          const row = store?.get(task.id);
          if (store && row) {
            if (row.state !== 'queued') {
              return {
                ok: false,
                summary: '',
                error: '任务已不在排队状态（可能已被取消/改派），本次不执行',
              };
            }
            if (!store.areDependenciesDone(row)) {
              return { ok: false, summary: '', error: '任务依赖尚未完成，本次不执行' };
            }
            if (!store.markRunning(task.id, Date.now())) {
              return { ok: false, summary: '', error: '任务状态已变化，本次不执行' };
            }
          }
        } catch {
          /* 持久化失败不阻断执行 */
        }
        // 每次任务一条新的「执行过程」：桥负责把 TaskLoop 事件归一化成 subagent_event
        activeToolCalls = 0;
        const headline = task.prompt.split('\n')[0]?.slice(0, 120) ?? '';
        const bridge = createSubagentEventBridge({
          taskId: task.id,
          parentToolCallId: `member-run-${member.id}`,
          agentType: agentName,
          agentId: member.id,
          description: headline,
          emit: (ev) => this.post({ type: 'task_event', event: ev }),
        });
        activeBridge = bridge;
        try {
          if (interruptReason) {
            throw new Error(`任务已被 Leader 中断${interruptReason ? `：${interruptReason}` : ''}`);
          }
          const sent = await loop.send(task.prompt);
          if (!sent.ok) {
            throw new Error(
              interruptReason
                ? `任务已被 Leader 中断${interruptReason ? `：${interruptReason}` : ''}`
                : sent.errorMessage ?? sent.errorCode ?? '成员任务未正常完成',
            );
          }
          const row = store?.get(task.id);
          const currentMeta = row?.meta ?? task.meta ?? {};
          const reviewOf = currentMeta.reviewOf;
          if (typeof reviewOf === 'string' && reviewOf) {
            const review = row?.review
              ?? (currentMeta.review && typeof currentMeta.review === 'object'
                ? currentMeta.review as Record<string, unknown>
                : undefined);
            if (!review) {
              throw new Error('评审任务缺少 submit_review 结论：请先提交评审结论再结束');
            }
          } else {
            const acceptance = Array.isArray(currentMeta.acceptance)
              ? (currentMeta.acceptance as unknown[]).filter((x): x is string => typeof x === 'string')
              : [];
            const testCommand = typeof currentMeta.testCommand === 'string'
              ? currentMeta.testCommand
              : '';
            const confirmation = currentMeta.confirmation && typeof currentMeta.confirmation === 'object'
              ? currentMeta.confirmation as Record<string, unknown>
              : undefined;
            const needsConfirmation = currentMeta.requireConfirmation === true;
            if (needsConfirmation && confirmation?.status !== 'confirmed') {
              throw new Error(
                '缺少任务确认：开工前请先调用 confirm_task 提交任务理解、计划和风险；'
                + '有疑问先 request_clarification，不要直接猜测执行。'
                + this.memberDefinitionDiagnostic(member.id),
              );
            }
            const verification = currentMeta.verification && typeof currentMeta.verification === 'object'
              ? currentMeta.verification as Record<string, unknown>
              : undefined;
            const acceptanceResults = verification && Array.isArray(verification.acceptanceResults)
              ? (verification.acceptanceResults as unknown[]).filter((x): x is string => typeof x === 'string')
              : [];
            const missingAcceptance = acceptance.length > 0 && acceptanceResults.length === 0;
            const missingTest = !!testCommand && !(
              verification && typeof verification.testResult === 'string' && verification.testResult.trim()
            );
            if (missingAcceptance || missingTest) {
              const evidenceToolError = this.memberEvidenceErrors.get(member.id);
              throw new Error(
                '缺少验收证据：请先调用 report_task_evidence，'
                + `逐条给出 ${acceptance.length} 条 acceptance 结果`
                + `${testCommand ? `，并附 testCommand=${testCommand} 的结果` : ''}；`
                + '没有证据不能标记完成。'
                + (evidenceToolError ? `\n上次 report_task_evidence 调用失败：${evidenceToolError}` : ''),
              );
            }
          }
          const hist = loop.getHistorySnapshot();
          const last = [...hist].reverse().find((m) => m.role === 'assistant');
          const summary = typeof last?.content === 'string' ? last.content : '';
          if (worktreeHandle && worktreeManager) {
            const handle = worktreeHandle;
            const manager = worktreeManager;
            const patch = await manager.collectPatch(handle);
            if (patch.changed) {
              const allowedScopes = (taskScopes.length > 0 ? taskScopes : (writeScope ?? []))
                .map(normalizeScopeEntry)
                .filter(Boolean);
              const outside = patch.files
                .map((file) => file.path)
                .filter((filePath) => !isPathInScope(filePath, allowedScopes));
              if (allowedScopes.length === 0 || outside.length > 0) {
                // 作用域外改动不能静默进入主工作区；保留 worktree 供 Leader 处理。
                keepWorktree = true;
                throw new Error(
                  `worktree 任务产生作用域外改动，已拒绝合入主工作区：${outside.slice(0, 10).join('、')}`
                  + `${outside.length > 10 ? ` 等 ${outside.length} 个文件` : ''}；`
                  + `worktree 保留在 ${handle.path}`,
                );
              }
              let backupPath: string | undefined;
              try {
                backupPath = deps.workspaceRoot
                  ? await this.backupWorktreeTargets(
                    deps.workspaceRoot,
                    task.id,
                    patch.files.map((file) => file.path),
                  )
                  : undefined;
              } catch (e) {
                keepWorktree = true;
                throw e;
              }
              try {
                await this.runSerializedMerge(() => (
                  this.withWorkspaceMergeLock(() => manager.applyPatch(handle, patch.patch))
                ));
              } catch (e) {
                // 合并冲突：保留 worktree 供 Leader 人工处理，任务不能标记完成。
                keepWorktree = true;
                throw e;
              }
              try {
                store?.patchMeta(task.id, {
                  worktree: {
                    path: handle.path,
                    files: patch.files.map((file) => file.path),
                    ...(backupPath ? { backupPath } : {}),
                    appliedAt: Date.now(),
                  },
                });
              } catch {
                /* 审计元数据失败不阻断收尾 */
              }
            }
            await manager.remove(handle).catch((e) => {
              log.warn({ err: String(e), taskId: task.id }, 'task worktree cleanup failed');
            });
            worktreeHandle = undefined;
            activeIsolatedWorktree = false;
            loop.setWorkspaceRoot(deps.workspaceRoot);
            activeWorkspaceRoot = deps.workspaceRoot;
          }
          if (store && activeChangedFiles.size > 0) {
            try {
              store.patchMeta(task.id, { changedFiles: [...activeChangedFiles] });
            } catch {
              /* 变更清单失败不阻断收尾 */
            }
          }
          bridge.end(true, summary.slice(0, 4000), activeToolCalls);
          try {
            store?.finish(task.id, { ok: true, summary: summary.slice(0, 4000) }, Date.now());
          } catch {
            /* 同上 */
          }
          return { ok: true, summary: summary.slice(0, 8000) };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          let contextResetNote = '';
          if (!interruptReason && this.isMemberContextLimitFailure(msg)) {
            try {
              loop.resetConversationForRecovery();
              this.getMemberTaskStore()?.clearContext(member.id);
              this.memberContextSavedAt.set(member.id, Date.now());
              contextResetNote = `\n[已自动重置 ${member.name} 的会话上下文，可继续派发后续任务，无需重建/刷新团队]`;
              log.warn(
                { member: member.name, taskId: task.id, err: msg.slice(0, 300) },
                'member context reset after context/request limit failure',
              );
            } catch (resetErr) {
              log.warn(
                { err: String(resetErr), member: member.name, taskId: task.id },
                'member context reset failed',
              );
            }
          }
          const effectiveError = interruptReason || `${msg}${contextResetNote}`;
          if (store && activeChangedFiles.size > 0) {
            try {
              store.patchMeta(task.id, { changedFiles: [...activeChangedFiles] });
            } catch {
              /* 变更清单失败不阻断收尾 */
            }
          }
          bridge.end(false, effectiveError, activeToolCalls);
          const interrupted = !!interruptReason;
          const rowNow = store?.get(task.id);
          const persistedChanged = Array.isArray(rowNow?.meta.changedFiles)
            ? (rowNow.meta.changedFiles as unknown[]).length
            : 0;
          const changedCount = Math.max(activeChangedFiles.size, persistedChanged);
          // TS 不追踪 onInterrupt 回调里的赋值，这里显式放宽为字符串再比较
          const dispositionNow: string = interruptDisposition;
          const reviewTakeover = interrupted
            && dispositionNow === 'review'
            && changedCount > 0;
          const settleState: 'failed' | 'in_review' = reviewTakeover ? 'in_review' : 'failed';
          const summary = reviewTakeover
            ? `已由 Leader 中断接管，保留 ${changedCount} 个改动，等待验收。`
            : '';
          try {
            if (store && interrupted) {
              store.settleInterrupted(task.id, {
                state: settleState,
                ...(summary ? { summary } : {}),
                error: effectiveError,
                meta: {
                  interruptedByLeader: true,
                  interruptDisposition,
                  interruptReason: interruptReason ?? '',
                  ...(activeChangedFiles.size > 0 ? { changedFiles: [...activeChangedFiles] } : {}),
                },
              }, Date.now());
            } else {
              store?.finish(task.id, { ok: false, error: effectiveError }, Date.now());
            }
          } catch {
            /* 同上 */
          }
          return {
            ok: false,
            summary,
            error: effectiveError,
            ...(interrupted ? { interrupted: true, interruptedState: settleState } : {}),
          };
        } finally {
          bridge.dispose();
          currentTaskReadOnly = false;
          activeTaskId = undefined;
          this.memberEvidenceErrors.delete(member.id);
          activeBridge = undefined;
          // v3.4.0 · 任务结束/中断时兜底释放测试锁，避免异常路径留下死锁
          this.teamTestLocks.releaseAgent(teamId, member.id);
          clearInterval(reservationHeartbeat);
          reservations.release(teamId, task.id);
          try {
            loop.setWorkspaceRoot(deps.workspaceRoot);
          } catch (e) {
            log.warn({ err: String(e), taskId: task.id }, 'restore member workspaceRoot failed');
          }
          activeWorkspaceRoot = deps.workspaceRoot;
          activeIsolatedWorktree = false;
          if (worktreeHandle && worktreeManager) {
            if (keepWorktree) {
              log.warn(
                { member: member.name, taskId: task.id, worktree: worktreeHandle.path },
                'task worktree kept for manual merge after patch conflict',
              );
            } else {
              await worktreeManager.remove(worktreeHandle).catch((e) => {
                log.warn({ err: String(e), taskId: task.id }, 'failed task worktree cleanup failed');
              });
            }
          }
          // v2.8.10 · 任务结束强制落盘一次上下文（即使本轮没有触发 onTurnEnd）
          this.persistMemberContext(member.id, loop, true);
        }
      },
      onSteer: (text) => loop.appendSystemNote(`[Leader 指令] ${text}`),
      onInterrupt: (reason, disposition) => {
        interruptReason = reason || 'Leader 要求停止';
        interruptDisposition = disposition ?? 'fail';
        log.info(
          { member: member.name, reason: interruptReason, disposition: interruptDisposition },
          'member task interrupted by leader',
        );
        loop.abort();
      },
      onReport: (report) => this.deliverMemberReport(member, report.task, report.result),
    });
    memberRuntimeRef.current = runtime;

    // v2.8.6 · 重载恢复：running → queued 回退，再把 queued 任务按序重新入队。
    // v2.8.10 · 上下文续接：被中断的任务会注入已恢复的对话上下文（initialMessages），
    // 并明确要求先核对工作区现状，避免把崩溃前已完成的改动再做一遍。
    const store = this.getMemberTaskStore();
    if (store) {
      try {
        const existing = store.list(member.id, 500);
        const runningIds = new Set(
          existing.filter((r) => r.state === 'running').map((r) => r.taskId),
        );
        const waitingRows = new Map(
          existing
            .filter((r) => r.state === 'waiting_clarification')
            .map((r) => [r.taskId, r] as const),
        );
        const resumed = store.requeueRunningForAgent(member.id);
        const rows = store.takeQueued(member.id);
        const hasContext = !!priorContext && priorContext.length > 0;
        for (const row of rows) {
          const blocked = runningIds.has(row.taskId);
          const waitingRow = waitingRows.get(row.taskId);
          const clarification =
            waitingRow?.meta.clarification && typeof waitingRow.meta.clarification === 'object'
              ? (waitingRow.meta.clarification as Record<string, unknown>)
              : undefined;
          const waitingQuestion =
            typeof clarification?.question === 'string' ? clarification.question : '';
          const prompt = waitingRow
            ? `[异常恢复] 上一次任务在等待 Leader 澄清，问题：${waitingQuestion || '（未记录）'}。\n`
              + '请先检查 Leader 是否已经答复；若没有明确答复，重新调用 request_clarification，'
              + '在答复前不要写文件。\n\n原任务：' + row.prompt
            : blocked
              ? hasContext
                ? `[异常恢复] 上一次任务被中断，已恢复之前的对话上下文。` +
                  `请先检查工作区当前状态，避免重复已完成的工作，然后继续完成原任务。\n\n原任务：${row.prompt}`
                : `[异常恢复] 上一次执行被中断（崩溃或重载）。请先检查工作区当前状态，` +
                  `避免重复已完成的工作，再继续完成原任务。\n\n${row.prompt}`
              : row.prompt;
          runtime.submit({
            id: row.taskId,
            prompt,
            kind: row.kind,
            createdAt: row.createdAt,
            delivery: 'parent',
            ...(row.blockedBy.length > 0 ? { blockedBy: row.blockedBy } : {}),
            ...(Object.keys(row.meta).length > 0 ? { meta: row.meta } : {}),
          });
        }
        if (rows.length > 0) {
          log.info(
            { member: member.name, resumed, queued: rows.length, hasContext },
            'member tasks resumed after interruption',
          );
          this.appendMemberRecoveryNote(member, rows.length);
        }
      } catch (e) {
        log.warn({ err: String(e), member: member.name }, 'member task recovery failed');
      }
    }
    return runtime;
  }

  /** v3.9.5 · 判断成员任务失败是否属于可重置会话恢复的上下文/请求体上限错误。 */
  private isMemberContextLimitFailure(message: string): boolean {
    if (!message) return false;
    return /PROVIDER\.REQUEST\.TOO_LARGE|PROVIDER\.RESP\.CONTEXT_OVERFLOW|PROVIDER\.REQUEST\.PAYLOAD_INVALID|exceeds maxRequestBytes|消息历史过长|上下文.*超|context overflow|context length/i
      .test(message);
  }

  /**
   * v2.8.10 · 成员上下文落盘（节流）。
   *
   * 频繁在每个安全点写库会拖慢 sql.js；默认 1.5s 最多一次，任务结束/强制时必写。
   */
  private persistMemberContext(agentId: string, loop: TaskLoop, force = false): void {
    const now = Date.now();
    const last = this.memberContextSavedAt.get(agentId) ?? 0;
    if (!force && now - last < 1500) return;
    try {
      const history = loop.getHistorySnapshot();
      this.getMemberTaskStore()?.saveContext(agentId, history);
      this.memberContextSavedAt.set(agentId, now);
    } catch (e) {
      log.debug({ err: String(e), agentId }, 'persistMemberContext failed');
    }
  }

  /** v2.8.10 · 在成员窗口写一条「已恢复未完成任务」的系统消息。 */
  private appendMemberRecoveryNote(member: TeamMemberRecord, count: number): void {
    const db = this.sqliteDb;
    if (!db) return;
    try {
      const sessionId = this.currentSession?.id ?? 'default';
      const team = this.teamStore
        ?.list(sessionId)
        .find((t) => (t.members ?? []).some((m) => m.id === member.id));
      const threadKey = deriveThreadKey({
        kind: 'agent-agent',
        participantIds: [member.id, 'leader'],
      });
      const threads = new ThreadStore(db);
      const now = Date.now();
      threads.ensureThread({
        threadKey,
        sessionId,
        kind: 'agent-agent',
        mode: 'team',
        participants: [
          { id: member.id, name: member.name, type: 'agent', role: 'worker' },
          { id: 'leader', name: team?.name ?? '主智能体', type: 'agent', role: 'main' },
        ],
        now,
      });
      threads.appendMessage({
        threadKey,
        messageId: `sys-r-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        ts: now,
        sender: { id: 'system', name: '系统', type: 'agent', role: 'worker' },
        recipientIds: [],
        kind: 'system',
        content: { text: `检测到异常中断，已恢复 ${count} 个未完成任务，成员将按序继续。` },
        delivery: { priority: 'P3', requiresReply: false },
      });
      this.pushThreads(sessionId);
    } catch (e) {
      log.warn({ err: String(e), member: member.name }, 'appendMemberRecoveryNote failed');
    }
  }

  /**
   * v2.8.9 · 把 Leader 的 assign_task 写进「主 ↔ 成员」窗口。
   *
   * 此前 assign_task 只落成员任务库，窗口里只有成员的汇报 → 看起来是单向的。
   * 这里补上 Leader 侧消息，让窗口成为完整的对话记录。
   */
  private appendLeaderTaskToMemberThread(
    sessionId: string,
    team: TeamSnapshot,
    member: TeamMemberRecord,
    ts: number,
    taskText: string,
    context?: string,
  ): void {
    const db = this.sqliteDb;
    if (!db || !readCollabConfig().enabled) return;
    try {
      const threadKey = deriveThreadKey({
        kind: 'agent-agent',
        participantIds: [member.id, 'leader'],
      });
      const threads = new ThreadStore(db);
      const leader = {
        id: 'leader',
        name: team.name,
        type: 'agent' as const,
        role: 'main' as const,
      };
      threads.ensureThread({
        threadKey,
        sessionId,
        kind: 'agent-agent',
        mode: 'team',
        participants: [
          { id: member.id, name: member.name, type: 'agent', role: 'worker' },
          leader,
        ],
        now: ts,
      });
      threads.appendMessage({
        threadKey,
        messageId: `msg-l-${ts.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        ts,
        sender: leader,
        // 任务已由 runtime.submit 显式投递；写进邮箱会在下一次安全点重复注入。
        recipientIds: [],
        kind: 'task_assign',
        content: {
          text: `[指派任务] ${taskText}${context ? `\n\n[补充上下文]\n${context}` : ''}`,
        },
        delivery: { priority: 'P1', requiresReply: true },
      });
      this.pushThreads(sessionId);
      this.handleGetThreadMessages(threadKey);
    } catch (e) {
      log.warn({ err: String(e), member: member.name }, 'appendLeaderTaskToMemberThread failed');
    }
  }

  /** 成员任务完成/失败 → 写线程 + Leader 邮箱 + 空闲唤醒。 */
  private deliverMemberReport(
    member: TeamMemberRecord,
    task: MemberTask,
    result: MemberTaskResult,
  ): void {
    if (!readCollabConfig().enabled) return;
    // v3.4.0 · 已取消或已改派的任务不再产生完成/失败汇报（运行时队列可能仍持有旧任务）
    const reportRow = this.getMemberTaskStore()?.get(task.id);
    if (reportRow) {
      if (reportRow.agentId !== member.id) return;
      if (reportRow.state === 'cancelled') return;
      // 终态任务上的迟到中断（列表/健康检查回收残留运行时）不应产生假汇报。
      if (result.interrupted && (reportRow.state === 'done' || reportRow.state === 'accepted')) return;
      if (result.ok && reportRow.state === 'failed') return;
    }
    const headline = task.prompt.split('\n')[0]?.slice(0, 80) ?? '';
    const text = result.interrupted
      ? `${result.interruptedState === 'in_review' ? '[任务已中断，待验收]' : '[任务已中断]'} ${headline}\n`
        + `${result.error ?? 'Leader 已中断当前任务'}`
        + (result.summary ? `\n${result.summary}` : '')
      : result.ok
        ? `[任务完成] ${headline}\n${result.summary || '（无摘要）'}`
        : `[任务失败] ${headline}\n${result.error ?? '未知错误'}`;
    const db = this.sqliteDb;
    const sessionId = this.currentSession?.id ?? 'default';
    const now = Date.now();
    const team = this.teamStore
      ?.list(sessionId)
      .find((t) => (t.members ?? []).some((m) => m.id === member.id));
    // caller 投递（wait=true / send_message）：结果已由调用方直接收取，
    // 只写线程记录，不再入 Leader 邮箱/唤醒，避免同一结果处理两次。
    const callerDelivery = task.delivery === 'caller';
    if (db) {
      try {
        const threadKey = deriveThreadKey({
          kind: 'agent-agent',
          participantIds: [member.id, 'leader'],
        });
        const threads = new ThreadStore(db);
        threads.ensureThread({
          threadKey,
          sessionId,
          kind: 'agent-agent',
          mode: 'team',
          participants: [
            { id: member.id, name: member.name, type: 'agent', role: 'worker' },
            { id: 'leader', name: team?.name ?? '主智能体', type: 'agent', role: 'main' },
          ],
          now,
        });
        const messageId = `msg-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        threads.appendMessage({
          threadKey,
          messageId,
          ts: now,
          sender: { id: member.id, name: member.name, type: 'agent', role: 'worker' },
          // 汇报统一由 enqueueLeaderSteering 以 P1 入邮箱；线程落库不再重复投递。
          recipientIds: [],
          kind: 'text',
          content: { text },
          delivery: { priority: 'P2', requiresReply: false },
        });
        this.pushThreads(sessionId);
        this.handleGetThreadMessages(threadKey);
        if (!callerDelivery) {
          this.enqueueLeaderSteering(sessionId, threadKey, messageId, text, now);
          // v2.9.2 · 同步未读徽标：成员汇报已入 Leader 邮箱，UI 显示「正在收口」
          this.pushCollabInbox(sessionId);
        }
      } catch (e) {
        log.warn({ err: String(e), member: member.name }, 'member report persist failed');
      }
    }
    // v2.9.2 · 任务完成后刷新团队 pendingTaskCount（成员窗口/主窗口忙碌状态同步下降）
    this.pushTeams(sessionId);
    if (!callerDelivery) {
      this.wakeLeaderIfIdle(`${member.name} 完成了一项任务，请查看汇报。`);
    }
    // v2.10.0 · 依赖释放：本任务完成后，把已就绪的后继任务交给对应成员
    if (team) this.releaseReadyMemberTasks(team.teamId);
  }

  /**
   * v2.10.0 · 任务板依赖释放。
   *
   * 成员的任务完成/失败/取消后调用：扫描团队内「依赖已全部 done 且仍在排队」的任务，
   * 提交给已有运行时（没有运行时的留给下一次 assign/恢复，避免在这里隐式创建）。
   */
  private releaseReadyMemberTasks(teamId: string): void {
    const store = this.getMemberTaskStore();
    if (!store) return;
    let ready: MemberTaskRow[];
    try {
      ready = store.listReadyQueued(teamId);
    } catch (e) {
      log.warn({ err: String(e), teamId }, 'releaseReadyMemberTasks: list failed');
      return;
    }
    if (ready.length === 0) return;
    let submitted = 0;
    for (const row of ready) {
      const runtime = this.memberRuntimes.get(row.agentId);
      if (!runtime) continue;
      if (runtime.has(row.taskId)) continue;
      // v3.1.0 · 依赖释放时把上游产出/接口/结论带进下游 prompt，避免重新调研同一域。
      const upstream = row.blockedBy
        .map((id) => store.get(id))
        .filter((t): t is MemberTaskRow => !!t && t.state === 'done');
      const handoff = upstream.length > 0
        ? '\n\n[上游依赖已完成]\n' + upstream.map((t) => {
            const outputs = Array.isArray(t.meta.outputs)
              ? (t.meta.outputs as unknown[]).filter((x): x is string => typeof x === 'string')
              : [];
            const interfaces = Array.isArray(t.meta.interfaces)
              ? (t.meta.interfaces as unknown[]).filter((x): x is string => typeof x === 'string')
              : [];
            return [
              `- ${t.taskId}（${t.memberName}）：${(t.resultSummary ?? '').slice(0, 1200) || '（无摘要）'}`,
              outputs.length > 0 ? `  产出：${outputs.join('；')}` : '',
              interfaces.length > 0 ? `  接口：${interfaces.join('；')}` : '',
            ].filter(Boolean).join('\n');
          }).join('\n')
        : '';
      const ok = runtime.submit({
        id: row.taskId,
        prompt: `${row.prompt}${handoff}`,
        kind: row.kind,
        createdAt: row.createdAt,
        delivery: 'parent',
        ...(row.blockedBy.length > 0 ? { blockedBy: row.blockedBy } : {}),
        ...(Object.keys(row.meta).length > 0 ? { meta: row.meta } : {}),
      });
      if (ok) submitted += 1;
    }
    if (submitted > 0) {
      log.info({ teamId, count: submitted }, 'released dependent member tasks');
      this.pushTeams(this.currentSession?.id ?? 'default');
    }
  }

  /** v3.6.0 · 主 agent 请求体字节预算（子 agent/成员共用）。 */
  private readRequestLimits(providerId?: string, contextWindow?: number): RequestLimits | undefined {
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const level = /:llm:L([123])$/i.exec(providerId ?? '')?.[1];
    const levelMax = level ? cfg.get<number>(`models.llm.level${level}.maxRequestBytes`, 0) : 0;
    const levelMsg = level ? cfg.get<number>(`models.llm.level${level}.maxMessageBytes`, 0) : 0;
    // 显式配置优先；未配置（或显式 0）时按模型窗口派生。
    // 旧实现兜底固定 128KB：1M 上下文模型实际只有约 3–4 万 token 的传输预算，
    // token 压缩阈值（35%/55% 窗口）永远不会触发，只剩每轮机械折叠。
    const inspectNumber = (key: string): number | undefined => {
      try {
        const inspect = (cfg as unknown as {
          inspect?: <T>(k: string) => {
            globalValue?: T;
            workspaceValue?: T;
            workspaceFolderValue?: T;
          } | undefined;
        }).inspect;
        const i = inspect?.call(cfg, key);
        const v = i?.workspaceFolderValue ?? i?.workspaceValue ?? i?.globalValue;
        return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
      } catch {
        return undefined;
      }
    };
    // 0 = 自动派生；显式值仍保留旧下限，避免 JSON 写入 1KB 之类让请求必然失败。
    const clampExplicit = (value: number | undefined, min: number): number | undefined =>
      value && Number.isFinite(value) && value > 0 ? Math.max(min, Math.floor(value)) : undefined;
    const explicitMax = clampExplicit(inspectNumber('agent.maxRequestBytes'), 32 * 1024);
    const explicitMsg = clampExplicit(inspectNumber('agent.maxMessageBytes'), 4 * 1024);
    const levelMaxValue = clampExplicit(levelMax, 32 * 1024);
    const levelMsgValue = clampExplicit(levelMsg, 4 * 1024);
    const maxRequestBytes = levelMaxValue ?? explicitMax ?? deriveMaxRequestBytes(contextWindow);
    const maxMessageBytes = levelMsgValue ?? explicitMsg ?? deriveMaxMessageBytes(maxRequestBytes);
    const toolResultPruneChars = cfg.get<number>('agent.toolResultPruneChars', 8192);
    const toolResultHeadChars = cfg.get<number>('agent.toolResultHeadChars', 4096);
    const toolResultTailChars = cfg.get<number>('agent.toolResultTailChars', 1024);
    const out: RequestLimits = {
      ...(Number.isFinite(maxRequestBytes) && maxRequestBytes > 0
        ? { maxRequestBytes: Math.floor(maxRequestBytes) }
        : {}),
      ...(Number.isFinite(maxMessageBytes) && maxMessageBytes > 0
        ? { maxMessageBytes: Math.floor(maxMessageBytes) }
        : {}),
      ...(Number.isFinite(toolResultPruneChars) && toolResultPruneChars > 0
        ? { toolResultPruneChars: Math.floor(toolResultPruneChars) }
        : {}),
      ...(Number.isFinite(toolResultHeadChars) && toolResultHeadChars > 0
        ? { toolResultHeadChars: Math.floor(toolResultHeadChars) }
        : {}),
      ...(Number.isFinite(toolResultTailChars) && toolResultTailChars > 0
        ? { toolResultTailChars: Math.floor(toolResultTailChars) }
        : {}),
    };
    return out.maxRequestBytes || out.maxMessageBytes || out.toolResultPruneChars
      ? out
      : undefined;
  }

  private getTokenCalibrationStore(): TokenCalibrationStore | undefined {
    if (this.tokenCalibrationStore) return this.tokenCalibrationStore;
    if (!this.sqliteDb) return undefined;
    try {
      this.tokenCalibrationStore = new TokenCalibrationStore(this.sqliteDb);
      return this.tokenCalibrationStore;
    } catch (e) {
      log.warn({ err: String(e) }, 'TokenCalibrationStore init failed');
      return undefined;
    }
  }

  private getTokenCalibrator(providerId: string, modelId?: string): TokenUsageCalibrator {
    const model = modelId ?? '';
    const key = `${providerId}::${model || 'default'}`;
    const existing = this.tokenCalibrators.get(key);
    if (existing) return existing;

    const record = this.getTokenCalibrationStore()?.load(providerId, model);
    let ratio: number | undefined;
    let samples: number | undefined;
    if (record) {
      const stale = Date.now() - record.updatedAt > 7 * 86_400_000;
      ratio = stale ? 1 + (record.ratio - 1) * 0.5 : record.ratio;
      samples = stale ? Math.floor(record.samples / 2) : record.samples;
    }
    const calibrator = new TokenUsageCalibrator({
      ...(ratio !== undefined ? { ratio } : {}),
      ...(samples !== undefined ? { samples } : {}),
      onChange: (snapshot) => this.scheduleTokenCalibrationSave(providerId, model, key, snapshot),
    });
    this.tokenCalibrators.set(key, calibrator);
    return calibrator;
  }

  private scheduleTokenCalibrationSave(
    providerId: string,
    model: string,
    key: string,
    snapshot: { ratio: number; samples: number },
  ): void {
    const existing = this.tokenCalibrationTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.tokenCalibrationTimers.delete(key);
      try {
        this.getTokenCalibrationStore()?.save({
          providerId,
          model,
          ratio: snapshot.ratio,
          samples: snapshot.samples,
          updatedAt: Date.now(),
        });
      } catch (e) {
        log.warn({ err: String(e), providerId, model }, 'token calibration save failed');
      }
    }, 2000);
    this.tokenCalibrationTimers.set(key, timer);
  }

  /**
   * v3.6.2 · 按路由读取压缩阈值；非法组合回退全局默认。
   * v3.9.4 · 成员档（profile='member'）默认更早触发压缩并少保留轮次，控制团队长任务上下文成本。
   */
  private readCompactionPolicy(providerId?: string, profile: 'main' | 'member' = 'main'): {
    softThreshold: number;
    hardThreshold: number;
    protectedTurns: number;
  } {
    const cfg = vscode.workspace.getConfiguration('devSeeker');
    const level = /:llm:L([123])$/i.exec(providerId ?? '')?.[1];
    const readPositive = (key: string, fallback: number): number => {
      const value = cfg.get<number>(key, 0);
      return Number.isFinite(value) && value > 0 ? value : fallback;
    };
    const globalSoft = readPositive('agent.compactionSoftThreshold', 0.35);
    const globalHard = readPositive('agent.compactionHardThreshold', 0.55);
    const soft = level
      ? readPositive(`models.llm.level${level}.compactionSoftThreshold`, globalSoft)
      : globalSoft;
    const hard = level
      ? readPositive(`models.llm.level${level}.compactionHardThreshold`, globalHard)
      : globalHard;
    const protectedRaw = cfg.get<number>('agent.compactionProtectedTurns', 2);
    const protectedTurns = Number.isFinite(protectedRaw)
      ? Math.max(1, Math.min(10, Math.floor(protectedRaw)))
      : 2;
    const base = soft <= 0 || hard <= 0 || soft >= hard
      ? (() => {
          log.warn({ providerId, soft, hard }, 'invalid compaction thresholds; using defaults');
          return { softThreshold: 0.35, hardThreshold: 0.55, protectedTurns };
        })()
      : { softThreshold: soft, hardThreshold: hard, protectedTurns };
    if (profile !== 'member') return base;
    const explicitNumber = (key: string): number | undefined => {
      try {
        const inspect = (cfg as unknown as {
          inspect?: <T>(k: string) => {
            globalValue?: T;
            workspaceValue?: T;
            workspaceFolderValue?: T;
          } | undefined;
        }).inspect;
        const i = inspect?.call(cfg, key);
        const v = i?.workspaceFolderValue ?? i?.workspaceValue ?? i?.globalValue;
        return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
      } catch {
        return undefined;
      }
    };
    const levelSoftKey = level ? `models.llm.level${level}.compactionSoftThreshold` : undefined;
    const levelHardKey = level ? `models.llm.level${level}.compactionHardThreshold` : undefined;
    const mainCustomized = explicitNumber('agent.compactionSoftThreshold') !== undefined
      || explicitNumber('agent.compactionHardThreshold') !== undefined
      || explicitNumber('agent.compactionProtectedTurns') !== undefined
      || (levelSoftKey !== undefined && explicitNumber(levelSoftKey) !== undefined)
      || (levelHardKey !== undefined && explicitNumber(levelHardKey) !== undefined);
    // v3.9.4 · 未显式配置成员档时：若用户显式定制过主/路由压缩策略则继承之，否则用更保守的成员默认值
    const memberSoft = explicitNumber('collab.memberCompactionSoftThreshold')
      ?? (mainCustomized ? base.softThreshold : Math.min(base.softThreshold, 0.30));
    const memberHard = explicitNumber('collab.memberCompactionHardThreshold')
      ?? (mainCustomized ? base.hardThreshold : Math.min(base.hardThreshold, 0.45));
    const memberProtectedRaw = explicitNumber('collab.memberCompactionProtectedTurns')
      ?? (mainCustomized ? base.protectedTurns : Math.min(base.protectedTurns, 1));
    const memberProtected = Number.isFinite(memberProtectedRaw)
      ? Math.max(1, Math.min(10, Math.floor(memberProtectedRaw)))
      : 1;
    if (memberSoft <= 0 || memberHard <= 0 || memberSoft >= memberHard) {
      log.warn(
        { providerId, memberSoft, memberHard },
        'invalid member compaction thresholds; falling back to main policy',
      );
      return base;
    }
    return {
      softThreshold: memberSoft,
      hardThreshold: memberHard,
      protectedTurns: memberProtected,
    };
  }

  /**
   * 构建 SubagentRunner 依赖（W6b4）。
   * - provider：优先用当前 activeProvider；否则从 registry 按 defaultProvider 回退
   * - toolRegistry：共享主 registry（Runner 内用 toolFilter 按白名单裁剪）
   */
  private buildSubagentRunnerDeps(): SubagentRunnerDeps {    const registry = getProviderRegistry();
    let provider: IProvider | undefined;
    if (this.activeProviderId) {
      provider = registry.get(this.activeProviderId);
    }
    if (!provider) {
      provider = registry.getDefaultProvider('llm');
    }
    if (!provider) {
      throw new AgentError({
        code: ErrorCodes.SUBAGENT_FAILED,
        message: '无可用 Provider，请先在 DevSeeker 设置中填入 API Key。',
      });
    }
    const workspaceRoot = getPrimaryRootPath();
    // v1.6.0 · 传入 contextWindow，让子代理 ContextManager 能正确压缩
    const contextWindow = (provider as any)?.contextWindow ?? undefined;
    const requestLimits = this.readRequestLimits(provider.id, contextWindow);
    // Vision SubAgent 专用：从 vllm 轨获取**真正具备 vision 能力**的视觉模型 provider
    // （getVisionProvider 按 capabilities 硬过滤，不会返回不支持图像的占位 Provider）
    const visionProvider = registry.getVisionProvider();
    // M3-H · 可写子代理：写动作必须走主会话同一审批门 + 同一 checkpoint 会话，
    // 否则就是“静默写入”（用户无法审批/回滚），属安全回退。
    const writeEnabled = vscode.workspace
      .getConfiguration('devSeeker')
      .get<boolean>('subagent.writeEnabled', true);
    const auditSink: import('../core/tools/approval-audit.js').ApprovalAuditSink | undefined =
      workspaceRoot ? new FileApprovalAuditSink(workspaceRoot) : undefined;
    const checkpointCoordinator = this.getCheckpointCoordinator();
    const sessionId = this.currentSession?.id;
    return {
      provider,
      toolRegistry: this.toolRegistry,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(requestLimits ? { requestLimits } : {}),
      compactionPolicy: this.readCompactionPolicy(provider.id),
      tokenCalibrator: this.getTokenCalibrator(provider.id, provider.modelId),
      ...(visionProvider ? { visionProvider } : {}),
      // 子代理 prompt 人格化："of DevSeeker" → "of {nickname}"
      nickname: this.getNickname(),
      approvalGate: this.approvalGate,
      ...(auditSink ? { auditSink } : {}),
      ...(checkpointCoordinator ? { checkpointCoordinator } : {}),
      ...(sessionId ? { checkpointSessionId: sessionId } : {}),
      checkpointMessages: () => this.taskLoop?.getHistorySnapshot() ?? [],
      writeEnabled,
      // v2.6 · 成员同文件写锁（按会话生命周期重置）
      writeLocks: this.writeLocks,
      // v2.7.2 · 成员终端与主 loop 同审批策略（safe=auto / risky=confirm）
      getApprovalPolicy: () => ({
        overrides: this.approvalOverridesCache,
        ...(this.approvalPolicyTableCache ? { policyTable: this.approvalPolicyTableCache } : {}),
      }),
      // v2.8.3 · 团队成员 = 专家模式成员：与主智能体同一套 L0/L1/L2 提示词层
      buildTeamMemberPrompt: (args) => this.buildTeamMemberSystemPrompt(args),
      // §8.15.1 · 子代理（Implement 等）共用同一编辑上下文索引
      ...(this.editContextCodebaseIndex ? { codebaseIndex: this.editContextCodebaseIndex() } : {}),
      ...(this.editContextGraph ? { editContext: {
        graph: this.editContextGraph(),
        ...(this.editContextLsp ? { getDocumentSymbols: this.editContextLsp().getDocumentSymbols } : {}),
      } } : {}),
    };
  }

  // ─────────── Checkpoint 命令入口（W5b2b） ───────────

  /**
   * 列出当前 session 的 checkpoint 元信息（按 createdAt 升序）。
   * 无 session / 无工作区 → 返回 []。
   */
  async listCheckpoints(): Promise<CheckpointMeta[]> {
    const coordinator = this.getCheckpointCoordinator();
    if (!coordinator || !this.currentSession) return [];
    return coordinator.list(this.currentSession.id);
  }

  /** 返回当前 session id，供侧边栏 TreeView 判空使用 */
  getCurrentSessionId(): string | undefined {
    return this.currentSession?.id;
  }

  /** 重新激活已失效的搜索 API Key（Tavily/Bocha） */
  reactivateSearchKeys(): { tavily: number; bocha: number } {
    const tavily = this.tavilyKeyPool?.reactivateAll() ?? 0;
    const bocha = this.bochaKeyPool?.reactivateAll() ?? 0;
    log.info({ tavily, bocha }, 'reactivated search API keys');
    return { tavily, bocha };
  }

  /**
   * FR-10.1 R1 · 打断当前任务：**本轮结束后**暂停（不硬杀正在执行的工具）。
   *
   * 与 Stop（`abort`，立即中止）区分：打断要求"工作区无半成品"（AC-10.1.1），
   * 所以这里只登记意图，由 `onLoopTurnEnd` 在轮边界真正落暂停态。
   * 任务已经不在跑（例如刚好收尾）时直接进暂停态。
   */
  /** v3.6.2 · 手动压缩当前会话上下文。 */
  async compactSession(): Promise<void> {
    const loop = this.taskLoop;
    if (!loop) {
      void vscode.window.showWarningMessage('当前没有可压缩的会话，请先发送一条消息。');
      return;
    }
    const res = await loop.compactNow();
    if (res.ok) {
      // 手动压缩不经过 onTurnEnd，必须主动把新 history 落库。
      this.scheduleTurnPersist(loop);
      void vscode.window.showInformationMessage(res.message);
    } else {
      void vscode.window.showWarningMessage(res.message);
    }
  }

  /** v3.6.2 · 查看当前会话的压缩检查点（只读审计）。 */
  async showCompactionCheckpoints(): Promise<void> {
    const sessionId = this.currentSession?.id;
    if (!sessionId) {
      void vscode.window.showWarningMessage('当前没有会话。');
      return;
    }
    const store = this.getCompactionCheckpointStore();
    if (!store) {
      void vscode.window.showWarningMessage('检查点存储不可用。');
      return;
    }
    const byId = new Map<string, CompactionCheckpoint>();
    for (const cp of store.listBySession(sessionId, 50)) byId.set(cp.id, cp);
    // 兼容 v10 旧检查点：当时没有 session_id，主 agent 的 owner_id 就是 session id。
    for (const cp of store.list('main', sessionId, 50)) byId.set(cp.id, cp);
    const checkpoints = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
    if (checkpoints.length === 0) {
      void vscode.window.showInformationMessage('当前会话还没有压缩检查点。');
      return;
    }
    const pick = await vscode.window.showQuickPick(
      checkpoints.map((cp) => ({
        label: `${new Date(cp.createdAt).toLocaleString()} · ${cp.scope}/${cp.ownerId} · ${cp.reason}`,
        description: cp.summary.split('\n').find((line) => line.trim())?.slice(0, 120) ?? '',
        detail: `${cp.removedMessages.length} 条原始消息 · ${cp.beforeBytes ?? '?'} → ${cp.afterBytes ?? '?'} bytes`,
        checkpoint: cp,
      })),
      { placeHolder: '选择要查看的压缩检查点' },
    );
    if (!pick) return;
    const cp = pick.checkpoint;
    const lines: string[] = [
      '# Compaction Checkpoint',
      '',
      `- id: \`${cp.id}\``,
      `- scope: ${cp.scope}`,
      `- owner: ${cp.ownerId}`,
      `- session: ${cp.sessionId ?? sessionId}`,
      `- task: ${cp.taskId ?? '(none)'}`,
      `- reason: ${cp.reason}`,
      `- time: ${new Date(cp.createdAt).toISOString()}`,
      `- range: ${cp.rangeStart ?? '?'}..${cp.rangeEnd ?? '?'}`,
      `- provider/model: ${cp.providerId ?? '?'} / ${cp.model ?? '?'}`,
      `- usage: ${cp.usage ? `${cp.usage.promptTokens} prompt + ${cp.usage.completionTokens} completion` : '(none)'}`,
      `- bytes: ${cp.beforeBytes ?? '?'} → ${cp.afterBytes ?? '?'}`,
      `- marker: ${cp.marker ?? '(none)'}`,
      '',
      '## Summary',
      '',
      cp.summary,
      '',
      `## Removed Messages (${cp.removedMessages.length})`,
      '',
    ];
    for (const message of cp.removedMessages.slice(0, 20)) {
      const text = typeof message.content === 'string'
        ? message.content
        : message.content?.map((part) => (part.type === 'text' ? part.text : '[image]')).join('\n') ?? '';
      lines.push(`### ${message.role}${message.name ? ` (${message.name})` : ''}`);
      lines.push('');
      lines.push(text.slice(0, 1000) || '(empty)');
      lines.push('');
    }
    if (cp.removedMessages.length > 20) {
      lines.push(`… 另有 ${cp.removedMessages.length - 20} 条原始消息未展开`);
    }
    const doc = await vscode.workspace.openTextDocument({ content: lines.join('\n'), language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /** v3.6.2 · 从追加式压缩事件重放最近一次压缩后的 history（主/成员流可选）。 */
  async showCompactionReplay(): Promise<void> {
    const sessionId = this.currentSession?.id;
    if (!sessionId) {
      void vscode.window.showWarningMessage('当前没有会话。');
      return;
    }
    const streams = this.listReplayStreams(sessionId);
    if (streams.length === 0) {
      void vscode.window.showInformationMessage('当前会话没有可回放的压缩事件。');
      return;
    }
    let selected = streams[0]!;
    if (streams.length > 1) {
      const pick = await vscode.window.showQuickPick(
        streams.map((stream) => ({
          label: `${stream.scope === 'main' ? '主 Agent' : '成员'} · ${stream.ownerId}`,
          description: `${stream.event.reason} · ${new Date(stream.event.createdAt).toLocaleString()}`,
          detail: `${stream.event.afterMessages?.length ?? 0} 条 after 快照`,
          stream,
        })),
        { placeHolder: '选择要回放的事件流' },
      );
      if (!pick) return;
      selected = pick.stream;
    }
    const { event, scope, ownerId } = selected;
    const replayed = this.getReplayedSessionMessages(sessionId, scope, ownerId);
    if (!replayed) {
      void vscode.window.showInformationMessage('当前事件流没有可回放的 after 快照。');
      return;
    }
    const lines: string[] = [
      '# Compaction Replay',
      '',
      `- event: ${event.id ?? '?'}`,
      `- scope/owner: ${event.scope}/${event.ownerId}`,
      `- reason: ${event.reason}`,
      `- time: ${new Date(event.createdAt).toISOString()}`,
      `- after messages: ${event.afterMessages.length}`,
      `- later turn messages: ${replayed.length - event.afterMessages.length}`,
      '',
      '## Replayed History',
      '',
    ];
    replayed.forEach((message, index) => {
      const text = typeof message.content === 'string'
        ? message.content
        : message.content?.map((part) => (part.type === 'text' ? part.text : '[image]')).join('\n') ?? '';
      lines.push(`### ${index + 1}. ${message.role}${message.name ? ` (${message.name})` : ''}`);
      lines.push('');
      lines.push(text.slice(0, 2000) || '(empty)');
      lines.push('');
    });
    const doc = await vscode.workspace.openTextDocument({ content: lines.join('\n'), language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /** v3.6.4 · 只读校验当前会话快照与事件回放是否一致。 */
  async validateSessionIntegrity(): Promise<void> {
    const session = this.currentSession;
    if (!session) {
      void vscode.window.showWarningMessage('当前没有会话。');
      return;
    }
    const replay = this.getReplayedSessionMessages(session.id);
    const result = validateSessionSnapshot(session.messages, replay);
    if (result.ok) {
      void vscode.window.showInformationMessage(
        result.issue === 'no_replay'
          ? '没有压缩回放基线，无法比较。'
          : `会话校验通过（${result.snapshotCount} 条消息）。`,
      );
      return;
    }
    void vscode.window.showWarningMessage(result.message ?? '会话快照与事件回放不一致。');
  }

  private async saveReplayedSession(
    session: StoredSession,
    replay: readonly Message[],
  ): Promise<string | undefined> {
    if (this.currentSession?.id !== session.id) {
      throw new Error('会话已切换，取消本次修复');
    }
    const root = getPrimaryRootPath();
    let backupPath: string | undefined;
    if (root) {
      const backupDir = path.join(root, '.devseeker', 'backups');
      await fs.mkdir(backupDir, { recursive: true });
      backupPath = path.join(backupDir, `session-${session.id}-${Date.now()}.json`);
      await fs.writeFile(backupPath, JSON.stringify(session.messages, null, 2), 'utf8');
    }
    // 备份是异步的；落库前再确认会话未被切走、任务未启动。
    if (this.currentSession?.id !== session.id || this.taskLoop?.isRunning()) {
      throw new Error('会话状态已变化，取消本次修复');
    }
    const next: StoredSession = {
      ...session,
      updatedAt: Date.now(),
      messages: replay.filter((message) => message.role !== 'system'),
    };
    await this.sessionStore.saveSession(next);
    this.currentSession = next;
    this.taskLoop = null;
    this.pushSessionList();
    return backupPath;
  }

  /** v3.6.4 · 备份当前快照后，用压缩事件 + 后续 turn 事件修复会话快照。 */
  async repairSessionFromEvents(): Promise<void> {
    const session = this.currentSession;
    if (!session) {
      void vscode.window.showWarningMessage('当前没有会话。');
      return;
    }
    if (this.taskLoop?.isRunning()) {
      void vscode.window.showWarningMessage('任务运行中，请先停止任务再修复会话。');
      return;
    }
    const mainEvent = this.getCompactionEventStore()?.latest(session.id, 'main', session.id);
    if (!mainEvent || mainEvent.baseEventSeq === undefined) {
      void vscode.window.showWarningMessage(
        '当前会话没有可用的主 agent 回放基线（压缩事件缺少 base_event_seq），无法自动修复。',
      );
      return;
    }
    const replay = this.getReplayedSessionMessages(session.id, 'main', session.id);
    if (!replay) {
      void vscode.window.showWarningMessage('没有可用的压缩回放基线，无法修复。');
      return;
    }
    const result = validateSessionSnapshot(session.messages, replay);
    if (result.ok) {
      void vscode.window.showInformationMessage('会话快照已与回放一致，无需修复。');
      return;
    }
    if (!result.recoverable) {
      const choice = await vscode.window.showWarningMessage(
        `${result.message ?? '会话快照与回放不一致'}。`
        + '当前快照可能包含回放中没有的新消息，继续修复会覆盖这些内容。',
        { modal: true },
        '仍然修复',
      );
      if (choice !== '仍然修复') return;
    }
    try {
      const backupPath = await this.saveReplayedSession(session, replay);
      void vscode.window.showInformationMessage(
        `会话已按事件回放修复${backupPath ? `；原快照备份：${backupPath}` : ''}。`,
      );
    } catch (e) {
      log.warn({ err: String(e), sessionId: session.id }, 'repairSessionFromEvents failed');
      void vscode.window.showErrorMessage('会话修复失败，原快照未修改。');
    }
  }

  /**
   * v3.7.1 · 加载时安全自动恢复。
   * 仅当快照是回放的严格前缀（丢消息）时自动补齐；快照有回放外内容时分叉不覆盖。
   */
  private async autoRepairSessionIfSafe(sessionId: string): Promise<void> {
    const mode = vscode.workspace
      .getConfiguration('devSeeker.agent')
      .get<string>('sessionRecoveryMode', 'auto');
    if (mode === 'off') return;
    const session = this.currentSession;
    if (!session || session.id !== sessionId) return;
    const mainEvent = this.getCompactionEventStore()?.latest(sessionId, 'main', sessionId);
    if (!mainEvent || mainEvent.baseEventSeq === undefined) return;
    const replay = this.getReplayedSessionMessages(sessionId, 'main', sessionId);
    if (!replay) return;
    const result = validateSessionSnapshot(session.messages, replay);
    if (result.ok || result.issue === 'no_replay') return;
    if (mode !== 'auto' || !result.recoverable || this.taskLoop?.isRunning()) {
      log.warn(
        {
          sessionId,
          issue: result.issue,
          snapshotCount: result.snapshotCount,
          replayCount: result.replayCount,
          baseEventId: mainEvent?.id,
          baseEventSeq: mainEvent?.baseEventSeq,
          baseEventCreatedAt: mainEvent?.createdAt,
        },
        'session snapshot differs from compaction replay; manual repair required',
      );
      if (result.issue === 'snapshot_extends' || result.issue === 'diverged') {
        void vscode.window.showWarningMessage(
          `会话快照与事件回放不一致（${result.issue}），为保护未落事件的内容未自动覆盖；`
          + '如确认需要修复，请执行 Repair Session from Events。',
        );
      }
      return;
    }
    try {
      const backupPath = await this.saveReplayedSession(session, replay);
      log.warn(
        { sessionId, snapshotCount: result.snapshotCount, replayCount: result.replayCount, backupPath },
        'session snapshot auto-repaired from event replay',
      );
      void vscode.window.showInformationMessage(
        `会话快照缺失 ${result.replayCount - result.snapshotCount} 条消息，已按事件回放自动修复`
        + `${backupPath ? `；原快照备份：${backupPath}` : ''}。`,
      );
    } catch (e) {
      log.warn({ err: String(e), sessionId }, 'auto session repair failed');
    }
  }

  private async validateSessionSnapshotOnLoad(sessionId: string): Promise<void> {
    await this.autoRepairSessionIfSafe(sessionId);
  }

  pauseTask(): void {
    const loop = this.taskLoop;
    if (!loop || !this.activeProviderId) return;
    // 重复暂停（命令与按钮各点一次）不得把积压队列清空
    if (this.pausedContext) return;
    if (!loop.isRunning()) {
      this.enterPausedState(loop);
      return;
    }
    if (this.pauseRequestedForLoop === loop) return;
    this.pauseRequestedForLoop = loop;
    log.info({ taskId: loop.taskId }, 'pause requested; will take effect at turn end');
  }

  /**
   * 真正进入暂停态：快照上下文 → 中止当前 loop → 推出暂停横幅。
   *
   * 只在轮边界（`onLoopTurnEnd`）或任务已收尾时调用；快照必须取在 abort 之前，
   * 否则可能拿到被中断后的半截历史。
   */
  private enterPausedState(loop: TaskLoop): void {
    if (this.pausedContext) return;
    this.pauseRequestedForLoop = undefined;
    const providerId = this.activeProviderId;
    if (!providerId) return;

    // 保存暂停上下文
    const priorMessages = loop.getHistorySnapshot();
    // v2.6 · 暂停同样要保住「运行中追加的指令」：abort 会把它当成用户主动停止而丢弃，
    // 但用户点的是「本轮结束后暂停」，那些话还没被处理，必须转入积压队列。
    const queuedSteering = loop.takePendingSteering().map((text) => ({ text }));
    // 记下原始任务头：续跑时若拿「[用户暂停后继续]」当任务头，
    // 事后中断恢复的提示里就只剩一句占位话，原始目标丢失。
    const firstUser = priorMessages.find((m) => m.role === 'user');
    this.pausedContext = {
      userInput: '[用户暂停后继续]',
      priorMessages,
      providerId,
      modelOverride: undefined,
      queue: queuedSteering,
      ...(typeof firstUser?.content === 'string' && firstUser.content.trim()
        ? { originHead: firstUser.content.slice(0, 200) }
        : {}),
    };

    // 中止当前 loop（此刻本轮工具已执行完毕，不会留下半成品文件）
    loop.abort();
    try { this.terminalManager.killAll(); } catch { /* ignore */ }

    // FR-10.1 AC-10.1.3 · 暂停横幅（继续 / 终止）
    this.post({ type: 'task_paused', paused: true, queued: queuedSteering.length });
    log.info({ taskId: loop.taskId }, 'TaskLoop paused at turn boundary');
  }

  /**
   * FR-10.2 R3 · 暂停期间的新输入：入队，不丢、也不开新任务。
   *
   * 恢复时按顺序并进对话历史（R1），终止时统一标记「已降级」（R2）。
   * 图片不入队：暂停时没有视觉路由，硬塞进去会让恢复那轮整轮失败，
   * 这里明确提示用户重发，而不是静默丢弃。
   */
  private enqueueWhilePaused(text: string, images?: readonly string[]): void {
    const ctx = this.pausedContext;
    if (!ctx) return;
    const trimmed = text.trim();
    if (!trimmed && (!images || images.length === 0)) return;
    const item = {
      text: trimmed,
      ...(images && images.length > 0 ? { images } : {}),
    };
    ctx.queue.push(item);
    // FR-10.2 R3 · 入队即落库：宿主重启后这条消息仍在会话记录里（不会静默消失）。
    // 前缀让用户在历史里一眼看出「说了但还没被执行」。
    void this.persistPausedQueueMessage(queuedMessageText(item));
    if (images && images.length > 0) {
      this.post({
        type: 'team_feedback_result',
        payload: {
          teamId: '',
          action: 'hold',
          reason: `任务已暂停：消息已入队（${ctx.queue.length} 条）。图片不会随队列重放，请在继续后重新发送`,
        },
      });
    }
    this.post({ type: 'task_paused', paused: true, queued: ctx.queue.length });
    log.info({ queued: ctx.queue.length }, 'user input queued while paused');
  }

  /**
   * FR-10.2 R3 · 把一条积压消息写进当前会话（前缀 `PAUSED_QUEUE_PREFIX`）。
   *
   * 只 upsert，不推 history：暂停期间推 history 会连同主区域窗口一起重置。
   */
  private async persistPausedQueueMessage(text: string): Promise<void> {
    const session = this.currentSession;
    if (!session) return;
    const next: StoredSession = {
      ...session,
      messages: [...session.messages, { role: 'user', content: `${PAUSED_QUEUE_PREFIX}\n${text}` }],
      updatedAt: Date.now(),
    };
    this.currentSession = next;
    try {
      await this.sessionStore.saveSession(next);
    } catch (e) {
      log.warn({ err: String(e) }, 'persistPausedQueueMessage failed; queue stays in memory');
    }
  }

  /** 继续暂停的 Agent 任务（用保存的历史创建新 loop 继续对话） */
  async resumeTask(): Promise<void> {
    if (!this.pausedContext) {
      vscode.window.showWarningMessage(`${this.getNickname()}: 没有可继续的任务`);
      return;
    }

    const ctx = this.pausedContext;
    this.pausedContext = null;
    this.pauseRequestedForLoop = undefined;
    this.post({ type: 'task_paused', paused: false, queued: 0 });

    // 查找暂停时的 Provider
    const registry = getProviderRegistry();
    const provider = registry.get(ctx.providerId);
    if (!provider) {
      // PR-1 · 发车失败必须把暂停上下文还回去：否则积压消息与恢复入口一起丢
      this.pausedContext = ctx;
      this.post({ type: 'task_paused', paused: true, queued: ctx.queue.length });
      vscode.window.showErrorMessage(`${this.getNickname()}: 暂停时的 Provider 不可用，请手动发送新指令`);
      return;
    }

    this.activeProviderId = provider.id;

    // 清理旧 taskLoop
    if (this.taskLoop) {
      this.taskLoop.abort();
      this.taskLoop = null;
    }

    // FR-10.2 R1 · 积压消息按到达顺序并进历史（单独成 user 轮），恢复那一轮一并消费
    const queuedMessages: Message[] = ctx.queue.map((q) => ({ role: 'user', content: queuedMessageText(q) }));
    const priorMessages: Message[] = queuedMessages.length > 0
      ? [...ctx.priorMessages, ...queuedMessages]
      : ctx.priorMessages;
    // 光把消息放进上下文不等于会被处理（模型很可能只回一句"好的，继续"）。
    // 这里给一条明确指令，AC-10.2.1「积压 5 条 → 下一轮消费这 5 条」才有保证。
    const resumeInput = queuedMessages.length > 0
      ? `我在暂停期间留下了 ${queuedMessages.length} 条要求（见上），请按顺序逐条处理，并对每条给出结果；全部处理完再继续原任务。`
      : ctx.userInput;

    // 用保存的历史继续对话
    // v2.6 · 任务身份同样要交给下一次 runWithProvider（落库/收尾不接受当前会话漂移）
    this.pendingIdentity = this.currentSession
      ? { sessionId: this.currentSession.id, taskId: newSessionId() }
      : undefined;
    // v2.6 · 续跑同样属于「在飞任务」：不写标记的话，这次运行中途崩溃就没有恢复入口了。
    // 走的是 runWithProvider（不经 startTask），所以要在这里自己置位。
    this.inflightPending = true;
    this.pendingInflight = ctx.originHead ? { originHead: ctx.originHead } : {};
    await this.runWithProvider(
      provider,
      resumeInput,
      priorMessages,
      'resume-from-pause',
      undefined,
      undefined,
      ctx.modelOverride,
    );
  }

  /**
   * FR-10.2 R2 · 终止暂停中的任务。
   *
   * 「终止」不能只是把上下文扔掉：暂停期间用户说的话必须留在记录里，
   * 且状态可见（「已降级」）。所以把它们按原顺序写成 user 消息、
   * 前缀标注未执行，再整份落库 —— 用户回看会话时能清楚看到哪些话没被消费。
   */
  async terminateTask(): Promise<void> {
    const ctx = this.pausedContext;
    this.pausedContext = null;
    this.pauseRequestedForLoop = undefined;
    this.post({ type: 'task_paused', paused: false, queued: 0 });
    // 任务侧的 loop 可能还挂着（暂停时只 abort 未清引用），一并收掉
    if (this.taskLoop) {
      this.taskLoop.abort();
      this.taskLoop = null;
    }
    if (!ctx) return;

    const session = this.currentSession;
    if (!session || ctx.queue.length === 0) {
      log.info({ queued: ctx.queue.length }, 'task terminated; no queued messages');
      return;
    }

    // 积压消息在入队时已经落库（前缀 PAUSED_QUEUE_PREFIX），这里只改前缀。
    // 万一落库失败过，再按队列长度补齐缺失的条目，保证一条都不少。
    let rewritten = 0;
    const messages: Message[] = session.messages.map((m) => {
      if (typeof m.content !== 'string' || !m.content.startsWith(PAUSED_QUEUE_PREFIX)) return m;
      rewritten += 1;
      return { ...m, content: m.content.replace(PAUSED_QUEUE_PREFIX, DEGRADED_MESSAGE_PREFIX) };
    });
    const missing = ctx.queue.slice(rewritten).map((q) => ({
      role: 'user' as const,
      content: `${DEGRADED_MESSAGE_PREFIX}\n${queuedMessageText(q)}`,
    }));
    this.currentSession = {
      ...session,
      messages: [...messages, ...missing],
      updatedAt: Date.now(),
    };
    try {
      await this.sessionStore.saveSession(this.currentSession);
      this.pushSessionList();
      // 会话已经切走时不要再推 history：那会把新会话的消息流覆盖成旧会话的
      if (this.currentSession?.id === session.id) {
        this.post({
          type: 'history',
          messages: this.currentSession.messages
            .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool')
            .map((m) => ({
              role: m.role,
              content:
                typeof m.content === 'string'
                  ? m.content
                  : Array.isArray(m.content)
                    ? m.content
                        .filter((p) => p.type === 'text')
                        .map((p) => (p.type === 'text' ? p.text : ''))
                        .join('\n')
                    : '',
            })),
          sessionId: this.currentSession.id,
        });
      }
    } catch (e) {
      log.warn({ err: String(e) }, 'terminateTask: persist degraded messages failed');
    }
    log.info({ queued: ctx.queue.length }, 'task terminated; queued messages marked degraded');
  }

  /**
   * v2.6 · 会话切换 / 新建 / 清历史时丢弃暂停态。
   *
   * 暂停上下文绑定的是**旧会话**：带着它去新会话点「继续」，积压消息会被写进新会话。
   * 这里按「终止」语义先落盘（标记已降级），保证用户说过的话不丢。
   */
  private dropPausedTaskOnSessionChange(): void {
    if (!this.pausedContext) return;
    void this.terminateTask();
  }

  /** B-P1-5 · Context 面板使用，暴露当前 Mode（只读） */
  getCurrentMode() {
    return this.modeManager.getCurrent();
  }

  /** B-P1-6 · Cost Panel 使用，暴露当前 CostSummary 有效载荷（只读） */
  getCostSummaryPayload(): CostSummaryPayload {
    const s = this.costTracker.summary();
    const today = this.costTracker.todayCost();
    return {
      session: { ...s.session },
      total: { ...s.total },
      today: { CNY: today.CNY, USD: today.USD },
      byProvider: s.byProvider.map((x) => ({ ...x })),
    };
  }

  /** B-P1-16 · Cost Panel 使用，暴露当前 UsageStore（SQLite 只读接口） */
  getUsageStore(): SqliteUsageStore {
    return this.usageStore;
  }

  /** 定向删除一个 checkpoint，返回 true 表示确实移除 */
  async deleteCheckpoint(id: string): Promise<boolean> {
    const coordinator = this.getCheckpointCoordinator();
    if (!coordinator || !this.currentSession) return false;
    return coordinator.delete(id, this.currentSession.id);
  }

  /**
   * B-P1-15 · Checkpoints 时间线面板使用：
   * 读取某 checkpoint 的完整 payload（含 fileSnapshots），用于 Compare Diff。
   * 无 coordinator / 无 session → undefined。
   */
  async getCheckpointDetails(id: string): Promise<import('../core/checkpoints/index.js').Checkpoint | undefined> {
    const coordinator = this.getCheckpointCoordinator();
    if (!coordinator || !this.currentSession) return undefined;
    return coordinator.get(id, this.currentSession.id);
  }

  /**
   * 恢复某 checkpoint：
   * 1. store.revert 应用文件 + 取出 messages
   * 2. 写回 currentSession.messages + sessionStore
   * 3. 丢弃当前 taskLoop，向 webview 推送 history
   * 返回 undefined 当不可用（无 session / 无工作区）。
   */
  async revertCheckpoint(id: string): Promise<RevertResult | undefined> {
    const coordinator = this.getCheckpointCoordinator();
    if (!coordinator || !this.currentSession) return undefined;
    const sessionId = this.currentSession.id;
    // v1.9.0: 传入当前会话的 messages，用于新格式 checkpoint 按 messageCount 切片还原
    const result = await coordinator.revert({ id, sessionId, currentMessages: this.currentSession.messages });

    // 丢弃当前 loop，避免 revert 中途继续追加消息
    this.taskLoop?.abort();
    this.taskLoop = null;
    this.costTracker.resetSession();

    // 替换 session messages 并回写
    const now = Date.now();
    const nextSession: StoredSession = {
      ...this.currentSession,
      updatedAt: now,
      messages: result.messages.filter((m) => m.role !== 'system'),
      sessionCost: this.costTracker.summary().byProvider,
    };
    this.currentSession = nextSession;
    try {
      await this.sessionStore.saveSession(nextSession);
    } catch (e) {
      log.warn({ err: String(e) }, 'saveSession after revert failed');
    }

    // 推送 history 给 webview
    this.post({
      type: 'history',
      sessionId: nextSession.id,
      messages: nextSession.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool')
        .map((m) => ({
          role: m.role,
          content:
            typeof m.content === 'string'
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .filter((p) => p.type === 'text')
                    .map((p) => (p.type === 'text' ? p.text : ''))
                    .join('\n')
                : '',
        })),
    });
    this.pushSessionList();
    this.pushCostSummary();
    // 通知 Checkpoints 侧边栏刷新（W5b3）
    void vscode.commands.executeCommand('devSeeker.checkpoints.refresh');
    return result;
  }

  /** 命令入口：重建索引（带 VSCode 进度条 + webview 进度推送） */
  async reindexCodebase(): Promise<void> {
    const idx = await this.getCodebaseIndex();
    // B-1.0.1-D · 手动重建开始时状态栏置 indexing
    setIndexStatusBar('indexing', { message: '正在重建索引…' });
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'DevSeeker：建立代码库语义索引',
        cancellable: true,
      },
      async (progress, token) => {
        const ctl = new AbortController();
        token.onCancellationRequested(() => ctl.abort());
        // v1.2.2 · 接进度事件 → vscode 进度条 + 状态栏 + 日志
        const startedAt = Date.now();
        let lastChunksDone = 0;
        let lastLogged = 0;
        this._indexProgressListener = (p): void => {
          let pct = 0;
          let msg = '';
          if (p.phase === 'scanning') {
            msg = '扫描工作区…';
          } else if (p.phase === 'chunking') {
            msg = `切块 ${p.filesDone}/${p.filesTotal} files…`;
          } else if (p.phase === 'embedding') {
            const total = p.chunksTotal || 1;
            pct = Math.min(99, (p.chunksDone / total) * 100);
            const elapsed = (Date.now() - startedAt) / 1000;
            const rate = p.chunksDone > 0 ? p.chunksDone / elapsed : 0;
            const etaSec = rate > 0 ? Math.max(0, (total - p.chunksDone) / rate) : 0;
            const eta =
              etaSec > 60 ? `${Math.round(etaSec / 60)}m` : `${Math.round(etaSec)}s`;
            msg = `向量化 ${p.chunksDone}/${total} (${pct.toFixed(0)}%, ETA ~${eta})`;
          } else if (p.phase === 'saving') {
            pct = 99;
            msg = '写入磁盘…';
          } else if (p.phase === 'done') {
            pct = 100;
            msg = p.message ?? '完成';
          }
          // 增量 increment
          const inc = pct > lastChunksDone ? pct - lastChunksDone : 0;
          lastChunksDone = pct;
          progress.report({ message: msg, increment: inc });
          // 状态栏同步亜文本
          setIndexStatusBar('indexing', { message: msg });
          // 日志限频：embedding 阶段每 5% 打一条，避免洪水
          if (p.phase === 'embedding' && pct - lastLogged >= 5) {
            lastLogged = pct;
            log.info(
              { phase: p.phase, chunksDone: p.chunksDone, chunksTotal: p.chunksTotal, pct: Math.round(pct) },
              `[索引] ${msg}`,
            );
          } else if (p.phase !== 'embedding') {
            log.info({ phase: p.phase }, `[索引] ${msg}`);
          }
        };
        try {
          const stats = await idx.reindex();
          const workspaceRoot = getPrimaryRootPath() ?? '(未知)';
        // W7d3 · 持久化本次扫描到的文件数，供 pushIndexStatus / 黄条识别"空工作区"
        await this.context.workspaceState.update(
          LAST_REINDEX_FILES_SCANNED_KEY,
          stats.filesScanned,
        );
        // W7d2 · files=0 时用 Warning 而不是 Info，并给出诊断提示
        if (stats.filesScanned === 0) {
          // B-1.0.1-C · 将前 10 条被过滤样本拼接到诊断文案
          const sampleBlock =
            stats.filterSamples.length === 0
              ? '诊断样本：（根目录下亦无任何可采样条目、很可能确为空工作区）'
              : '诊断样本（前 ' +
                stats.filterSamples.length +
                ' 条被过滤条目）：\n' +
                stats.filterSamples
                  .map((s) => `  · [${s.reason}${s.detail ? ':' + s.detail : ''}] ${s.relPath}`)
                  .join('\n');
          const msg =
            `索引扫到 0 个源码文件（工作区: ${workspaceRoot}），索引未建立。\n` +
            `可能原因：\n` +
            `  (a) 当前 VSCode 未打开代码项目（File > Open Folder… 选择项目根目录）；\n` +
            `  (b) 工作区根目录下只有 zip/msi/exe 等非源码文件，子目录 .ts/.js/.py 等都被你想索引的单项目，需要重新 Open Folder 选到具体项目；\n` +
            `  (c) 工作区全被过滤目录占据（node_modules/.git/dist 等）。\n` +
            `白名单扩展名见 src/core/index/scanner.ts DEFAULT_INCLUDE_EXT。\n\n` +
            sampleBlock;
          void vscode.window.showWarningMessage(msg, { modal: false });
        } else {
          const msg = `索引完成：${stats.chunksEmbedded} chunks / ${stats.filesScanned} files，耗时 ${(stats.durationMs / 1000).toFixed(1)}s`;
          void vscode.window.showInformationMessage(msg);
        }
        this.pushIndexStatus();
        // 手动重建主索引后，独立的 Hybrid BM25 分量也必须重新加载/对账，否则融合源
        // 会继续返回旧符号与旧行号。
        this.hybridLexical?.invalidate();
        this.hybridLexical?.warmup();
        } catch (e) {
          const message = (e as Error).message || String(e);
          log.error({ err: message }, 'reindex failed');
          void vscode.window.showErrorMessage(`索引建立失败：${message}`);
          void this.pushIndexStatus(message);
        } finally {
          this._indexProgressListener = undefined;
        }
      },
    );
  }

  /** 注册文件保存监听器，做增量索引更新 */
  private registerFileWatcher(): void {
    // B-P2-4 · 用于包含外部改动（git pull / 外部编辑器）的索引塑念 IndexWatcher；
    // onDidSaveTextDocument 仍保留，用于 Rules/Skills/Hooks 配置的即时失效。
    // 扩展名判定提升为模块级：fsWatcher 增量与 graph 全量构建共用
    const isCodeFile = isIndexableCodeFile;
    const indexWatcher = new IndexFileWatcher({
      getIndex: async () => {
        try { return await this.getCodebaseIndex(); } catch { return undefined; }
      },
      isCodeFile,
      onError: makeDedupedWatcherErrorHandler('IndexWatcher'),
      debounceMs: 2000,
    });
    this.disposables.push({ dispose: () => indexWatcher.dispose() });

    // P3 接线补全 · 图索引增量更新：与 codebase 同款 watcher，但更新前需 AST 提取
    // （GraphFileSync 适配：读文件 → extractGraphData → 写图 + 跨文件解析）。
    // 空图守卫在 flush 内（size()===0 跳过），全量构建由 getGraphIndex 后台触发。
    const graphWatcher = new IndexFileWatcher({
      getIndex: async () => {
        const root = getPrimaryRootPath();
        if (!root) return undefined;
        try {
          const gIdx = await this.getGraphIndex();
          if (!gIdx) return undefined;
          return new GraphFileSync(gIdx, root);
        } catch {
          return undefined;
        }
      },
      isCodeFile,
      onError: makeDedupedWatcherErrorHandler('GraphWatcher'),
      debounceMs: 2000,
    });
    this.disposables.push({ dispose: () => graphWatcher.dispose() });

    // M8-1 · 词法融合分量的增量更新：与 codebase 同款 watcher，getIndex 返回 hybrid façade。
    // 非向量主档 → façade undefined（跳过）；未建/空库 → size=0 由 flush 空库守卫跳过（不冷建）。
    const hybridWatcher = new IndexFileWatcher({
      getIndex: async () => this.hybridLexical?.watcherTarget(),
      isCodeFile,
      onError: makeDedupedWatcherErrorHandler('HybridLexicalWatcher'),
      debounceMs: 2000,
    });
    this.disposables.push({ dispose: () => hybridWatcher.dispose() });

    // 全工作区文件监听（包含外部改动）
    const fsWatcher = vscode.workspace.createFileSystemWatcher('**/*');
    const toRel = (uri: vscode.Uri): string | undefined => {
      const rel = vscode.workspace.asRelativePath(uri, false);
      return rel || undefined;
    };
    const noteKnowledgeChange = (uri: vscode.Uri): void => {
      const rel = toRel(uri);
      if (rel && /^[.]devseeker[\\/]knowledge[\\/]/i.test(rel)) {
        this.invalidateKnowledgeIndex('knowledge file changed');
      }
    };
    const noteWorkspaceSkillChange = (uri: vscode.Uri): void => {
      if (uri?.fsPath && this.isSkillFile(uri.fsPath)) {
        this.skillLoader?.invalidate();
        void this.pushSkillList();
      }
    };
    this.disposables.push(
      fsWatcher,
      fsWatcher.onDidCreate((uri) => {
        noteWorkspaceSkillChange(uri);
        noteKnowledgeChange(uri);
        const rel = toRel(uri);
        if (rel) {
          indexWatcher.schedule(rel, 'update');
          graphWatcher.schedule(rel, 'update');
          hybridWatcher.schedule(rel, 'update');
        }
      }),
      fsWatcher.onDidChange((uri) => {
        noteWorkspaceSkillChange(uri);
        noteKnowledgeChange(uri);
        const rel = toRel(uri);
        if (rel) {
          indexWatcher.schedule(rel, 'update');
          graphWatcher.schedule(rel, 'update');
          hybridWatcher.schedule(rel, 'update');
        }
      }),
      fsWatcher.onDidDelete((uri) => {
        noteWorkspaceSkillChange(uri);
        noteKnowledgeChange(uri);
        const rel = toRel(uri);
        if (rel) {
          indexWatcher.schedule(rel, 'remove');
          graphWatcher.schedule(rel, 'remove');
          hybridWatcher.schedule(rel, 'remove');
        }
      }),
    );
    this.refreshGlobalSkillsWatcher();

    // 保留：onDidSaveTextDocument 用于 Rules/Skills/Hooks 的即时失效（需要内容同步），
    // 源码增量索引已走 fsWatcher 通路，此处不再重复调。
    const saveWatcher = vscode.workspace.onDidSaveTextDocument(async (doc) => {
      // Skills 先判：用户级目录（globalSkillsRoot 解析后的绝对路径）可能在任意位置，
      // 甚至在工作区之外，不能依赖 workspace-relative 路径。
      if (this.isSkillFile(doc.uri.fsPath)) {
        this.skillLoader?.invalidate();
        void this.pushSkillList();
      }

      const workspaceRoot = getPrimaryRootPath();
      if (!workspaceRoot) return;
      const relPath = vscode.workspace.asRelativePath(doc.uri, false);
      if (!relPath) return;

      // Rules 文件变更 → 失效规则缓存，下次 send 时重读
      if (/^[.]devseeker[\\/]rules[\\/].+\.mdx?$/i.test(relPath)) {
        this.ruleLoader?.invalidate();
      }

      // Hooks 配置变更 → 丢弃 HookManager，下次 send 时重读
      if (/^[.]devseeker[\\/]hooks\.json$/i.test(relPath)) {
        log.info('hooks.json changed; hook manager will reload on next send');
        this.hookManager = undefined;
      }
    });
    this.disposables.push(saveWatcher);
  }

  // ─────────── W7b4b · ask_user_question + Diff 预览 ───────────

  /**
   * AskUserQuestionTool 的 bridge：推 `ask_question` 到 webview，等用户回填或 abort。
   */
  private requestAskQuestion(
    requestId: string,
    questions: AskQuestionItem[],
    signal: AbortSignal,
  ): Promise<AskUserQuestionResponse> {
    return new Promise<AskUserQuestionResponse>((resolve, reject) => {
      if (signal.aborted) {
        resolve({ answers: [], cancelled: true });
        return;
      }
      const onAbort = () => {
        const entry = this.askPending.get(requestId);
        if (!entry) return;
        this.askPending.delete(requestId);
        try {
          entry.signal.removeEventListener('abort', entry.onAbort);
        } catch {
          /* ignore */
        }
        resolve({ answers: [], cancelled: true });
      };
      this.askPending.set(requestId, {
        resolve,
        reject,
        onAbort,
        signal,
        payload: { requestId, questions },
      });
      signal.addEventListener('abort', onAbort, { once: true });
      this.post({
        type: 'ask_question',
        payload: { requestId, questions },
      });
      log.info({ requestId, count: questions.length }, 'ask_question posted to webview');
    });
  }

  /** webview 把 ask_user_question 的回复传回来 */
  private handleAskQuestionResponse(
    requestId: string,
    answers: Array<{ question: string; selected: string[]; other?: string }>,
    cancelled?: boolean,
  ): void {
    const entry = this.askPending.get(requestId);
    if (!entry) {
      log.warn({ requestId }, 'ask_question_response for unknown requestId; drop');
      return;
    }
    this.askPending.delete(requestId);
    try {
      entry.signal.removeEventListener('abort', entry.onAbort);
    } catch {
      /* ignore */
    }
    entry.resolve({ answers, ...(cancelled ? { cancelled: true } : {}) });
  }

  /** 取消所有 pending ask（session 切换 / panel dispose） */
  private cancelAllPendingAsk(reason: string): void {
    // 通知 webview 关掉弹窗 UI（无论是否有 pending Promise：
    // webview 侧的 useState 可能仍持有上一次弹窗的状态）
    this.post({ type: 'dismiss_pending_dialogs' });
    if (this.askPending.size === 0) return;
    log.info({ count: this.askPending.size, reason }, 'cancel all pending ask');
    for (const [, entry] of this.askPending) {
      try {
        entry.signal.removeEventListener('abort', entry.onAbort);
      } catch {
        /* ignore */
      }
      entry.resolve({ answers: [], cancelled: true });
    }
    this.askPending.clear();
  }

  /** webview 把审批响应传回来 */
  private handleApprovalResponse(
    requestId: string,
    decision: 'allow_once' | 'remember' | 'deny' | 'redirect_terminal',
  ): void {
    const entry = this.approvalPending.get(requestId);
    if (!entry) {
      log.warn({ requestId }, 'approval_response for unknown requestId; drop');
      return;
    }
    this.approvalPending.delete(requestId);
    this.detachApprovalAbort(entry);
    if (decision === 'remember') {
      this.approvedExternalTools.add(entry.memoryKey);
      entry.resolve({ approved: true, remember: true });
    } else if (decision === 'allow_once') {
      entry.resolve({ approved: true });
    } else if (decision === 'redirect_terminal') {
      // 用户选择"终端运行"：返回 redirected=true，ToolRunner 会注入
      // terminalMode='user_visible' 后正常调 BashTool.execute()。
      entry.resolve({ approved: true, redirected: true });
    } else {
      entry.resolve({ approved: false });
    }
  }

  /** 摘掉审批挂起项上的 abort 监听，避免 listener 泄漏 */
  private detachApprovalAbort(entry: { onAbort?: () => void; signal?: AbortSignal }): void {
    if (!entry.onAbort || !entry.signal) return;
    try {
      entry.signal.removeEventListener('abort', entry.onAbort);
    } catch {
      /* ignore */
    }
  }

  /** 取消所有 pending approval（session 切换 / panel dispose / 用户中止） */
  private cancelAllPendingApprovals(reason: string): void {
    this.post({ type: 'dismiss_pending_dialogs' });
    if (this.approvalPending.size === 0) return;
    log.info({ count: this.approvalPending.size, reason }, 'cancel all pending approvals');
    for (const [, entry] of this.approvalPending) {
      this.detachApprovalAbort(entry);
      entry.resolve({ approved: false });
    }
    this.approvalPending.clear();
  }

  /**
   * 重放所有等待中的交互请求（webview 挂载/重载时调用）。
   *
   * 卡片契约 K4：【审批/提问必须无限等待且可作答】——等待的前提是 UI 可达。
   * webview 的 pending 状态是内存态（重载即丢），因此以扩展侧 Map 为唯一事实源重发；
   * 必须复用同一 requestId，保证用户响应能对上原 Promise（幂等：webview 侧按 requestId 去重）。
   */
  private replayPendingInteractions(): void {
    if (this.approvalPending.size > 0) {
      log.info({ count: this.approvalPending.size }, 'replaying pending approval_request(s) to webview');
      for (const [requestId, entry] of this.approvalPending) {
        this.post({ type: 'approval_request', payload: entry.payload });
        log.info({ requestId, tool: entry.toolName }, 'replayed approval_request');
      }
    }
    if (this.askPending.size > 0) {
      log.info({ count: this.askPending.size }, 'replaying pending ask_question(s) to webview');
      for (const [requestId, entry] of this.askPending) {
        this.post({ type: 'ask_question', payload: entry.payload });
        log.info({ requestId }, 'replayed ask_question');
      }
    }
  }

  /**
   * W9.14 · Markdown file:/// 链接点击 → 打开对应文件，可选跳到指定行。
   * 安全策略：路径允许绝对路径或工作区相对路径；
   * 严限制在当前工作区或用户级目录下，避免 webview 通过消息反射任意读文件。
   */
  private async handleOpenFile(
    targetPath: string,
    lineStart?: number,
    lineEnd?: number,
  ): Promise<void> {
    if (!targetPath || typeof targetPath !== 'string') return;
    let absPath = targetPath;
    if (!path.isAbsolute(absPath)) {
      const root = getPrimaryRootPath();
      if (!root) {
        log.warn({ targetPath }, 'open_file: no workspace root to resolve relative path');
        return;
      }
      absPath = path.join(root, absPath);
    }
    try {
      const uri = vscode.Uri.file(absPath);
      const doc = await vscode.workspace.openTextDocument(uri);
      const opts: vscode.TextDocumentShowOptions = { preview: false };
      if (typeof lineStart === 'number' && lineStart > 0) {
        const startLine = Math.max(0, lineStart - 1);
        const endLine =
          typeof lineEnd === 'number' && lineEnd >= lineStart ? lineEnd - 1 : startLine;
        const startPos = new vscode.Position(startLine, 0);
        const endPos = new vscode.Position(endLine, Number.MAX_SAFE_INTEGER);
        opts.selection = new vscode.Range(startPos, endPos);
      }
      await vscode.window.showTextDocument(doc, opts);
    } catch (e) {
      log.warn({ err: String(e), absPath }, 'open_file: failed to open');
      void vscode.window.showWarningMessage(`无法打开文件：${absPath}`);
    }
  }

  /**
   * W11.4 · 处理 webview 的 open_preview 请求——调用 vscode.env.openExternal
   * 打开外部浏览器。
   * 安全：仅允许 http/https；仅允许 localhost / 内网 （与 RunPreviewTool 同步）。
   */
  private async handleOpenPreview(url: string): Promise<void> {
    if (!url || typeof url !== 'string') return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      log.warn({ url }, 'open_preview: invalid URL');
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      log.warn({ url }, 'open_preview: rejected non-http(s) URL');
      return;
    }
    // 仅允许 localhost 类主机，与 RunPreviewTool 同策略
    const host = parsed.hostname.toLowerCase();
    const isLocal =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);
    if (!isLocal) {
      log.warn({ host }, 'open_preview: rejected non-local host');
      return;
    }
    try {
      await vscode.env.openExternal(vscode.Uri.parse(url));
    } catch (e) {
      log.warn({ err: String(e), url }, 'open_preview: openExternal failed');
    }
  }

  /**
   * W7b4b · 处理 webview 的 revert_step 请求。
   * 走现有 revertCheckpoint 流程（它会 apply files + 重置 session messages + 推 history）。
   */
  private async handleRevertStep(checkpointId: string): Promise<void> {
    try {
      const result = await this.revertCheckpoint(checkpointId);
      if (!result) {
        this.post({
          type: 'revert_step_result',
          checkpointId,
          ok: false,
          message: '当前无可恢复的 checkpoint（未打开工作区或无 session）',
        });
        return;
      }
      this.post({
        type: 'revert_step_result',
        checkpointId,
        ok: true,
        message: `已恢复 ${result.filesApplied} 个文件（删除 ${result.filesDeleted} 个，跳过 ${result.filesSkipped} 个）`,
      });
    } catch (e) {
      const err = toAgentError(e);
      this.post({
        type: 'revert_step_result',
        checkpointId,
        ok: false,
        message: err.toUserMessage(),
      });
    }
  }

  /**
   * cleanupCheckpointsOnAccept · 单文件 accept 后清理关联的 step checkpoint。
   *
   * 删除 label 以 "step:" 开头且 fileSnapshots 中只有一个文件且 relPath 匹配的 checkpoint。
   * turn-level checkpoint（含多个文件）不做处理。
   */
  private async cleanupCheckpointsOnAccept(acceptedRelPath: string): Promise<number> {
    const coordinator = this.getCheckpointCoordinator();
    if (!coordinator || !this.currentSession) return 0;
    const sessionId = this.currentSession.id;
    let removed = 0;
    try {
      const metas = await coordinator.list(sessionId);
      for (const meta of metas) {
        if (!meta.label || !meta.label.startsWith('step:')) continue;
        const cp = await coordinator.get(meta.id, sessionId);
        if (!cp) continue;
        // step checkpoint 只关联一个文件
        if (cp.fileSnapshots.length !== 1) continue;
        const snap = cp.fileSnapshots[0];
        if (snap.relPath === acceptedRelPath) {
          const ok = await coordinator.delete(meta.id, sessionId);
          if (ok) removed++;
        }
      }
    } catch (e) {
      log.warn({ err: String(e), relPath: acceptedRelPath }, 'cleanupCheckpointsOnAccept failed');
    }
    if (removed > 0) {
      log.info({ count: removed, relPath: acceptedRelPath }, 'cleaned up step checkpoints on accept');
    }
    return removed;
  }

  /**
   * cleanupAllStepCheckpoints · accept all 后清理所有 step checkpoint。
   * 仅删除 label 以 "step:" 开头的 checkpoint，turn-level 的保留。
   */
  private async cleanupAllStepCheckpoints(): Promise<number> {
    const coordinator = this.getCheckpointCoordinator();
    if (!coordinator || !this.currentSession) return 0;
    const sessionId = this.currentSession.id;
    let removed = 0;
    try {
      const metas = await coordinator.list(sessionId);
      for (const meta of metas) {
        if (!meta.label || !meta.label.startsWith('step:')) continue;
        const ok = await coordinator.delete(meta.id, sessionId);
        if (ok) removed++;
      }
    } catch (e) {
      log.warn({ err: String(e) }, 'cleanupAllStepCheckpoints failed');
    }
    if (removed > 0) {
      log.info({ count: removed }, 'cleaned up all step checkpoints on accept all');
    }
    return removed;
  }

  /**
   * W15.6 · 处理 webview 的 revert_hunk 请求。
   * 解析 hunk unified diff，在当前文件上执行精确回滚。
   */
  private async handleRevertHunk(relPath: string, hunkUnified: string, nonce: string): Promise<void> {
    try {
      const wsRoot = getPrimaryRootPath();
      if (!wsRoot) {
        void vscode.window.showErrorMessage('未打开工作区，无法回滚 hunk');
        this.post({ type: 'revert_hunk_result', nonce, ok: false, message: '未打开工作区' });
        return;
      }
      const absPath = resolveInsideWorkspace(wsRoot, relPath);
      // 安全校验：必须在工作区内
      if (!absPath) {
        void vscode.window.showErrorMessage('文件路径超出工作区范围');
        this.post({ type: 'revert_hunk_result', nonce, ok: false, message: '路径超出工作区' });
        return;
      }

      const parsed = parseUnifiedDiff(hunkUnified);
      if (!parsed.hunks[0]) {
        void vscode.window.showErrorMessage('无法解析 hunk diff');
        this.post({ type: 'revert_hunk_result', nonce, ok: false, message: '解析失败' });
        return;
      }

      const result = await revertHunk(absPath, parsed.hunks[0]);
      if (result.ok) {
        void vscode.window.showInformationMessage(result.message);
        this.post({ type: 'revert_hunk_result', nonce, ok: true, message: result.message });
      } else {
        void vscode.window.showWarningMessage(result.message);
        this.post({ type: 'revert_hunk_result', nonce, ok: false, message: result.message });
      }
    } catch (e) {
      const err = toAgentError(e);
      void vscode.window.showErrorMessage(`回滚 hunk 失败：${err.toUserMessage()}`);
      this.post({ type: 'revert_hunk_result', nonce, ok: false, message: err.toUserMessage() });
    }
  }

  /**
   * W7b4b · 工具成功执行后推送 unified diff 给 UI。
   * before 在 tool_exec_start 时同步 readFileSync；after 在此处异步读。
   *
   * 优化：
   * - 大文件 Diff 截断：超过 30 个 hunk 的 diff 只推前 30 个到 webview，防止 DOM 卡死
   * - 自动打开编辑器：文件修改后自动在编辑器中打开，并应用内联 hunk 装饰（Accept/Reject）
   * - 完整 diff 只给 InlineDiffController，不推 webview
   */
  private async emitToolDiff(
    toolCallId: string,
    toolName: string,
    pending: {
      relPath: string;
      absPath: string;
      before: string | undefined;
      checkpointPromise: Promise<string | undefined>;
    },
  ): Promise<void> {
    try {
      let after: string | undefined;
      try {
        after = await fs.readFile(pending.absPath, 'utf-8');
      } catch {
        after = undefined; // 文件被删除 / 读失败
      }
      if (pending.before === after) return;

      const created = pending.before === undefined && after !== undefined;
      const deleted = pending.before !== undefined && after === undefined;
      const diff = makeUnifiedDiff(pending.before, after, {
        relPath: pending.relPath,
        ...(created ? { created: true } : {}),
        ...(deleted ? { deleted: true } : {}),
      });
      if (!diff.unified) return;

      const checkpointId = await pending.checkpointPromise.catch(() => undefined);

      // 大文件 Diff 截断：webview 只渲染前 30 个 hunk，防止 DOM 卡死
      const truncResult = truncateUnifiedDiff(diff.unified);

      this.post({
        type: 'tool_diff',
        payload: {
          toolCallId,
          toolName,
          relPath: pending.relPath,
          unified: truncResult.unified,
          added: diff.added,
          removed: diff.removed,
          ...(checkpointId ? { checkpointId } : {}),
          ...(created ? { created: true } : {}),
          ...(deleted ? { deleted: true } : {}),
          ...(truncResult.truncated ? { truncated: true, totalHunks: truncResult.totalHunks, shownHunks: truncResult.shownHunks } : {}),
        },
      });

      // Phase 3 · 自动打开文件编辑器 + 应用内联 hunk 装饰
      // 完整 diff（未截断）给编辑器装饰用
      // 注意：deleted 文件跳过——快照/装饰只对存在的文件有意义，否则重开文件时会套用删除 diff
      if (DualMindChatPanel.inlineDiffController && diff.unified && !deleted) {
        try {
          // 自动打开被修改/新建的文件
          if (pending.absPath) {
            const doc = await vscode.workspace.openTextDocument(pending.absPath);
            // 仅在文件尚未打开时打开编辑器（preserveFocus 避免抢焦点）
            const alreadyOpen = vscode.window.visibleTextEditors.some(
              (e) => e.document.uri.fsPath === pending.absPath,
            );
            if (!alreadyOpen) {
              await vscode.window.showTextDocument(doc, {
                preserveFocus: true,
                preview: true,
                viewColumn: vscode.ViewColumn.Beside,
              });
            }
          }
          // await onToolDiff 确保编辑器已 visible 后再应用装饰
          await DualMindChatPanel.inlineDiffController?.onToolDiff(
            pending.absPath,
            pending.relPath,
            diff.unified, // 用完整 diff，不截断
            after, // 记录 after 签名：重开恢复前校验内容是否仍与 diff 匹配
          );
        } catch (e) {
          log.warn({ err: String(e), relPath: pending.relPath }, 'inlineDiff auto-open failed');
        }
      }
    } catch (e) {
      log.warn({ err: String(e), relPath: pending.relPath }, 'emitToolDiff failed');
    }
  }

  /**
   * Phase 3 · 恢复会话时重新生成 diff 数据推送到 webview + inline decorations。
   * 从 checkpoint 系统中提取每个唯一文件的最早 before 内容，
   * 读取当前磁盘文件作为 after，生成 unified diff 并推送。
   */
  private async restoreDiffsForSession(session: { id: string }): Promise<void> {
    // B5 · 防止同一 session 在未被切换走之前被重复恢复
    if (this.restoredDiffKeys.has(session.id)) {
      log.debug({ sessionId: session.id }, '[Phase3] restoreDiffsForSession: already restored, skipping');
      return;
    }
    // 捕获本次恢复的代数：await 期间若会话被切换/重置，代数递增 → 本次恢复中止
    const gen = this.restoreGeneration;
    try {
      const workspaceRoot = getPrimaryRootPath();
      if (!workspaceRoot) return;

      // CheckpointCoordinator 用于验证 checkpoint 系统可用性
      if (!this.getCheckpointCoordinator()) return;

      const store = new CheckpointStore({ workspaceRoot });
      const metas = await store.list(session.id);
      if (!metas || metas.length === 0) return;

      // 收集所有 checkpoint 的完整数据，按 relPath 聚合
      // 保留每个 relPath 的最早 before（第一个 checkpoint 中该文件的快照）
      const fileBeforeMap = new Map<string, string | null>();   // relPath → 最早的 before 内容
      const fileCheckpointMap = new Map<string, string>();       // relPath → 最早的 checkpointId

      for (const meta of metas) {
        const cp = await store.get(meta.id, session.id);
        if (!cp) continue;
        for (const snap of cp.fileSnapshots) {
          if (snap.skipped) continue;
          if (fileBeforeMap.has(snap.relPath)) continue; // 保留最早

          let beforeContent: string | null = null;
          if (snap.wasDeleted) {
            beforeContent = null; // 文件不存在
          } else if (snap.contentHash) {
            // 从内容池读取
            const poolPath = path.join(workspaceRoot, '.devseeker', 'files', snap.contentHash);
            try {
              beforeContent = await fs.readFile(poolPath, 'utf-8');
            } catch {
              beforeContent = null; // 池文件丢失
            }
          }
          fileBeforeMap.set(snap.relPath, beforeContent);
          fileCheckpointMap.set(snap.relPath, meta.id);
        }
      }

      if (fileBeforeMap.size === 0) return;

      // 会话已被切换/重置 → 本次恢复已过期，中止（避免旧会话快照混入新会话清单）
      if (gen !== this.restoreGeneration) {
        log.info({ sessionId: session.id }, '[Phase3] restoreDiffsForSession: superseded, aborting');
        return;
      }

      // 对每个唯一 relPath 生成 diff 并推送
      let diffIndex = 0;
      for (const [relPath, before] of fileBeforeMap) {
        const absPath = path.join(workspaceRoot, relPath);
        let after: string | undefined;
        try {
          after = await fs.readFile(absPath, 'utf-8');
        } catch {
          after = undefined; // 文件已删除
        }

        // 读文件 await 期间可能发生会话切换 → 推送前再次校验代数
        if (gen !== this.restoreGeneration) {
          log.info({ sessionId: session.id }, '[Phase3] restoreDiffsForSession: superseded, aborting');
          return;
        }

        // before === after → 无变更，跳过
        if (before === after) continue;

        const created = before === null && after !== undefined;
        const deleted = before !== null && after === undefined;
        const diff = makeUnifiedDiff(before ?? undefined, after, {
          relPath,
          ...(created ? { created: true } : {}),
          ...(deleted ? { deleted: true } : {}),
        });
        if (!diff.unified) continue;

        const checkpointId = fileCheckpointMap.get(relPath);
        diffIndex++;

        log.info(
          { relPath, added: diff.added, removed: diff.removed, checkpointId, restoredIdx: diffIndex },
          '[Phase3] restoreDiffsForSession: re-pushing tool_diff',
        );

        this.post({
          type: 'tool_diff',
          payload: {
            toolCallId: `${RESTORE_DIFF_TOOLCALL_PREFIX}${session.id}-${diffIndex}`,
            toolName: 'write_file',
            relPath,
            unified: diff.unified,
            added: diff.added,
            removed: diff.removed,
            ...(checkpointId ? { checkpointId } : {}),
            ...(created ? { created: true } : {}),
            ...(deleted ? { deleted: true } : {}),
          },
        });

        // 同时更新 inline decorations（异步避免阻塞 Extension Host）
        // deleted 文件跳过：快照/装饰只对存在的文件有意义（否则文件重建后会套用删除 diff）
        if (DualMindChatPanel.inlineDiffController && diff.unified && !deleted) {
          void Promise.resolve().then(() => {
            DualMindChatPanel.inlineDiffController?.onToolDiff(absPath, relPath, diff.unified, after);
          });
        }
      }

      log.info(
        { sessionId: session.id, totalFiles: fileBeforeMap.size, restoredDiffs: diffIndex },
        '[Phase3] restoreDiffsForSession: done',
      );
      this.restoredDiffKeys.add(session.id);
    } catch (e) {
      log.warn({ err: String(e), sessionId: session.id }, '[Phase3] restoreDiffsForSession failed');
    }
  }

  dispose(): void {
    DualMindChatPanel.current = undefined;
    if (this.storageMaintenanceTimer) {
      clearTimeout(this.storageMaintenanceTimer);
      this.storageMaintenanceTimer = undefined;
    }
    if (this.legacyMessageMigrationTimer) {
      clearTimeout(this.legacyMessageMigrationTimer);
      this.legacyMessageMigrationTimer = undefined;
    }
    if (this.costSummaryPushTimer) {
      clearTimeout(this.costSummaryPushTimer);
      this.costSummaryPushTimer = undefined;
    }
    this.taskLoop?.abort();
    // v2.8.6 · 未完成的成员任务回退为 queued，下次打开会话可恢复
    try {
      this.getMemberTaskStore()?.requeueAllRunning(this.currentSession?.id);
    } catch {
      /* 持久化失败不阻断 dispose */
    }
    // v2.8.5 · 常驻成员运行时：拒绝后续任务（当前任务自然结束）
    for (const agentId of [...this.pendingClarifications.keys()]) {
      this.cancelPendingClarification(agentId);
    }
    this.memberRuntimes.disposeAll();
    // M7-2 · 回收受控浏览器（异步、不阻塞 dispose；终止子进程 + 关 CDP 连接）
    for (const controller of this.browserControllers.values()) {
      void controller.close().catch(() => undefined);
    }
    this.browserControllers.clear();
    // M5-C1 · 释放事件节流器（flush 残留缓冲 + 清定时器）
    try {
      this.eventCoalescer?.dispose();
    } catch { /* ignore */ }
    this.eventCoalescer = null;
    // P0 · 记忆自动提炼：panel 关闭前对当前会话触发 onSessionEnd（异步，不阻塞 dispose）
    const memManager = this.memoryManager;
    const sessionMessages = this.currentSession?.messages;
    if (memManager && sessionMessages && sessionMessages.length > 0) {
      const endingSessionId = this.currentSession?.id ?? 'default';
      void this.extractionSessionContext.run(endingSessionId, () =>
        memManager.onSessionEnd(sessionMessages),
      ).catch((e) => {
        log.warn({ err: String(e) }, 'onSessionEnd failed on dispose');
      });
    }
    // W7b4b · 取消所有 pending ask
    this.cancelAllPendingAsk('panel disposed');
    this.cancelAllPendingApprovals('panel disposed');
    this.pendingDiffs.clear();
    // WP-11 · 关闭 MCP server 子进程/连接并注销工具
    if (this.mcpReloadTimer) {
      clearTimeout(this.mcpReloadTimer);
      this.mcpReloadTimer = undefined;
    }
    if (this.mcpManager) {
      const mgr = this.mcpManager;
      this.mcpManager = undefined;
      void mgr.stop(this.toolRegistry).catch(() => undefined);
    }
    try {
      this.globalSkillsWatcher?.dispose();
    } catch { /* ignore */ }
    this.globalSkillsWatcher = undefined;
    // 释放 embedding 子进程
    if (this._embedderCache && 'dispose' in this._embedderCache) {
      try { (this._embedderCache as { dispose(): void }).dispose(); } catch { /* ignore */ }
    }
    // 释放索引专用 DB 连接（sql.js 回退时避免内存快照残留）
    this.invalidateCodebaseIndex();
    // W7b4a: 清理所有后台 session + sweep timer
    try {
      this.terminalManager.dispose();
    } catch {
      /* ignore */
    }
    this.panel.dispose();
    while (this.disposables.length) {
      const d = this.disposables.pop();
      try {
        d?.dispose();
      } catch {
        /* ignore */
      }
    }
  }
}
