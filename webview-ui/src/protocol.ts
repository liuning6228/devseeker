/**
 * Webview 侧消息协议类型
 *
 * 直接从共享真源 src/shared/protocol.ts 引入，避免类型漂移。
 * Vite 通过 resolve 能跨出 webview-ui 根目录读取 ../src/shared。
 */

export { RESTORE_DIFF_TOOLCALL_PREFIX } from '../../src/shared/protocol';

export type {
  TaskEvent,
  SubagentProgressEvent,
  WebviewInboundMessage,
  WebviewOutboundMessage,
  CollabMode,
  CollabConfigSnapshot,
  CollabConfigKey,
  TeamPhasePayload,
  TeamSnapshotPayload,
  TeamMemberPayload,
  OrgPlanMemberPayload,
  OrgPlanPayload,
  TeamFeedbackResultPayload,
  ThreadSummaryPayload,
  ThreadMessagePayload,
  ThreadMessagesPayload,
  ProgressSnapshotPayload,
  CollabInboxPayload,
  WorkEventPayload,
  ProviderStatusPayload,
  HistoryMessage,
  CostSummaryPayload,
  SessionSummary,
  IndexProgressPayload,
  IndexStatusPayload,
  ModeStatusPayload,
  AskQuestionPayload,
  AskQuestionItem,
  AskQuestionOption,
  ApprovalRequestPayload,
  ToolDiffPayload,
  TodoItem,
  TodoListPayload,
  ModelLevelConfigPayload,
  ModelConfigPayload,
  SearchConfigPayload,
  EmbedConfigPayload,
  ApprovalPolicyConfigPayload,
  /** 设置 → 通用 →「能力开关」当前值 */
  GeneralPrefsPayload,
  GeneralPrefKey,
  /** Step 7: @ 上下文选择器搜索结果 */
  ContextSearchItem,
  /** Step 12: Skill 命令信息 */
  SkillInfo,
} from '../../src/shared/protocol';
