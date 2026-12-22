/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 工具层 barrel export
 */
export * from './types.js';
export { formatWithLineNumbers, detectLineNumberPrefix } from './result-formatter.js';
export { ToolRegistry, ToolRunner, type RunToolOptions } from './registry.js';
export { ReadFileTool, type ReadFileArgs } from './read_file.js';
export {
  TranslatePdfTool,
  type TranslatePdfArgs,
  type TranslatePdfDeps,
  parsePageRange,
} from './translate_pdf.js';
export { ListDirTool, type ListDirArgs } from './list_dir.js';
export { WriteFileTool, type WriteFileArgs, type WriteFileMode } from './write_file.js';
export { AppendFileTool, type AppendFileArgs } from './append_file.js';
export { DeleteFileTool, type DeleteFileArgs } from './delete_file.js';
export { SearchReplaceTool, type SearchReplaceArgs } from './search_replace.js';
export { HeadlessBashTool, type HeadlessBashArgs } from './headless-bash.js';
export { resolveWriteTargets, type ResolvedWriteTarget } from './write-targets.js';
export {
  resolveOsSandboxBackend,
  buildOsSandboxSpawn,
  buildOsSandboxSpawnForOptions,
  OsSandboxUnavailableError,
  type OsSandboxMode,
  type OsSandboxBackend,
  type OsSandboxOptions,
  type OsSandboxSpawnSpec,
} from './os-sandbox.js';
export { ApplyPatchTool, type ApplyPatchArgs } from './apply_patch.js';
export { EDIT_TOOL_NAMES, isEditTool, extractEditTargets } from './edit-tools.js';
export {
  parseApplyPatch,
  applyParsedPatch,
  extractPatchPaths,
  PatchFormatError,
  PatchApplyError,
  type ParsedPatch,
  type PatchOperation,
  type PatchFileChange,
} from './patch-format.js';
export { BashTool, type BashArgs, type BashToolDeps } from './bash.js';
export {
  GetTerminalOutputTool,
  type GetTerminalOutputArgs,
  type GetTerminalOutputDeps,
} from './get_terminal_output.js';
export {
  TerminalPool,
  type ITerminalPool,
  type TerminalSnapshot,
  type TerminalStatus,
  type SpawnOptions,
} from './terminal-pool.js';
export {
  classifyCommand,
  findBlacklistReason,
  findRiskyReason,
  looksReadOnly,
  BLACKLIST_RULES,
  RISKY_RULES,
  READ_ONLY_COMMANDS,
  type CommandSafety,
} from './safety-classifier.js';
export {
  decideApproval,
  DEFAULT_POLICY,
  type ApprovalDecision,
  type ApprovalContext,
  type ApprovalResult,
  type ApprovalPolicyTable,
} from './approval-policy.js';
export {
  SearchCodebaseTool,
  type SearchCodebaseArgs,
  type SearchCodebaseDeps,
} from './search_codebase.js';
export {
  SearchKnowledgeTool,
  type SearchKnowledgeArgs,
  type SearchKnowledgeDeps,
} from './search_knowledge.js';
export {
  GoToDefinitionTool,
  type GoToDefinitionArgs,
  type GoToDefinitionDeps,
} from './goto_definition.js';
export {
  FindReferencesTool,
  type FindReferencesArgs,
  type FindReferencesDeps,
} from './find_references.js';
export {
  DocumentSymbolTool,
  type DocumentSymbolArgs,
  type DocumentSymbolDeps,
} from './document_symbol.js';
export {
  WorkspaceSymbolTool,
  type WorkspaceSymbolArgs,
  type WorkspaceSymbolDeps,
} from './workspace_symbol.js';
export {
  GoToImplementationTool,
  type GoToImplementationArgs,
  type GoToImplementationDeps,
} from './goto_implementation.js';
export {
  CallHierarchyTool,
  type CallHierarchyArgs,
  type CallHierarchyDeps,
} from './call_hierarchy.js';
export {
  HoverTool,
  type HoverArgs,
  type HoverDeps,
} from './hover.js';
export {
  TypeDefinitionTool,
  type TypeDefinitionArgs,
  type TypeDefinitionDeps,
} from './type_definition.js';
export {
  LspTool,
  LSP_OPERATIONS,
  type LspToolArgs,
  type LspToolDeps,
  type LspOperation,
} from './lsp.js';
export {
  GetProblemsTool,
  type GetProblemsArgs,
  type GetProblemsDeps,
} from './get_problems.js';
export {
  UpdateMemoryTool,
  type UpdateMemoryArgs,
  type UpdateMemoryDeps,
} from './update_memory.js';
export { MemoryTool, type MemoryArgs, type MemoryToolDeps } from './memory.js';
export {
  SearchMemoryTool,
  type SearchMemoryArgs,
  type SearchMemoryDeps,
} from './search_memory.js';
export {
  FetchRulesTool,
  type FetchRulesArgs,
  type FetchRulesDeps,
} from './fetch_rules.js';
export {
  SkillTool,
  type SkillArgs,
  type SkillToolDeps,
} from './skill.js';
export {
  CreateSkillTool,
  type CreateSkillArgs,
  type CreateSkillDeps,
  slugifySkillName,
  renderSkillMd,
} from './create_skill.js';
export {
  CreateAgentTool,
  type CreateAgentArgs,
  type CreateAgentDeps,
  slugifyAgentName,
  renderAgentMd,
} from './create_agent.js';
export {
  SwitchModeTool,
  type SwitchModeArgs,
  type SwitchModeToolDeps,
  type SwitchModeApproval,
} from './switch_mode.js';
export {
  CreatePlanTool,
  type CreatePlanArgs,
  type CreatePlanWriteArgs,
  type CreatePlanNotifyArgs,
  type CreatePlanToolDeps,
  slugifyPlanName,
  planHash,
} from './create_plan.js';
export { UpdatePlanTool, type UpdatePlanArgs, type UpdatePlanToolDeps } from './update_plan.js';
// v2.1.7 · 团队进度上报（设计 §6.11 / FR-7）
export {
  ReportProgressTool,
  type ReportProgressArgs,
  type ReportProgressDeps,
} from './report_progress.js';
export { SearchWebTool, type SearchWebToolDeps } from './search_web.js';
export {
  FetchContentTool,
  type FetchContentToolDeps,
} from './fetch_content.js';
export { ReadUrlTool, type ReadUrlArgs } from './read_url.js';
export {
  RunPreviewTool,
  type RunPreviewArgs,
  type RunPreviewToolDeps,
  type PreviewRequest,
  type PreviewSink,
} from './run_preview.js';
export { AgentTool, type AgentToolArgs, type AgentToolDeps } from './agent.js';
export {
  TodoWriteTool,
  type TodoWriteArgs,
  type TodoWriteDeps,
} from './todo_write.js';
export {
  GitStatusTool,
  GitDiffTool,
  GitLogTool,
  defaultGitRunner,
  parseStatus,
  parseLog,
  type GitStatusArgs,
  type GitDiffArgs,
  type GitLogArgs,
  type GitToolsDeps,
  type GitRunner,
  type GitRunResult,
  type GitLogEntry,
  type ParsedStatus,
} from './git.js';
export {
  TraceErrorTool,
  type TraceErrorArgs,
  type TraceErrorDeps,
} from './trace_error.js';
export {
  GrepCodeTool,
  type GrepCodeArgs,
} from './grep_code.js';
export {
  GetRepoMapTool,
  type GetRepoMapArgs,
  type GetRepoMapDeps,
} from './get_repo_map.js';
export {
  SecurityScanTool,
  type SecurityScanArgs,
  type SecurityScanDeps,
} from './security_scan.js';
export { ListAgentsTool, type ListAgentsArgs, type ListAgentsDeps, type ListAgentsOutcome } from './list_agents.js';
export { WaitAgentTool, type WaitAgentArgs, type WaitAgentDeps, type WaitAgentOutcome } from './wait_agent.js';
export { InterruptAgentTool, type InterruptAgentArgs, type InterruptAgentDeps, type InterruptAgentOutcome } from './interrupt_agent.js';
export {
  RequestClarificationTool,
  type RequestClarificationArgs,
  type RequestClarificationDeps,
  type RequestClarificationOutcome,
} from './request_clarification.js';
export {
  ConfirmTaskTool,
  type ConfirmTaskArgs,
  type ConfirmTaskDeps,
  type ConfirmTaskOutcome,
} from './confirm_task.js';
export {
  ReportTaskEvidenceTool,
  type ReportTaskEvidenceArgs,
  type ReportTaskEvidenceDeps,
  type ReportTaskEvidenceOutcome,
} from './report_task_evidence.js';
export {
  SubmitReviewTool,
  type SubmitReviewArgs,
  type SubmitReviewDeps,
  type SubmitReviewOutcome,
} from './submit_review.js';
export {
  TeamTaskListTool,
  TeamTaskGetTool,
  TeamTaskUpdateTool,
  type TeamTaskListArgs,
  type TeamTaskListDeps,
  type TeamTaskListOutcome,
  type TeamTaskGetArgs,
  type TeamTaskGetDeps,
  type TeamTaskGetOutcome,
  type TeamTaskUpdateArgs,
  type TeamTaskUpdateDeps,
  type TeamTaskUpdateOutcome,
  type TeamTaskAction,
} from './team_task.js';
export {
  ReportTeamBriefTool,
  type ReportTeamBriefArgs,
  type ReportTeamBriefDeps,
  type ReportTeamBriefOutcome,
} from './report_team_brief.js';
export {
  VerifyTaskTool,
  type VerifyTaskArgs,
  type VerifyTaskDeps,
  type VerifyTaskOutcome,
} from './verify_task.js';
export {
  RefreshMemberAgentsTool,
  type RefreshMemberAgentsArgs,
  type RefreshMemberAgentsDeps,
  type RefreshMemberAgentsOutcome,
} from './refresh_member_agents.js';
export {
  StartGroupReviewTool,
  type StartGroupReviewArgs,
  type StartGroupReviewDeps,
  type StartGroupReviewOutcome,
} from './start_group_review.js';
export {
  PublishReviewTasksTool,
  type PublishReviewTasksArgs,
  type PublishReviewTasksDeps,
  type PublishReviewTasksOutcome,
  type ReviewTaskDraft,
} from './publish_review_tasks.js';
