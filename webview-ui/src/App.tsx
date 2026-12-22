import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type {
  CostSummaryPayload,
  HistoryMessage,
  ModelConfigPayload,
  ProviderStatusPayload,
  SessionSummary,
  TaskEvent,
  WebviewInboundMessage,
  WebviewOutboundMessage,
  IndexProgressPayload,
  IndexStatusPayload,
  ModeStatusPayload,
  AskQuestionPayload,
  ApprovalRequestPayload,
  ToolDiffPayload,
  TodoListPayload,
  SearchConfigPayload,
  EmbedConfigPayload,
  ApprovalPolicyConfigPayload,
  GeneralPrefsPayload,
  CollabConfigSnapshot,
  CollabConfigKey,
  TeamSnapshotPayload,
  ThreadSummaryPayload,
  ThreadMessagePayload,
  ThreadMessagesPayload,
  ProgressSnapshotPayload,
  CollabInboxPayload,
  WorkEventPayload,
} from './protocol';
import { MessageList } from './components/MessageList';
import { ThreadPane, type ThreadPaneView } from './components/ThreadPane';
import { ThreadBuffers } from './state/thread-buffers';
import type { TimelineItem as OrgTimelineItem } from './components/org/Timeline';
import {
  findSeqGaps,
  mergeBySeq,
  THREAD_MESSAGE_PAGE,
} from '../../src/core/collab/thread-gap';
// v2.4.1 · 反解线程键：判断点开的窗口是不是「主智能体」（它等价于主对话）
import { acceptThreadPayload, isLeaderDmThread } from '../../src/core/collab/thread-route';
import { ProgressPanel } from './components/chat/ProgressPanel.js';
import { MainProcessPane } from './components/chat/MainProcessPane.js';
import { upsertSubagentRun, type SubagentRunState } from './state/subagent-runs.js';
import { Composer } from './components/Composer';
import { StatusBar, ContextBadge } from './components/StatusBar';
import { SessionDrawer } from './components/SessionDrawer';
import { QuestionCard } from './components/QuestionCard';
import { ApprovalCard } from './components/ApprovalCard';
import { PreviewBanner } from './components/PreviewBanner';
import { TaskHeader } from './components/chat/TaskHeader.js';
import { setLocale as setWebviewLocale } from './i18n.js';
import { ChangeSummary, aggregateChangedFiles } from './components/ChangeSummary';
import type { GearMenuAction } from './components/GearMenu';
import { ModelConfigPanel } from './components/ModelConfigPanel';
import { PlanSwitchBanner } from './components/PlanSwitchBanner';
import { reducer, initialState } from './state/reducer';
import { streamController } from './stream/StreamController';
import { useExtensionState, type View } from './context/ExtensionStateContext.js';
import { PlatformProvider } from './context/PlatformContext.js';
// Navbar 已合并到 StatusBar，不再使用
import { WelcomeView } from './components/welcome/WelcomeView.js';
import { OnboardingView } from './components/onboarding/OnboardingView.js';
import { SettingsView } from './components/settings/SettingsView.js';
import { HistoryView } from './components/history/HistoryView.js';
import { McpConfigurationView } from './components/mcp/configuration/McpConfigurationView.js';
// import { WorktreesView } from './components/worktrees/WorktreesView.js';
import { RulesView } from './components/rules/RulesView.js';
import './styles/model-config.css';
import { announceToScreenReader } from './utils/accessibility';
import { postToHost } from './vscode-api';

/**
 * 顶层 App：先向 extension host 询问首启状态（判定源：globalState），
 * 再决定渲染首启向导（OnboardingView）还是主界面（AppWithNav）。
 * 不再使用 localStorage 判定——清缓存/换环境不会重弹向导，与昵称、向导完成标记同源。
 */
export function App(): JSX.Element {
  // 'loading' = 等待 host 首启判定（postMessage 往返，极短）
  const [onboardingState, setOnboardingState] = useState<'loading' | 'show' | 'hide'>('loading');
  const firstRunRequestedRef = useRef(false);

  // 挂载后请求一次首启状态（ref 防 StrictMode 双挂载重发）
  useEffect(() => {
    if (firstRunRequestedRef.current) return;
    firstRunRequestedRef.current = true;
    postToHost({ type: 'get_first_run_status' });
  }, []);

  // 监听 host 的首启状态推送
  useEffect(() => {
    function onMessage(ev: MessageEvent) {
      const msg = ev.data;
      if (msg?.type === 'first_run_status') {
        setOnboardingState(msg.isFirstRun ? 'show' : 'hide');
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const handleOnboardingComplete = (
    apiKey: string,
    model: string,
    provider: string,
    nickname: string,
  ) => {
    // 先写 provider（触发 extension host 自动联动 model + baseUrl）
    postToHost({
      type: 'update_model_config',
      track: 'llm',
      level: 1,
      field: 'provider',
      value: provider,
    });
    // 写 API Key
    if (apiKey.trim()) {
      postToHost({
        type: 'update_model_config',
        track: 'llm',
        level: 1,
        field: 'apiKey',
        value: apiKey,
      });
    }
    // 写 model（provider 切换时 extension host 已自动设为默认值，此处仅在用户选了非默认模型时覆盖）
    if (model) {
      postToHost({
        type: 'update_model_config',
        track: 'llm',
        level: 1,
        field: 'model',
        value: model,
      });
    }
    // 完成首启：昵称 + 完成标记持久化到 extension 侧 globalState（空昵称回退默认名）
    postToHost({ type: 'complete_onboarding', nickname });
    setOnboardingState('hide');
  };

  // 等待 host 判定：渲染空容器（仅为避免闪现错误界面，通常一瞬即逝）
  if (onboardingState === 'loading') {
    return <div className="flex flex-col h-screen" />;
  }

  if (onboardingState === 'show') {
    return (
      <div className="flex flex-col h-screen">
        <OnboardingView onComplete={handleOnboardingComplete} />
      </div>
    );
  }

  return (
    <AppWithNav />
  );
}

function AppWithNav(): JSX.Element {
  const { state, dispatch, navigateTo } = useExtensionState();
  // showNavbar 不再使用（导航已合并到 StatusBar）
  const [localView, setLocalView] = useState<View>('chat');
  const currentView = state.currentView !== 'chat' && state.currentView !== 'welcome' ? state.currentView : localView;
  // SettingsView 需要的 modelConfig（从 extension host 推送获取）
  const [settingsModelConfig, setSettingsModelConfig] = useState<ModelConfigPayload | null>(null);
  // SettingsView 需要的联网搜索配置
  const [settingsSearchConfig, setSettingsSearchConfig] = useState<SearchConfigPayload | null>(null);
  // SettingsView 需要的索引配置
  const [settingsEmbedConfig, setSettingsEmbedConfig] = useState<EmbedConfigPayload | null>(null);
  // SettingsView 需要的审批策略配置
  const [settingsApprovalConfig, setSettingsApprovalConfig] = useState<ApprovalPolicyConfigPayload | null>(null);
  /**
   * 设置 → 通用 →「能力开关」当前值。
   *
   * 只从宿主回推写入（不做乐观 UI）：用户拨动后本地不改，等宿主写盘并回推
   * `general_prefs` 才变——写入失败时开关不会先变再弹回去。
   */
  const [generalPrefs, setGeneralPrefs] = useState<GeneralPrefsPayload | null>(null);
  /** 最大循环轮次（devSeeker.maxTurns），只来自宿主回推 */
  const [maxTurns, setMaxTurns] = useState<number | null>(null);
  /**
   * 设置 → 协作当前值（FR-12）。
   *
   * 同 generalPrefs：只从宿主回推写入，不做乐观 UI。
   */
  const [collabConfig, setCollabConfig] = useState<CollabConfigSnapshot | null>(null);
  // ask_user_question 弹窗状态（提升到 AppWithNav 层级，确保所有视图下都能弹窗）
  const [askQuestion, setAskQuestion] = useState<AskQuestionPayload | null>(null);
  // approval_request 审批弹窗状态（非聊天视图时展示独立覆盖层；支持多个并发）
  const [approvalRequests, setApprovalRequests] = useState<ApprovalRequestPayload[]>([]);

  // 监听 extension host 推送的 model_config + ask_question + approval_request + history
  useEffect(() => {
    function onMessage(ev: MessageEvent) {
      const msg = ev.data;
      if (msg?.type === 'model_config') {
        setSettingsModelConfig(msg.payload as ModelConfigPayload);
      }
      if (msg?.type === 'search_config') {
        setSettingsSearchConfig(msg.payload as SearchConfigPayload);
      }
      if (msg?.type === 'embed_config') {
        setSettingsEmbedConfig(msg.payload as EmbedConfigPayload);
      }
      if (msg?.type === 'approval_policy_config') {
        setSettingsApprovalConfig(msg.payload as ApprovalPolicyConfigPayload);
      }
      if (msg?.type === 'general_prefs') {
        setGeneralPrefs(msg.payload as GeneralPrefsPayload);
      }
      if (msg?.type === 'max_turns') {
        setMaxTurns(typeof msg.maxTurns === 'number' ? msg.maxTurns : null);
      }
      if (msg?.type === 'collab_config') {
        setCollabConfig(msg.payload as CollabConfigSnapshot);
      }
      if (msg?.type === 'ask_question') {
        setAskQuestion(msg.payload as AskQuestionPayload);
      }
      if (msg?.type === 'approval_request') {
        const payload = msg.payload as ApprovalRequestPayload;
        // 按 requestId 幂等 upsert（重放/重复推送不会插入多张卡）
        setApprovalRequests((prev) => [
          ...prev.filter((p) => p.requestId !== payload.requestId),
          payload,
        ]);
      }
      // 会话切换/清空历史时清除残留弹窗状态，避免用户看到已取消的弹窗
      if (msg?.type === 'history') {
        setAskQuestion(null);
        setApprovalRequests([]);
      }
      // Stop / dispose 等场景：panel 侧 cancelAllPending 已释放 Promise，
      // 但 webview 侧的弹窗 UI 需要主动关掉
      if (msg?.type === 'dismiss_pending_dialogs') {
        setAskQuestion(null);
        setApprovalRequests([]);
      }
      // 昵称推送
      if (msg?.type === 'nickname') {
        dispatch({ type: 'SET_NICKNAME', nickname: msg.nickname as string });
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // ask_user_question 提交 / 取消
  const handleAnswerAsk = useCallback(
    (
      requestId: string,
      answers: Array<{ question: string; selected: string[]; other?: string }>,
    ) => {
      postToHost({ type: 'ask_question_response', requestId, answers });
      setAskQuestion(null);
    },
    [],
  );
  const handleCancelAsk = useCallback((requestId: string) => {
    postToHost({ type: 'ask_question_response', requestId, answers: [], cancelled: true });
    setAskQuestion(null);
  }, []);

  // 审批响应（非聊天视图时的独立覆盖层使用）
  const handleApprovalRespond = useCallback(
    (requestId: string, decision: 'allow_once' | 'remember' | 'deny') => {
      postToHost({ type: 'approval_response', requestId, decision });
      setApprovalRequests((prev) => prev.filter((p) => p.requestId !== requestId));
      // 桥接：通知 AppInner 的 reducer 同步清除同一请求（两个视图各自的渲染状态）
      window.dispatchEvent(new CustomEvent('dsv:approval-resolved', { detail: { requestId } }));
    },
    [],
  );

  // 聊天侧（内联/孤儿覆盖层）作答后，同步清除本组件的待审批列表（双份渲染状态的桥接）
  useEffect(() => {
    const onResolved = (ev: Event): void => {
      const requestId = (ev as CustomEvent<{ requestId?: string }>).detail?.requestId;
      if (requestId) setApprovalRequests((prev) => prev.filter((p) => p.requestId !== requestId));
    };
    window.addEventListener('dsv:approval-resolved', onResolved);
    return () => window.removeEventListener('dsv:approval-resolved', onResolved);
  }, []);

  // 进入 settings 视图时主动请求一次当前配置
  useEffect(() => {
    if (currentView === 'settings') {
      postToHost({ type: 'open_model_config' });
      // 同时请求联网搜索配置（复用 open_model_config 触发 pushModelConfig + pushSearchConfig）
    }
  }, [currentView]);

  const handleNavigate = (view: View) => {
    navigateTo(view);
    setLocalView(view);
  };

  // handleTaskSelect 不再使用
  const handleSessionSelect = (sessionId: string) => {
    postToHost({ type: 'load_session', sessionId });
    handleNavigate('chat');
  };

  return (
    <PlatformProvider>
      <div className="flex flex-col h-screen">
        {/* 视图内容 */}
        <div className="flex-1 overflow-hidden">
          {currentView === 'welcome' && (
            <WelcomeView
              onTaskSelect={(prompt) => {
                postToHost({ type: 'send_user_input', text: prompt });
                handleNavigate('chat');
              }}
              onSessionSelect={handleSessionSelect}
              onBackToChat={() => handleNavigate('chat')}
              recentSessions={state.sessionList.map((s) => ({
                id: s.id,
                title: s.title,
                updatedAt: s.updatedAt,
              }))}
              nickname={state.nickname}
            />
          )}
          {/*
           * 聊天视图：**保持挂载**（仅切换可见性）。
           * 条件渲染会在切到 Settings/History 时卸载 AppInner → reducer 状态（消息/卡片/流式会话）全丢；
           * 重挂后 ready 只会收到空 history（panel.tryRestoreLatestSession 仅推空消息 + 会话列表），
           * 导致**整段对话从界面消失**（H12 同族，同一会话内即可触发）。保持挂载可避免状态丢失。
           */}
          <div className="h-full" style={{ display: currentView === 'chat' ? undefined : 'none' }}>
            <AppInner onNavigate={handleNavigate} currentView={currentView} />
          </div>
          {currentView === 'settings' && (
            <SettingsView config={settingsModelConfig} searchConfig={settingsSearchConfig} embedConfig={settingsEmbedConfig} approvalConfig={settingsApprovalConfig} generalPrefs={generalPrefs} collabConfig={collabConfig} onUpdateCollabConfig={(field: CollabConfigKey, value: number | boolean) => postToHost({ type: 'update_collab_config', field, value })} nickname={state.nickname} maxTurns={maxTurns ?? undefined} onBack={() => handleNavigate('chat')} />
          )}
          {currentView === 'history' && (
            <HistoryView
              sessions={state.sessionList.map((s) => ({
                id: s.id,
                title: s.title,
                createdAt: (s as any).createdAt ?? s.updatedAt,
                updatedAt: s.updatedAt,
                messageCount: s.messageCount,
              }))}
              onLoadSession={(id) => {
                postToHost({ type: 'load_session', sessionId: id });
                handleNavigate('chat');
              }}
              onDeleteSession={(id) => postToHost({ type: 'delete_session', sessionId: id })}
              onBack={() => handleNavigate('chat')}
            />
          )}
          {currentView === 'mcp' && (
            <McpConfigurationView onBack={() => handleNavigate('chat')} />
          )}
          {currentView === 'rules' && (
            <RulesView onBack={() => handleNavigate('chat')} />
          )}
        </div>
        {/* 导航按钮已合并到 StatusBar（聊天视图内 StatusBar 含首页/历史按钮） */}
        {/* 不再使用底部 Navbar */}
      </div>
      {/* ask_user_question 弹窗：在 AppWithNav 层级渲染，确保所有视图下都能弹出 */}
      {askQuestion && (
        <QuestionCard
          payload={askQuestion}
          onSubmit={handleAnswerAsk}
          onCancel={handleCancelAsk}
          nickname={state.nickname}
        />
      )}
      {/* approval_request 审批覆盖层：非聊天视图展示全部待审批（聊天视图内联 + 孤儿兜底） */}
      {approvalRequests.length > 0 && currentView !== 'chat' && (
        <div className="ask-modal-overlay">
          {approvalRequests.map((p) => (
            <ApprovalCard key={p.requestId} payload={p} onRespond={handleApprovalRespond} nickname={state.nickname} />
          ))}
        </div>
      )}
    </PlatformProvider>
  );
}

/** 占位视图 */
const NOOP_PLACEHOLDER = null as unknown as React.FC<{onBack?: () => void}>;

function AppInner({ onNavigate, currentView }: { onNavigate: (view: View) => void; currentView: View }): JSX.Element {
  const [state, dispatch] = useReducer(reducer, initialState);
  /** 团队列表（FR-13）：由宿主 teams_snapshot 推送（侧栏组织架构区数据源） */
  const [teams, setTeams] = useState<readonly TeamSnapshotPayload[]>([]);
  /**
   * v2.7.5 · 其它会话里仍在执行的团队（当前会话没有团队时侧栏给「切回」提示）。
   */
  const [otherExecutingTeams, setOtherExecutingTeams] = useState<readonly {
    teamId: string;
    name: string;
    sessionId: string;
    sessionTitle?: string;
  }[]>([]);
  /** 窗口列表（Thread 视图）：由宿主 threads_snapshot 推送 */
  const [threads, setThreads] = useState<readonly ThreadSummaryPayload[]>([]);
  /** 当前打开的窗口与它的消息 */
  const [activeThreadKey, setActiveThreadKey] = useState<string | undefined>(undefined);
  /**
   * v2.2.1 · 线程消息的内存镜像 + 分页/空洞状态（FR-8.2）。
   *
   * 为什么用 ref 而不是 state：空洞补拉需要拿“当前已有哪些 seq”去算，
   * 在 setState 回调里发网络请求会把副作用带进渲染路径。
   */
  /** v2.3.8 · 在主编辑区展示的窗口（undefined = 返回主对话） */
  const [mainThreadKey, setMainThreadKey] = useState<string | undefined>(undefined);
  /** v2.3.9 · 主区域独立消息缓冲（侧栏切窗口不串台） */
  const [mainThreadMessages, setMainThreadMessages] = useState<ThreadMessagePayload[]>([]);
  const mainThreadMessagesRef = useRef<ThreadMessagePayload[]>([]);
  const mainThreadKeyRef = useRef<string | undefined>(undefined);
  /** v2.3.11 · 主区域也要能“加载更早”（此前只有侧栏有） */
  const [mainThreadHasMoreBefore, setMainThreadHasMoreBefore] = useState(false);
  /** v2.3.12 · 主区域显示方式：对话 / 合并（对齐 07-prototype 的 data-view） */
  const [mainThreadView, setMainThreadView] = useState<ThreadPaneView>('chat');

  /**
   * v2.4.0 · 每个窗口一份独立缓冲。迟到回包不再丢弃——它属于哪个 threadKey
   * 就写进哪个缓冲；切回时先渲染缓冲（0 延迟）再刷新。
   */
  const buffersRef = useRef(new ThreadBuffers());

  /**
   * v2.7.4 · 子代理执行过程（按运行实例 agentId 归档，LRU 8 个）。
   *
   * 与 reducer 的 `subagent_event` 卡片刻意分开：卡片随消息流走，详情页需要
   * 独立于消息流存在；这里只存轻量步骤，不参与 LLM 上下文。
   */
  const subagentRunsRef = useRef(new Map<string, SubagentRunState>());
  /** 文本事件 100ms 一次：节流成 250ms 一次重渲染 */
  const subagentRunsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [, bumpSubagentRuns] = useState(0);

  /** 把缓冲内容映射到主区域渲染状态 */
  const paintFromBuffer = (threadKey: string): void => {
    const buf = buffersRef.current.get(threadKey);
    if (!buf) return;
    mainThreadMessagesRef.current = [...buf.messages];
    setMainThreadMessages([...buf.messages]);
    setMainThreadHasMoreBefore(buf.hasMoreBefore);
  };

  /**
   * v2.4.1 · 主智能体的会话就是主对话，不单独开窗口。
   *
   * 为什么必须这样：Leader 只有一条输出流（主对话区），`dm--user--<leaderId>`
   * 只是镜像入口。把它当普通会话打开会替换掉 `MessageList` + `Composer`，
   * 于是协作模式（专家/团队）、模式选择器、草稿全部消失——用户看到的就是
   * “切回主智能体后发送窗口没还原”。
   */
  const leaderIds = useMemo(() => {
    const s = new Set<string>(['leader']);
    for (const t of teams) if (t.leaderId) s.add(t.leaderId);
    return s;
  }, [teams]);

  /**
   * v2.4.2 · 用 ref 读最新值：`openThreadInMain` 会被 `useEffect(..., [])`
   * 首渲染闭包捕获，直接依赖 `leaderIds` 会永远只含 'leader'。
   */
  const leaderIdsRef = useRef(leaderIds);
  leaderIdsRef.current = leaderIds;

  const isLeaderThread = useCallback(
    (threadKey: string): boolean => isLeaderDmThread(threadKey, leaderIdsRef.current),
    [],
  );

  /** v2.3.12 · 在主区域打开某个会话（侧栏行 / 组织架构 / 宿主 open_thread 共用） */
  const openThreadInMain = (threadKey: string, opts: { skipFetch?: boolean } = {}): void => {
    // v2.4.1 · 主智能体 → 回主对话（Composer / 专家模式 / 草稿随之还原）
    if (isLeaderThread(threadKey)) {
      closeMainThread();
      return;
    }
    setMainThreadKey(threadKey);
    mainThreadKeyRef.current = threadKey;
    setMainThreadView('chat');
    setActiveThreadKey(threadKey);
    activeThreadKeyRef.current = threadKey;
    pendingGapRef.current.clear();
    // 打开即已读（FR-8.3.4）
    setUnreadByThread((cur) => ({ ...cur, [threadKey]: 0 }));

    const buf = buffersRef.current.get(threadKey);
    if (buf) {
      // v2.4.0 · 先秒开缓存，再对齐 DB
      buffersRef.current.touch(threadKey);
      paintFromBuffer(threadKey);
    } else {
      setMainThreadMessages([]);
      mainThreadMessagesRef.current = [];
      setMainThreadHasMoreBefore(false);
      // 内存没有 → 先问宿主要落盘缓存（重载后秒开），DB 回包随后校正
      postToHost({ type: 'load_thread_spill', sessionId: sessionIdRef.current, threadKey });
    }

    if (!opts.skipFetch) postToHost({ type: 'get_thread_messages', threadKey });
  };

  const closeMainThread = (): void => {
    setMainThreadKey(undefined);
    mainThreadKeyRef.current = undefined;
    setMainThreadMessages([]);
    mainThreadMessagesRef.current = [];
    setMainThreadHasMoreBefore(false);
    // v2.4.1 · 视图也复位，否则下次打开会沿用上次的「合并」视图
    setMainThreadView('chat');
    setActiveThreadKey(undefined);
    activeThreadKeyRef.current = undefined;
    pendingGapRef.current.clear();
  };
  /** 已请求过但还没回来的空洞，避免重复拉 */
  const pendingGapRef = useRef<Set<string>>(new Set());
  /** 团队进度（FR-7）：只在关键节点推送 */
  const [progress, setProgress] = useState<ProgressSnapshotPayload | null>(null);
  /** 工作事件（时间线「工作」泳道） */
  const [workEvents, setWorkEvents] = useState<readonly WorkEventPayload[]>([]);
  /** 临时提示（宿主推的 hold/clarify 原因） */
  const [collabToast, setCollabToast] = useState<string>('');
  /**
   * 协作配置（AppInner 自持）。
   *
   * 为什么不复用 AppWithNav 的同名 state：Composer 在 AppInner 里，
   * 而 AppWithNav 的状态不会自动流下来。两边各自监听 collab_config 更直白。
   */
  const [collabConfig, setCollabConfig] = useState<CollabConfigSnapshot | null>(null);
  /** 当前协作三模式（默认专家） */
  const [collabMode, setCollabMode] = useState<'qa' | 'expert' | 'team'>('expert');
  /** 当前对话的团队（团队模式下发给谁） */
  const [currentTeamId, setCurrentTeamId] = useState<string | undefined>(undefined);
  /** 未读数（FR-8.3）：前端对比 messageCount 增量维护 */
  const [unreadByThread, setUnreadByThread] = useState<Record<string, number>>({});
  /** v2.1.9 · Leader 待处理消息数（侧栏徽标，FR-8.3「侧栏可见、不弹窗」） */
  const [leaderPending, setLeaderPending] = useState(0);
  /** 上一次的 messageCount 快照（用于算增量） */
  const prevThreadCounts = useRef<Record<string, number>>({});
  /** 当前打开的线程（供消息回调读最新值，避免闭包陈旧） */
  const activeThreadKeyRef = useRef<string | undefined>(undefined);

  /** 切模式：瞬时生效，无确认（FR-1.4） */
  const handleSelectCollabMode = useCallback((m: 'qa' | 'expert' | 'team') => {
    setCollabMode(m);
    // 映射到宿主内部 mode：qa → ask（工具白名单在权限层收窄）；expert/team → agent
    const internal: 'agent' | 'ask' = m === 'qa' ? 'ask' : 'agent';
    postToHost({ type: 'set_mode', mode: internal });
    // v2.1.2 · 把协作模式真正下发给宿主（设计 §8.2）。
    // 之前只发 set_mode，宿主拿不到 CollabMode，`readCollabConfig().mode` 永远停在 qa，
    // 导致 send_message / group_* / create_agent 全部被权限矩阵拦住。
    postToHost({ type: 'collab_mode_switch', mode: m });
  }, []);

  /**
   * v2.1.3 · 挂载即同步一次协作模式。
   *
   * 宿主侧 `runtimeCollabMode` 初始为 null，而配置默认值是 `'qa'`；
   * 不同步的话 UI 显示「专家」而宿主按「只读问答」拦掉所有 Agent 派发。
   */
  useEffect(() => {
    postToHost({ type: 'collab_mode_switch', mode: collabMode });
    // 仅挂载同步一次；后续切换由 handleSelectCollabMode 下发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    function onTeamsMessage(ev: MessageEvent) {
      const msg = ev.data;
      if (msg?.type === 'teams_snapshot') {
        setTeams((msg.teams ?? []) as readonly TeamSnapshotPayload[]);
        setOtherExecutingTeams(
          (msg.otherExecutingTeams ?? []) as readonly {
            teamId: string;
            name: string;
            sessionId: string;
            sessionTitle?: string;
          }[],
        );
      }
      if (msg?.type === 'threads_snapshot') {
        const next = (msg.threads ?? []) as readonly ThreadSummaryPayload[];
        setThreads(next);
        // 未读增量：新消息数 - 上次快照数；当前打开的线程不计未读
        const prev = prevThreadCounts.current;
        const inc: Record<string, number> = {};
        for (const t of next) {
          // 首次见到该线程时 old = 当前值，不产生未读
          const old = prev[t.threadKey] ?? t.messageCount;
          const d = t.messageCount - old;
          if (d > 0 && t.threadKey !== activeThreadKeyRef.current) inc[t.threadKey] = d;
        }
        prevThreadCounts.current = Object.fromEntries(next.map((t) => [t.threadKey, t.messageCount]));
        if (Object.keys(inc).length > 0) {
          setUnreadByThread((cur) => {
            const out = { ...cur };
            for (const [k, v] of Object.entries(inc)) out[k] = (out[k] ?? 0) + v;
            return out;
          });
        }
      }
      if (msg?.type === 'open_thread') {
        // v2.3.12 · 宿主建议打开某个会话（点子智能体「对话」/切团队）→ 直接切到主区域
        // v2.4.1 · 空 key = 主智能体 → 回到主对话
        const key = String(msg.threadKey ?? '');
        if (!key) closeMainThread();
        else openThreadInMain(key, { skipFetch: true });
      }
      if (msg?.type === 'thread_messages') {
        const payload = msg.payload as ThreadMessagesPayload;
        if (!payload) return;
        // v2.4.2 · 切会话后迟到的主数据回包不能写进新会话的缓冲。
        // `'default'`（UI 还没有会话）是通配符，必须放行，否则重载后打开窗口是空白。
        if (!acceptThreadPayload(sessionIdRef.current, payload.sessionId)) return;

        // v2.4.0 · 迟到回包不丢：哪个 threadKey 的就写进哪份缓冲。
        // 是否可见只影响“渲染”，不影响“保存”。
        // v2.4.2 · 传入可见窗口作为保护键：后台线程的迟到回包不能把用户正在看的窗口挤掉
        const { buffer, evicted, evictedThreads } = buffersRef.current.apply(payload.threadKey, payload, {
          protectKey: mainThreadKeyRef.current,
        });
        if (evicted.length > 0) {
          // 超容量淘汰的部分落盘（重启后秒开用；SQLite 仍是权威副本）
          postToHost({
            type: 'save_thread_spill',
            sessionId: sessionIdRef.current,
            threadKey: payload.threadKey,
            messages: evicted,
          });
        }
        // v2.4.1 · LRU 淘汰的其它窗口必须按它们自己的 threadKey 落盘，否则串台
        for (const gone of evictedThreads) {
          postToHost({
            type: 'save_thread_spill',
            sessionId: sessionIdRef.current,
            threadKey: gone.threadKey,
            messages: [...gone.messages],
          });
        }
        if (payload.threadKey === mainThreadKeyRef.current) {
          mainThreadMessagesRef.current = [...buffer.messages];
          setMainThreadMessages([...buffer.messages]);
          setMainThreadHasMoreBefore(buffer.hasMoreBefore);
        }

        // FR-8.2 R3 · 空洞自动补拉：只补「中间/尾部」缺口；
        // 前导缺口属“更早的历史”，交给用户点「加载更早」，不自动拉。
        if (buffer.messages.length > 0) {
          const gaps = findSeqGaps(buffer.messages.map((m) => m.seq), {
            expectedStart: buffer.messages[0]!.seq,
            expectedEnd: buffer.totalCount,
          });
          const gap = gaps[0];
          if (gap) {
            const key = `${payload.threadKey}:${gap.from}-${gap.to}`;
            if (!pendingGapRef.current.has(key)) {
              pendingGapRef.current.add(key);
              postToHost({
                type: 'get_thread_messages',
                threadKey: payload.threadKey,
                afterSeq: gap.from - 1,
                limit: Math.min(THREAD_MESSAGE_PAGE, gap.to - gap.from + 1),
              });
            }
          }
        }
      }
      if (msg?.type === 'thread_spill') {
        // v2.4.0 · 落盘缓存回包：内存没有该窗口时灌入并秒开
        const key = String(msg.threadKey ?? '');
        const msgs = (msg.messages ?? []) as ThreadMessagePayload[];
        // v2.4.2 · 切会话后迟到的回包不能灌进新会话的缓冲；`'default'` 同上作为通配
        if (!acceptThreadPayload(sessionIdRef.current, msg.sessionId)) return;
        if (key) {
          // v2.4.2 · hydrate 也会触发全局字节预算的 LRU 淘汰，同样要按 key 落盘
          const res = buffersRef.current.hydrate(key, msgs, false, {
            protectKey: mainThreadKeyRef.current,
          });
          for (const gone of res.evictedThreads) {
            postToHost({
              type: 'save_thread_spill',
              sessionId: sessionIdRef.current,
              threadKey: gone.threadKey,
              messages: [...gone.messages],
            });
          }
          if (res.adopted && key === mainThreadKeyRef.current) paintFromBuffer(key);
        }
      }
      if (msg?.type === 'progress_snapshot') {
        setProgress(msg.payload as ProgressSnapshotPayload);
      }
      // v2.1.9 · 协作收件箱：Leader 待处理数（计数由宿主算好，前端只展示）
      if (msg?.type === 'collab_inbox') {
        const payload = msg.payload as CollabInboxPayload;
        setLeaderPending(payload.leaderPending ?? 0);
      }
      if (msg?.type === 'collab_config') {
        setCollabConfig(msg.payload as CollabConfigSnapshot);
      }
      if (msg?.type === 'work_events_snapshot') {
        setWorkEvents((msg.events ?? []) as readonly WorkEventPayload[]);
      }
      if (msg?.type === 'export_collab_result') {
        setCollabToast(msg.message as string);
        setTimeout(() => setCollabToast(''), msg.ok ? 9000 : 6000);
      }
      if (msg?.type === 'team_feedback_result') {
        const p = msg.payload as { action?: string; reason?: string; candidates?: string[] };
        if (p.action === 'hold' && p.reason) {
          setCollabToast(p.reason);
          setTimeout(() => setCollabToast(''), 5000);
        }
        if (p.action === 'clarify' && p.candidates && p.candidates.length > 0) {
          setCollabToast(`主智能体在确认：${p.candidates.join('  ')}`);
          setTimeout(() => setCollabToast(''), 8000);
        }
      }
      if (msg?.type === 'team_plan_ready') {
        // 必须由 AppInner 自己的 reducer 处理：卡片渲染读的正是 AppState.messages。
        // （AppWithNav 的 dispatch 属于 ExtensionStateContext，写进去不会出现在消息流里）
        // v2.3.5 · state 透传：approved = 把已有卡改为“已批准”，不新增第二张
        dispatch({
          type: 'ORG_PLAN',
          teamId: msg.teamId,
          plan: msg.plan,
          ...(msg.state ? { state: msg.state } : {}),
        });
      }
    }
    window.addEventListener('message', onTeamsMessage);
    return () => window.removeEventListener('message', onTeamsMessage);
  }, []);

  // 会话就绪/切换时主动拉一次侧栏数据（team / thread / work_event）。
  // 不拉的话侧栏只会显示「还没有团队」—— 因为宿主只在事件发生时推送。
  // 注意：panel.ts 明确「不再自动设置 currentSession = latest」，
  // 所以新开面板时 currentSessionId 为 undefined，必须用 'default' 兑底，
  // 否则「新建团队」会静默失败。
  const sidebarSessionId = state.currentSessionId ?? 'default';
  /**
   * v2.4.2 · 监听器（deps=[]）与 openThreadInMain 不能用渲染闭包捕获的
   * sidebarSessionId：那会永远是首渲染的 'default'，缓存落盘/读取会被算到
   * 错误的会话（切会话时既污染新目录，也读不到旧缓存）。
   */
  const sessionIdRef = useRef<string>(sidebarSessionId);
  sessionIdRef.current = sidebarSessionId;
  useEffect(() => {
    postToHost({ type: 'get_teams', sessionId: sidebarSessionId });
  }, [sidebarSessionId]);
  // 昵称来自 ExtensionState 上下文（由 AppWithNav 的 nickname 消息分发维护）；
  // 聊天 reducer（AppState）不含昵称，两者职责分离
  const { state: extState } = useExtensionState();
  const readyPostedRef = useRef(false);
  // W-UI4 · 会话历史抽屉可见性
  const [drawerVisible, setDrawerVisible] = useState(true);
  // W-UI6 · 索引大条
  const [indexBarExpanded, setIndexBarExpanded] = useState(false);
  const [showModelConfig, setShowModelConfig] = useState(false);
  const [modelConfig, setModelConfig] = useState<ModelConfigPayload | null>(null);
  // Step 6: 模式切换通知 banner
  const [modeSwitchBanner, setModeSwitchBanner] = useState<{ from: string; to: string; reason: string; suggestion?: string } | null>(null);
  /**
   * v2.6 · 任务暂停横幅（FR-10.1 AC-10.1.3）。
   *
   * 暂停是宿主的任务级状态：`queued` 是暂停期间积压的用户消息数（FR-10.2 R3）。
   * 横幅上的「继续 / 终止」分别走 `resume_task` / `terminate_task`。
   */
  const [taskPaused, setTaskPaused] = useState<{ queued: number } | null>(null);
  // 会话库不可用 → 成本不落盘。扩展端在 storageDegraded 时随每次 cost_summary 下发，
  // 这里只认第一次（用 ref 锁住），关闭后不再出现。
  const [costPersistWarning, setCostPersistWarning] = useState<string | null>(null);
  const costPersistWarnedRef = useRef(false);
  // M7-7 · locale 变更后 bump，触发依赖 t() 的组件重渲染
  const [, bumpLocale] = useState(0);
  const modeSwitchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 组件卸载时清除 banner 定时器
  useEffect(() => {
    return () => {
      if (modeSwitchTimerRef.current) clearTimeout(modeSwitchTimerRef.current);
      if (subagentRunsTimerRef.current) clearTimeout(subagentRunsTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (readyPostedRef.current) return;
    readyPostedRef.current = true;
    postToHost({ type: 'ready' });
  }, []);

  // 当前流式消息 ID
  const streamMsgIdRef = useRef<string | null>(null);

  useEffect(() => {
    function onMessage(ev: MessageEvent<WebviewOutboundMessage>): void {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'task_event': {
          const event = msg.event as TaskEvent;

          // v2.7.4 · 成员详情页：把 subagent_event 归档成「执行过程」
          if (event.type === 'subagent_event') {
            upsertSubagentRun(subagentRunsRef.current, {
              agentId: event.agentId,
              agentType: event.agentType,
              event: event.progress,
            });
            if (event.progress.type === 'subagent_text') {
              if (!subagentRunsTimerRef.current) {
                subagentRunsTimerRef.current = setTimeout(() => {
                  subagentRunsTimerRef.current = null;
                  bumpSubagentRuns((v) => v + 1);
                }, 250);
              }
            } else {
              bumpSubagentRuns((v) => v + 1);
            }
          }

          // M6-4 · D-21：新任务开始时若仍有未闭合会话（上个任务的 task_end 丢失/宿主异常），
          // 先统一收敛写回，避免会话与 buffer 在 StreamController 中常驻
          if (event.type === 'task_start' && streamController.activeCount > 0) {
            for (const [sid, text] of streamController.finishAll()) {
              dispatch({ type: 'TURN_FINALIZE', streamId: sid, text });
            }
            streamMsgIdRef.current = null;
          }

          // turn_start：先把上一轮的流式文本写回其消息（否则中间轮文本在 task_end 后丢失），
          // 再注册本轮会话；MessageItem 用 message.streamId 绑定锚点（不再共用"当前轮" sid）
          if (event.type === 'turn_start') {
            const prevSid = streamMsgIdRef.current;
            if (prevSid) {
              const prevText = streamController.finish(prevSid);
              if (prevText !== undefined) {
                dispatch({ type: 'TURN_FINALIZE', streamId: prevSid, text: prevText });
              }
            }
            const sid = `stream-${event.taskId}-t${event.turn}`;
            streamMsgIdRef.current = sid;
            streamController.register(sid);
          }

          // text_delta — DOM 直写，跳过 React
          if (event.type === 'text_delta' && streamMsgIdRef.current) {
            streamController.append(streamMsgIdRef.current, event.text);
            break;
          }

          // M6-6 · N-01：Provider 同轮重试 → 本轮已渲染的正文作废，清空 DOM 与 buffer，
          // 后面的正文重新从零累积（reducer 侧同步清空 fallback 文本/推理/工具卡）
          if (event.type === 'stream_restart') {
            if (streamMsgIdRef.current) streamController.reset(streamMsgIdRef.current);
            dispatch({ type: 'TASK_EVENT', event });
            break;
          }

          // task_end：批量收敛所有未闭合轮次（必须在 reducer 的 finalizeStreaming 之前写回）
          if (event.type === 'task_end') {
            const all = streamController.finishAll();
            for (const [sid, text] of all) {
              dispatch({ type: 'TURN_FINALIZE', streamId: sid, text });
            }
            streamMsgIdRef.current = null;
          }

          dispatch({ type: 'TASK_EVENT', event });
          break;
        }
        case 'provider_status':
          dispatch({
            type: 'PROVIDER_STATUS',
            payload: msg.payload as ProviderStatusPayload,
          });
          break;
        case 'history':
          // 方案 B：会话切换/清空历史 → 清理 StreamController 残留会话
          streamController.resetAll();
          streamMsgIdRef.current = null;
          // v2.3.9 · 换会话时关闭主区域窗口，避免拿旧会话的线程继续发言
          setMainThreadKey(undefined);
          mainThreadKeyRef.current = undefined;
          setMainThreadMessages([]);
          mainThreadMessagesRef.current = [];
          setMainThreadHasMoreBefore(false);
          setActiveThreadKey(undefined);
          activeThreadKeyRef.current = undefined;
          // v2.4.0 · 换会话必须清空所有窗口缓冲（threadKey 不含 session，会串会话）
          buffersRef.current.clear();
          pendingGapRef.current.clear();
          dispatch({
            type: 'HISTORY_RESET',
            messages: msg.messages as HistoryMessage[],
            sessionId: msg.sessionId,
          });
          break;
        case 'cost_summary':
          dispatch({
            type: 'COST_SUMMARY',
            payload: msg.payload as CostSummaryPayload,
          });
          break;
        case 'collab_mode_changed':
          // v2.7.5 · 宿主恢复了「有执行中团队」的会话 → 同步模式选择器
          setCollabMode(msg.mode);
          break;
        case 'task_paused':
          // FR-10.1 AC-10.1.3 · 暂停横幅：暂停期间新消息不会发车，只累加积压数
          setTaskPaused(msg.paused ? { queued: msg.queued } : null);
          break;
        case 'cost_persist_warning':
          // 扩展端每次推送成本摘要都会重发这条；只展示一次，避免变成常驻噪音
          if (!costPersistWarnedRef.current) {
            costPersistWarnedRef.current = true;
            setCostPersistWarning(msg.message);
          }
          break;
        case 'session_list':
          dispatch({
            type: 'SESSION_LIST',
            sessions: msg.sessions as SessionSummary[],
            currentSessionId: msg.currentSessionId,
          });
          break;
        case 'reindex_progress':
          dispatch({
            type: 'REINDEX_PROGRESS',
            payload: msg.payload as IndexProgressPayload,
          });
          break;
        case 'index_status':
          dispatch({
            type: 'INDEX_STATUS',
            payload: msg.payload as IndexStatusPayload,
          });
          break;
        case 'mode_status':
          dispatch({
            type: 'MODE_STATUS',
            payload: msg.payload as ModeStatusPayload,
          });
          // Step 6: 自动切换时显示 banner 通知
          const sd = (msg.payload as ModeStatusPayload).switchDetail;
          if (sd) {
            setModeSwitchBanner({ from: sd.from, to: sd.to, reason: sd.reason, suggestion: sd.suggestion });
            // 清除上一次的定时器，避免组件卸载后仍触发 setState
            if (modeSwitchTimerRef.current) clearTimeout(modeSwitchTimerRef.current);
            modeSwitchTimerRef.current = setTimeout(() => setModeSwitchBanner(null), 8000);
          }
          break;
        case 'locale':
          // M7-7 · 扩展端透传语言标签：注入 webview i18n 引擎并触发重渲染
          setWebviewLocale(msg.locale as string);
          bumpLocale((n) => n + 1);
          break;
        case 'ask_question':
          // 故意不在此处理：ask_user_question 弹窗由 AppWithNav 持有（useState + QuestionCard），
          // 确保切到非聊天视图时仍能弹出。若在这里再 dispatch 一份，同一条消息会
          // 被两处消费，reducer 里会留下一份无人渲染且无人清理的死状态。
          break;
        case 'dismiss_pending_dialogs':
          // approval 的双重状态：AppWithNav 的 useState 已在 onMessage 里清除，
          // 这里清 reducer 里的全部待审批
          dispatch({ type: 'APPROVAL_CLEAR_ALL' });
          break;
        case 'approval_request':
          dispatch({
            type: 'APPROVAL_REQUEST',
            payload: msg.payload as ApprovalRequestPayload,
          });
          break;
        case 'tool_diff':
          dispatch({
            type: 'TOOL_DIFF',
            payload: msg.payload as ToolDiffPayload,
          });
          break;
        case 'revert_step_result':
          dispatch({
            type: 'REVERT_RESULT',
            checkpointId: msg.checkpointId,
            ok: msg.ok,
            ...(msg.message !== undefined ? { message: msg.message } : {}),
          });
          break;
        case 'reject_result':
          // K5：拒绝回执——失败/无 checkpoint 时撤销“已拒绝”声明并展示原因
          dispatch({
            type: 'REJECT_RESULT',
            relPath: msg.relPath as string,
            ok: msg.ok as boolean,
            ...(typeof msg.message === 'string' ? { message: msg.message } : {}),
          });
          break;
        case 'revert_hunk_result':
          dispatch({
            type: 'REVERT_HUNK_RESULT',
            nonce: msg.nonce,
            ok: msg.ok,
            ...(msg.message !== undefined ? { message: msg.message } : {}),
          });
          break;
        case 'todo_list':
          dispatch({
            type: 'TODO_LIST',
            todos: (msg.payload as TodoListPayload).todos,
          });
          break;
        case 'model_config':
          setModelConfig(msg.payload as ModelConfigPayload);
          break;
        case 'preview_request':
          dispatch({
            type: 'PREVIEW_REQUEST',
            payload: {
              url: msg.url,
              name: msg.name,
              taskId: msg.taskId,
              toolCallId: msg.toolCallId,
            },
          });
          break;
        case 'prefill_input':
          dispatch({
            type: 'PREFILL_INPUT',
            text: msg.text,
            nonce: msg.nonce,
            isInlineEdit: msg.isInlineEdit,
          });
          break;
      }
    }
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      // M6-4 · D-21：卸载时释放全部流式会话引用
      streamController.resetAll();
    };
  }, []);

  const handleSend = useCallback((text: string, images?: string[]) => {
    const trimmed = text.trim();
    if (!trimmed && (!images || images.length === 0)) return;
    dispatch({ type: 'USER_SEND', text: trimmed });
    // W7c · 有图则带上 images（DataURL 数组）透传给扩展端
    postToHost(
      images && images.length > 0
        ? { type: 'send_user_input', text: trimmed, images }
        : { type: 'send_user_input', text: trimmed },
    );
  }, []);

  const handleAbort = useCallback(() => {
    postToHost({ type: 'abort' });
  }, []);

  /** FR-10.1 R1 · 打断：本轮结束后暂停（宿主在轮边界生效） */
  const handlePauseTask = useCallback(() => {
    postToHost({ type: 'pause_task' });
  }, []);

  /** FR-10.2 R1 · 暂停横幅「继续」：恢复工作并消费积压消息 */
  const handleResumeTask = useCallback(() => {
    postToHost({ type: 'resume_task' });
  }, []);

  /** FR-10.2 R2 · 暂停横幅「终止」：未消费消息标记为已降级 */
  const handleTerminateTask = useCallback(() => {
    postToHost({ type: 'terminate_task' });
  }, []);

  const handleOpenSettings = useCallback(() => {
    onNavigate('settings');
  }, [onNavigate]);

  const handleOpenModelConfig = useCallback(() => {
    setShowModelConfig(true);
    postToHost({ type: 'open_model_config' });
  }, []);

  const handleCloseModelConfig = useCallback(() => {
    setShowModelConfig(false);
  }, []);

  const handleNewSession = useCallback(() => {
    postToHost({ type: 'new_session' });
  }, []);

  const handleLoadSession = useCallback((sessionId: string) => {
    postToHost({ type: 'load_session', sessionId });
  }, []);

  const handleDeleteSession = useCallback((sessionId: string) => {
    postToHost({ type: 'delete_session', sessionId });
  }, []);

  const handleSelectProvider = useCallback((providerId: string | null) => {
    postToHost({ type: 'set_preferred_provider', providerId });
  }, []);

  const handleSelectMode = useCallback(
    (mode: 'agent' | 'plan' | 'debug' | 'ask') => {
      postToHost({ type: 'set_mode', mode });
    },
    [],
  );

  /** Plan 模式下用户点击"切换到 Agent 执行"按钮 */
  const handleSwitchToAgent = useCallback(() => {
    postToHost({ type: 'switch_to_agent_after_plan' });
  }, []);

  // QuestionCard 已提升到 AppWithNav 层级，AppInner 不再处理 ask_question 弹窗

  /** 审批响应：投递给宿主 + 精确清除本地对应项（多审批并发不误删） */
  const handleApprovalResponse = useCallback(
    (requestId: string, toolCallId: string, decision: 'allow_once' | 'remember' | 'deny' | 'redirect_terminal') => {
      postToHost({ type: 'approval_response', requestId, decision });
      dispatch({ type: 'APPROVAL_CLEAR', toolCallId });
      // 桥接：通知 AppWithNav 的非聊天覆盖层同步移除同一请求
      window.dispatchEvent(new CustomEvent('dsv:approval-resolved', { detail: { requestId } }));
    },
    [],
  );

  /** 内联审批：从 ToolCard 点击同意/拒绝，按 toolCallId 路由到对应 requestId */
  const handleApprovalResponseWithToolCallId = useCallback(
    (toolCallId: string, decision: 'allow_once' | 'remember' | 'deny' | 'redirect_terminal') => {
      const payload = state.pendingApprovals[toolCallId];
      if (!payload) return;
      handleApprovalResponse(payload.requestId, toolCallId, decision);
    },
    [state.pendingApprovals, handleApprovalResponse],
  );

  const handleRevertStep = useCallback((checkpointId: string) => {
    postToHost({ type: 'revert_step', checkpointId });
  }, []);

  /** W9.14 · Markdown file:/// 链接点击 → 发给 host 打开文件 */
  const handleOpenFile = useCallback(
    (req: { path: string; lineStart?: number; lineEnd?: number }) => {
      postToHost({
        type: 'open_file',
        path: req.path,
        ...(req.lineStart !== undefined ? { lineStart: req.lineStart } : {}),
        ...(req.lineEnd !== undefined ? { lineEnd: req.lineEnd } : {}),
      });
    },
    [],
  );

  /** W-UI5 · bash 工具卡「在终端打开」：把命令预填到 VS Code 原生终端（不自动回车） */
  const handleOpenTerminal = useCallback((command: string) => {
    if (!command) return;
    postToHost({ type: 'open_terminal', command });
  }, []);

  /** W15.6 · hunk 级 Revert（发送给 extension 执行精确回滚） */
  const handleRevertHunk = useCallback((relPath: string, hunkUnified: string, nonce: string) => {
    postToHost({ type: 'revert_hunk', relPath, hunkUnified, nonce });
  }, []);

  /** W11.4 · 打开预览 URL（交给 host 用 vscode.env.openExternal） */
  const handleOpenPreview = useCallback((url: string, toolCallId: string) => {
    postToHost({ type: 'open_preview', url });
    dispatch({ type: 'PREVIEW_DISMISS', toolCallId });
  }, []);

  const handleDismissPreview = useCallback((toolCallId: string) => {
    dispatch({ type: 'PREVIEW_DISMISS', toolCallId });
  }, []);

  /** 关闭错误横幅 */
  const handleDismissError = useCallback(() => {
    dispatch({ type: 'CLEAR_ERROR' });
  }, []);

  /** 错误横幅 → 跳转到设置页修复 */
  const handleGoToSettingsFromError = useCallback(() => {
    dispatch({ type: 'CLEAR_ERROR' });
    onNavigate('settings');
  }, [onNavigate]);

  const isRunning = state.taskStatus === 'running';

  /**
   * v2.9.2 · 团队级忙碌状态：主 loop 结束不代表团队任务完成。
   * 成员仍有 queued/running 任务时，主窗口显示「团队成员执行中」，
   * 直到全部汇报被 Leader 消费后才算收口。
   */
  const teamPendingTasks = useMemo(
    () =>
      teams.reduce(
        (n, t) => n + (t.phase === 'executing' ? (t.pendingTaskCount ?? 0) : 0),
        0,
      ),
    [teams],
  );

  const usageLine = useMemo(() => {
    const u = state.lastUsage;
    if (!u) return '';
    const parts = [`in ${u.promptTokens}`, `out ${u.completionTokens}`];
    if (u.cachedTokens && u.cachedTokens > 0) parts.push(`cached ${u.cachedTokens}`);
    return parts.join(' · ');
  }, [state.lastUsage]);

  const costLine = useMemo(() => {
    const c = state.costSummary;
    if (!c) return '';
    const parts: string[] = [];
    if (c.session.CNY > 0) parts.push(`¥${formatNumber(c.session.CNY)}`);
    if (c.session.USD > 0) parts.push(`$${formatNumber(c.session.USD)}`);
    // W12.3 · Prompt Cache 命中率（当前会话→跨 provider 汇总）
    let cachedSum = 0;
    let promptSum = 0;
    for (const p of c.byProvider) {
      cachedSum += p.cachedTokens;
      promptSum += p.promptTokens;
    }
    const hitPart =
      promptSum > 0 && cachedSum > 0
        ? `cache ${Math.round((cachedSum / promptSum) * 100)}%`
        : '';
    if (parts.length === 0 && !hitPart) return '';
    const left = parts.length ? `本次 ${parts.join(' + ')}` : '';
    return [left, hitPart].filter(Boolean).join(' · ');
  }, [state.costSummary]);

  // W-UI2 · 消息流 tool 卡中提取的变更文件聚合（路径去重 + 行差累加）
  // Phase 3 · 并入 restoredDiffs（webview 重载/切会话后宿主重推、无工具卡承载的快照）
  const changedFiles = useMemo(
    () => aggregateChangedFiles(state.messages, state.restoredDiffs),
    [state.messages, state.restoredDiffs],
  );

  /**
   * 孤儿审批：待审批请求中**没有内联宿主卡片**的（如 webview 重载/会话恢复后
   * 历史只剩纯文本）→ 聊天视图也必须能作答，否则违反卡片契约 K4。
   */
  /**
   * v2.3.14 · 会话面板打开时 `MessageList`（内联审批卡的宿主）被整体替换，
   * 此时所有待审批都必须走浮层，否则运行中的任务会在用户无感知的情况下卡住。
   */
  const inlineApprovalHostMounted = !(mainThreadKey && threads.some((t) => t.threadKey === mainThreadKey));
  const orphanApprovals = useMemo(
    () =>
      Object.values(state.pendingApprovals).filter(
        (p) => !inlineApprovalHostMounted || !state.messages.some((m) =>
          m.parts.some((x) => x.kind === 'tool' && x.toolCallId === p.toolCallId),
        ),
      ),
    [state.pendingApprovals, state.messages, inlineApprovalHostMounted],
  );

  // 非聊天视图的覆盖层作答后，同步清除本组件的待审批（双份渲染状态的桥接）
  useEffect(() => {
    const onResolved = (ev: Event): void => {
      const requestId = (ev as CustomEvent<{ requestId?: string }>).detail?.requestId;
      if (requestId) dispatch({ type: 'APPROVAL_CLEAR', requestId });
    };
    window.addEventListener('dsv:approval-resolved', onResolved);
    return () => window.removeEventListener('dsv:approval-resolved', onResolved);
  }, []);

  // W-UI2 · 单文件 Accept：通知 extension 清除 inline diff 装饰
  const handleAcceptFile = useCallback((relPath: string) => {
    dispatch({ type: 'ACCEPT_FILE', relPath });
    postToHost({ type: 'accept_diff', relPath });
  }, []);

  // W-UI2 · Accept all：通知 extension 清除所有 inline diff 装饰
  const handleAcceptAll = useCallback((relPaths: string[]) => {
    dispatch({ type: 'ACCEPT_ALL', relPaths });
    postToHost({ type: 'accept_all_diffs' });
  }, []);

  // W-UI2 · 单文件 Reject：通知 extension 回滚该文件
  const handleRejectFile = useCallback((relPath: string) => {
    dispatch({ type: 'REJECT_FILE', relPath });
    // 查找该文件的 checkpointId（含恢复快照：重载/切会话后同样可回滚）
    const file = aggregateChangedFiles(state.messages, state.restoredDiffs).find((f) => f.relPath === relPath);
    postToHost({ type: 'reject_diff', relPath, checkpointId: file?.latestCheckpointId });
  }, [state.messages, state.restoredDiffs]);

  // W-UI2 · Reject all：通知 extension 回滚所有文件
  const handleRejectAll = useCallback((relPaths: string[]) => {
    dispatch({ type: 'REJECT_ALL', relPaths });
    const files = aggregateChangedFiles(state.messages, state.restoredDiffs)
      .filter((f) => relPaths.includes(f.relPath))
      .map((f) => ({ relPath: f.relPath, checkpointId: f.latestCheckpointId }));
    postToHost({ type: 'reject_all_diffs', files });
  }, [state.messages, state.restoredDiffs]);

  // ---------- W-UI4 · 齿轮菜单装配 ----------
  const cycleProvider = useCallback(() => {
    const list = state.providerStatus?.availableProviders ?? [];
    if (list.length <= 1) return;
    const cur = state.providerStatus?.preferredProvider ?? '';
    // 循环顺序：'' (auto) → p0 → p1 → ... → ''
    const cycle: Array<string | null> = ['', ...list.map((p) => p.id)];
    const idx = cycle.findIndex((v) => v === cur);
    const nextRaw = cycle[(idx < 0 ? 0 : idx + 1) % cycle.length];
    const next = nextRaw === '' ? null : nextRaw;
    postToHost({ type: 'set_preferred_provider', providerId: next });
  }, [state.providerStatus]);

  const copyToClipboard = useCallback(async (text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // webview 环境下 navigator.clipboard 可能被禁，静默剔除（meta 里的文案仍可读取）
    }
  }, []);

  /** 模式 id → 用户可见标签（banner 用；缺失时回落 id 本身） */
  const modeLabelOf = useCallback(
    (id: string) => state.modeStatus?.available?.find((m) => m.id === id)?.label ?? id,
    [state.modeStatus],
  );
  /** Plan 模式下 plan 已就绪、展示"切换到 Agent"按钮 */
  const planReadyVisible = state.modeStatus?.current === 'plan' && state.modeStatus?.planReady === true;
  const currentProviderLabel =
    state.providerStatus?.preferredProvider
      ? state.providerStatus.preferredProvider
      : `auto(${state.providerStatus?.providerId ?? '-'})`;

  // W-UI4 · 齿轮菜单 8 项：Settings / Memory / Rules / Reindex / Export Session / Clear History / Check Updates / About
  const gearActions = useMemo<GearMenuAction[]>(
    () => [
      {
        id: 'settings',
        icon: '⚙️',
        label: '设置',
        onClick: handleOpenSettings,
      },
      // MCP 配置按钮已隐藏（MCP 协议打通不提升核心性能，暂不展示）
      // {
      //   id: 'mcp',
      //   icon: '🧩',
      //   label: 'MCP 配置',
      //   onClick: () => {
      //     onNavigate('mcp');
      //   },
      // },
      {
        id: 'rules',
        icon: '📜',
        label: '规则',
        onClick: () => {
          onNavigate('rules');
        },
        divider: true,
      },
      {
        id: 'memory',
        icon: '🧠',
        label: '记忆',
        onClick: () => postToHost({ type: 'open_memory' }),
      },
      {
        id: 'reindex',
        icon: '🔄',
        label: '重建索引',
        onClick: () => postToHost({ type: 'reindex' }),
        divider: true,
      },
      {
        id: 'export-session',
        icon: '📤',
        label: '导出会话',
        onClick: () => postToHost({ type: 'export_session' }),
      },
      {
        id: 'clear-history',
        icon: '🗑️',
        label: '清空历史',
        onClick: () => postToHost({ type: 'clear_history' }),
        divider: true,
      },
      {
        id: 'check-updates',
        icon: '📦',
        label: '检查更新',
        onClick: () => postToHost({ type: 'check_updates' }),
      },
      {
        id: 'about',
        icon: 'ℹ️',
        label: '关于',
        onClick: () => postToHost({ type: 'about' }),
      },
    ],
    [handleOpenSettings, onNavigate],
  );

  /**
   * W-UI6 · indexBar 默认收纳为 StatusBar 徽章；
   * 用户点击徽章 setIndexBarExpanded(true) 后展开大条（当前函数）。
   * 大条仍然只在「进行中」或「未建」时有内容，否则返回 null。
   */
  const indexBarContent = useMemo(() => {
    const prog = state.indexProgress;
    const status = state.indexStatus;
    if (prog && prog.phase !== 'idle' && prog.phase !== 'done') {
      const pct =
        prog.chunksTotal > 0
          ? Math.round((prog.chunksDone / prog.chunksTotal) * 100)
          : prog.filesTotal > 0
            ? Math.round((prog.filesDone / prog.filesTotal) * 100)
            : 0;
      return (
        <div className="index-bar">
          <div className="index-bar__track">
            <div className="index-bar__fill" style={{ width: `${pct}%` }} />
          </div>
          <span className="index-bar__text">
            {prog.message ?? `${prog.phase}… ${pct}%`}
          </span>
          <button
            type="button"
            className="index-bar__action index-bar__action--ghost"
            onClick={() => setIndexBarExpanded(false)}
            title="收起大条、只看徽章"
          >
            收起
          </button>
        </div>
      );
    }
    if (status && !status.ready) {
      // W7d3 · 三种无索引状态：已扫过=0(空工作区) / 未扫过(首次)
      const root = status.workspaceRoot;
      const emptyWorkspace = status.scannedButEmpty === true;
      if (emptyWorkspace) {
        return (
          <div className="index-bar index-bar--info">
            <span className="index-bar__text">
              当前工作区无源码文件，无需建索引。语义搜索（search_codebase）在本工作区不可用，其他功能正常。
              {root && (
                <>
                  {' '}路径：<code className="index-bar__path">{root}</code>
                </>
              )}
            </span>
            <button
              type="button"
              className="index-bar__action index-bar__action--ghost"
              onClick={() => postToHost({ type: 'reindex' })}
              title="重新扫描（若你刚切换工作区或添加了源码文件）"
            >
              重新扫描
            </button>
          </div>
        );
      }
      // W7d2 · 有 workspaceRoot 就展示路径，帮用户自己判断"为啥扫不到文件"
      return (
        <div className="index-bar index-bar--hint">
          <span className="index-bar__text">
            {status.lastError ? (
              <>代码库索引重建失败：{status.lastError}。修正后可点「立即建索引」重试。</>
            ) : (
              <>
                代码库未索引。语义搜索（search_codebase）暂不可用。
                {root && (
                  <>
                    {' '}工作区：<code className="index-bar__path">{root}</code>
                    。若跑完仍 0 files，请确认该路径是代码项目根（不是顶层聚合目录 / 压缩包目录）。
                  </>
                )}
              </>
            )}
          </span>
          <button
            type="button"
            className="index-bar__action"
            onClick={() => postToHost({ type: 'reindex' })}
            title="等价于命令面板 DevSeeker: Reindex Codebase"
          >
            立即建索引
          </button>
        </div>
      );
    }
    return null;
  }, [state.indexProgress, state.indexStatus]);

  /** W-UI6 · StatusBar 小徽章：索引徽章（进行中/未建才显示）+ 子代理徽章（有活跃 Agent 工具时显示） */
  const statusBarBadges = useMemo(() => {
    const prog = state.indexProgress;
    const status = state.indexStatus;
    const items: JSX.Element[] = [];

    // 索引徽章
    if (prog && prog.phase !== 'idle' && prog.phase !== 'done') {
      const pct =
        prog.chunksTotal > 0
          ? Math.round((prog.chunksDone / prog.chunksTotal) * 100)
          : prog.filesTotal > 0
            ? Math.round((prog.filesDone / prog.filesTotal) * 100)
            : 0;
      items.push(
        <button
          key="idx"
          type="button"
          className="statusbar__badge statusbar__badge--index statusbar__badge--running"
          title={prog.message ?? `索引进行中·${prog.phase} ${pct}%（点击${indexBarExpanded ? '收起' : '展开'}大条）`}
          onClick={() => setIndexBarExpanded((v) => !v)}
        >
          🗂 {pct}%
        </button>,
      );
    } else if (status && !status.ready) {
      items.push(
        <button
          key="idx"
          type="button"
          className="statusbar__badge statusbar__badge--index statusbar__badge--warn"
          title={status.scannedButEmpty ? '当前工作区无源码文件·点击展开详情' : '索引未建·点击展开详情'}
          onClick={() => setIndexBarExpanded((v) => !v)}
        >
          🗂 {status.scannedButEmpty ? '无源码' : '未建'}
        </button>,
      );
    }

    // v2.9.2 · 团队徽章：成员仍有未完成任务时显示（主 loop 空闲 ≠ 团队完成）
    if (collabMode === 'team' && teamPendingTasks > 0) {
      items.push(
        <span
          key="team"
          className="statusbar__badge statusbar__badge--index statusbar__badge--running"
          title={`团队成员执行中：${teamPendingTasks} 个任务未完成（完成后主 agent 会收口）`}
        >
          👥 团队 ×{teamPendingTasks}
        </span>,
      );
    }

    // 子代理徽章：统计消息中 Agent 工具的活跃数
    let activeAgentCount = 0;
    for (const m of state.messages) {
      for (const p of m.parts) {
        if (p.kind === 'tool' && p.name === 'Agent' && (p.status === 'pending' || p.status === 'running')) {
          activeAgentCount += 1;
        }
      }
    }
    if (activeAgentCount > 0) {
      items.push(
        <span
          key="sub"
          className="statusbar__badge statusbar__badge--subagent"
          title={`当前有 ${activeAgentCount} 个子代理活跃（Agent 工具调用）`}
        >
          ⚡ 子代理 ×{activeAgentCount}
        </span>,
      );
    }

    return items.length > 0 ? <>{items}</> : null;
  }, [state.indexProgress, state.indexStatus, state.messages, indexBarExpanded, teamPendingTasks, collabMode]);

  /** W-UI6 · indexBar 最终显示：只有用户点开徽章时才显示大条 */
  const indexBar = indexBarExpanded ? indexBarContent : null;

  // Step 10: 关键事件屏幕阅读器播报
  useEffect(() => {
    if (state.taskStatus === 'error' && state.lastError?.message) {
      announceToScreenReader(`任务执行出错: ${state.lastError.message}`);
    }
  }, [state.taskStatus, state.lastError]);

  // v2.3.12 · 主区域会话面板的数据源（对齐 07-prototype 的 renderMain）
  const activeThreadSummary = mainThreadKey
    ? threads.find((t) => t.threadKey === mainThreadKey)
    : undefined;
  /**
   * v2.7.4 · 当前窗口对应的子代理运行（仅「成员 ↔ 主智能体」窗口）。
   *
   * 取 `role='worker'` 的参与者 id 作为键（宿主在 threads_snapshot 里带上 id/role），
   * 找不到就不显示执行过程面板——不影响聊天窗口本身。
   */
  const activeRunWorkerId = activeThreadSummary?.kind === 'agent-agent'
    ? activeThreadSummary.participants?.find((p) => p.role === 'worker')?.id
    : undefined;
  const activeSubagentRun = activeRunWorkerId
    ? subagentRunsRef.current.get(activeRunWorkerId)
    : undefined;
  /** v2.3.13 · 成员状态表（群成员条状态点 / @ 补全共用）：active=工作中，pending=待审批 */
  const memberStates: Record<string, 'active' | 'pending' | 'paused'> = {};
  for (const t of teams) {
    // v2.3.14 · 只有 executing 才算在岗；requirement/planning 不写 => 空心灰（空闲）。
    // 旧写法把 planning 映射成 pending，会被渲染成“虚线黄点=待审批”，语义相反。
    if (t.phase === 'executing') memberStates[t.name] = 'active';
    for (const m of t.members ?? []) memberStates[m.name] = m.state;
  }
  const mainTimelineItems: OrgTimelineItem[] = mainThreadKey
    ? [
      ...workEvents.map((e) => ({
        id: e.eventId,
        lane: 'work' as const,
        ts: e.ts,
        title: e.title,
        ...(e.detail ? { detail: e.detail } : {}),
      })),
      ...mainThreadMessages.map((m) => ({
        id: `chat-${m.messageId}`,
        lane: 'chat' as const,
        ts: m.ts,
        title: `${m.senderName}：${m.text.replace(/\s+/g, ' ').slice(0, 80)}`,
      })),
    ].sort((a, b) => a.ts - b.ts)
    : [];

  return (
    <div className="app flex flex-col flex-1 min-h-0 overflow-hidden">
      {/* Step 10: 跳过链接（Tab 键首次聚焦时出现） */}
      <a href="#main-content" className="skip-to-content">跳转到主内容</a>
      <StatusBar
        provider={state.providerStatus}
        gearActions={gearActions}
        badges={statusBarBadges}
        onNewSession={handleNewSession}
        onToggleDrawer={() => setDrawerVisible((v) => !v)}
        drawerVisible={drawerVisible}
        sessionCount={state.sessionList.length}
        onNavigate={onNavigate}
        currentView={currentView}
        nickname={extState.nickname}
      />
      {/* Step 6: 模式切换通知 banner（非阻断式，8s 自动消失） */}
      {modeSwitchBanner && (
        <div className="mode-switch-banner" role="alert">
          <span className="mode-switch-banner__icon">
            {modeLabelOf(modeSwitchBanner.from)} → {modeLabelOf(modeSwitchBanner.to)}
          </span>
          <span className="mode-switch-banner__text">
            已切换到 <strong>{modeLabelOf(modeSwitchBanner.to)}</strong> 模式 · {modeSwitchBanner.reason}
            {modeSwitchBanner.suggestion ? `。${modeSwitchBanner.suggestion}` : ''}
          </span>
          <button className="mode-switch-banner__close" onClick={() => setModeSwitchBanner(null)}>✕</button>
        </div>
      )}
      {/* v2.6 · 暂停横幅（FR-10.1 AC-10.1.3）：继续 / 终止 */}
      {taskPaused && (
        <div className="mode-switch-banner mode-switch-banner--paused" role="status">
          <span className="mode-switch-banner__icon">⏸</span>
          <span className="mode-switch-banner__text">
            {extState.nickname ?? '主智能体'} 已暂停，等待你的指示
            {taskPaused.queued > 0 ? `（积压 ${taskPaused.queued} 条）` : ''}
            。「继续」会一并消费积压消息；「终止」会把它们标记为已降级并保留在记录里。
          </span>
          <button className="mode-switch-banner__action mode-switch-banner__action--primary" onClick={handleResumeTask}>
            继续
          </button>
          <button className="mode-switch-banner__action" onClick={handleTerminateTask}>
            终止
          </button>
        </div>
      )}
      {/* 会话库不可用 → 成本不落盘。复用 banner 样式，避免为一次性提示新增 CSS */}
      {costPersistWarning && (
        <div className="mode-switch-banner" role="alert">
          <span className="mode-switch-banner__icon">⚠</span>
          <span className="mode-switch-banner__text">{costPersistWarning}</span>
          <button className="mode-switch-banner__close" onClick={() => setCostPersistWarning(null)}>✕</button>
        </div>
      )}
      {indexBar}
      {showModelConfig && (
        <ModelConfigPanel
          config={modelConfig}
          onClose={handleCloseModelConfig}
          postMessage={postToHost}
        />
      )}
      <div className="app__body flex flex-1 min-h-0">
        {drawerVisible && (
          <SessionDrawer
            sessions={state.sessionList}
            currentSessionId={state.currentSessionId}
            onLoad={handleLoadSession}
            onDelete={handleDeleteSession}
            onDeleteMultiple={(ids) => postToHost({ type: 'delete_sessions', sessionIds: ids })}
            postToHost={postToHost}
            teams={teams}
            otherExecutingTeams={otherExecutingTeams}
            threads={threads}
            collabMode={collabMode}
            leaderPending={leaderPending}
            onDeleteTeam={(teamId) => {
              // v2.2.0 · 删团队：需要 sessionId（宿主按会话校验归属）
              const sessionId = state.currentSessionId;
              if (!sessionId) return;
              postToHost({ type: 'delete_team', sessionId, teamId });
            }}
            threadUnread={unreadByThread}
            activeThreadKey={activeThreadKey}
            onSelectTeam={(teamId, leaderId, teamName) => {
              setCurrentTeamId(teamId);
              postToHost({
                type: 'open_agent_chat',
                sessionId: sidebarSessionId,
                agentId: leaderId,
                agentName: teamName,
              });
            }}
            onOpenAgentChat={(agentId, agentName) => {
              postToHost({
                type: 'open_agent_chat',
                sessionId: sidebarSessionId,
                agentId,
                agentName,
              });
            }}
            onOpenReviewGroup={(teamId) => {
              postToHost({
                type: 'open_review_group',
                sessionId: sidebarSessionId,
                teamId,
              });
            }}
            onSelectThread={(key) => {
              if (!key) {
                closeMainThread();
                return;
              }
              // v2.4.1 · 主智能体的窗口就是主对话：给一个明确反馈，
              // 否则侧栏高亮被清掉，看起来像“点了没反应”
              if (isLeaderThread(key)) {
                closeMainThread();
                setCollabToast('主智能体就是当前主对话，已返回');
                setTimeout(() => setCollabToast(''), 3000);
                return;
              }
              // v2.3.12 · 点窗口 = 在主区域打开它（对齐 07-prototype 的 data-th 行为）
              openThreadInMain(key);
            }}
            timelineItems={[
              ...workEvents.map((e) => ({
                id: e.eventId,
                lane: 'work' as const,
                ts: e.ts,
                title: e.title,
                ...(e.detail ? { detail: e.detail } : {}),
              })),
              ...mainThreadMessages.map((m) => ({
                id: m.messageId,
                lane: 'chat' as const,
                ts: m.ts,
                title: `${m.senderName}：${m.text.replace(/\s+/g, ' ').slice(0, 40)}`,
              })),
            ].sort((a, b) => a.ts - b.ts)}
            onCreateTeam={(name) => {
              // 与下方 get_teams 用同一个 sessionId 兑底，保证写入与读取同键
              postToHost({ type: 'team_create', sessionId: sidebarSessionId, name });
            }}
            onStartPlanning={(teamId) => {
              postToHost({ type: 'team_start_planning', sessionId: sidebarSessionId, teamId });
            }}
            onExportCollab={() => {
              postToHost({ type: 'export_collab', sessionId: sidebarSessionId });
            }}
          />
        )}
        <div className="app__main flex flex-col flex-1 min-w-0 min-h-0">
          {collabToast && (
            <div
              role="status"
              style={{
                padding: '5px 10px', fontSize: 11,
                background: 'var(--vscode-inputValidation-warningBackground, rgba(210,153,34,.15))',
                borderBottom: '1px solid var(--vscode-editorWarning-foreground, #d29922)',
              }}
            >
              {collabToast}
            </div>
          )}
          {collabMode === 'team' && (teamPendingTasks > 0 || leaderPending > 0) && (
            <div
              role="status"
              style={{
                padding: '5px 10px', fontSize: 11,
                background: 'var(--vscode-inputValidation-infoBackground, rgba(55,148,255,.12))',
                borderBottom: '1px solid var(--vscode-focusBorder, #3794ff)',
                display: 'flex', alignItems: 'center', gap: 6,
              }}
              title="主 agent 本轮结束不代表团队任务完成；成员汇报后主 agent 会继续收口"
            >
              <span aria-hidden>👥</span>
              <span>
                {teamPendingTasks > 0
                  ? `团队成员执行中：${teamPendingTasks} 个任务未完成 · 主 agent 将在成员汇报后收口`
                  : '成员汇报待处理，主 agent 正在收口…'}
              </span>
            </div>
          )}
          {/* v2.8.8 · 团队模式：主 agent 工作过程（进度 + 过程流水）固定在对话区上方 */}
          {!mainThreadKey && collabMode === 'team' && (
            <MainProcessPane
              messages={state.messages}
              progress={progress}
              isRunning={isRunning}
              pendingApprovals={state.pendingApprovals}
              onApprovalResponse={handleApprovalResponseWithToolCallId}
              onRevert={handleRevertStep}
              onOpenFile={handleOpenFile}
              onOpenTerminal={handleOpenTerminal}
              onRevertHunk={handleRevertHunk}
              revertedHunks={state.revertedHunks}
              currentStreamMsgId={state.currentStreamMsgId}
              nickname={extState.nickname}
            />
          )}
          {progress && !mainThreadKey && collabMode !== 'team' && (
            <ProgressPanel
              percent={progress.percent}
              summary={progress.summary}
              updatedAt={progress.updatedAt}
            />
          )}
          {state.messages.length > 0 && (
            <TaskHeader
              userMessage={(() => {
                const first = state.messages.find(m => m.parts.some(p => p.kind === 'text'));
                return first?.parts.find(p => p.kind === 'text')?.text;
              })()}
              isRunning={isRunning}
              todoList={state.todoList}
            />
          )}
          <PlanSwitchBanner
            visible={planReadyVisible}
            onSwitchToAgent={handleSwitchToAgent}
          />
          {/* 任务错误横幅：LLM 调用失败时可见提示用户 */}
          {state.taskStatus === 'error' && state.lastError?.message && (
            <div className="task-error-banner" role="alert">
              <span className="task-error-banner__icon">⚠️</span>
              <div className="task-error-banner__body">
                <div className="task-error-banner__msg">{state.lastError.message}</div>
                {state.lastError.code?.includes('AUTH') || state.lastError.code?.includes('MODEL_NOT_FOUND') ? (
                  <>
                    <div className="task-error-banner__hint">
                      请检查 API Key 是否正确，或模型名称是否有效。
                    </div>
                    <div className="task-error-banner__actions">
                      <button className="task-error-banner__btn task-error-banner__btn--primary" onClick={handleGoToSettingsFromError}>
                        打开设置
                      </button>
                      <button className="task-error-banner__btn" onClick={handleDismissError}>
                        忽略
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="task-error-banner__actions">
                    <button className="task-error-banner__btn" onClick={handleDismissError}>
                      关闭
                    </button>
                  </div>
                )}
              </div>
              <button className="task-error-banner__close" onClick={handleDismissError} title="关闭">✕</button>
            </div>
          )}
          <ChangeSummary
            todos={state.todoList}
            changedFiles={changedFiles}
            acceptedFiles={state.acceptedFiles}
            rejectedFiles={state.rejectedFiles}
            onOpenFile={handleOpenFile}
            onAcceptFile={handleAcceptFile}
            onAcceptAll={handleAcceptAll}
            onRejectFile={handleRejectFile}
            onRejectAll={handleRejectAll}
          />
          {mainThreadKey && activeThreadSummary ? (
            /* v2.3.12 · 主区域会话面板：标题栏 [对话|合并] + 消息流/时间线（对齐 07-prototype） */
            <ThreadPane
              thread={activeThreadSummary}
              view={mainThreadView}
              onViewChange={setMainThreadView}
              messages={mainThreadMessages}
              hasMoreBefore={mainThreadHasMoreBefore}
              onLoadMore={() => {
                const key = mainThreadKeyRef.current;
                const first = mainThreadMessagesRef.current[0];
                if (!key || !first) return;
                postToHost({
                  type: 'get_thread_messages',
                  threadKey: key,
                  beforeSeq: first.seq,
                  limit: THREAD_MESSAGE_PAGE,
                });
              }}
              onSend={(text) => postToHost({ type: 'send_thread_message', threadKey: mainThreadKey, text })}
              onClose={closeMainThread}
              timelineItems={mainTimelineItems}
              onExport={() => postToHost({ type: 'export_collab', sessionId: sidebarSessionId })}
              mentionCandidates={activeThreadSummary.participantNames}
              memberStates={memberStates}
              isRunning={isRunning}
              onAbort={handleAbort}
              onPause={handlePauseTask}
              run={activeSubagentRun}
            />
          ) : (
            <MessageList mode={collabMode === 'team' ? 'dialogue' : 'full'} messages={state.messages} onRevert={handleRevertStep} onOpenFile={handleOpenFile} onOpenTerminal={handleOpenTerminal} onRevertHunk={handleRevertHunk} revertedHunks={state.revertedHunks} pendingApprovals={state.pendingApprovals} onApprovalResponse={handleApprovalResponseWithToolCallId} currentStreamMsgId={state.currentStreamMsgId} nickname={extState.nickname} />
          )}
        </div>
      </div>
      {/* 审批已内联到 ToolCard header 中，不再使用独立 ApprovalCard */}
      {/* 孤儿审批兜底：待审批请求无内联宿主卡片时，聊天视图也必须可作答（K4 可达性） */}
      {orphanApprovals.length > 0 && (
        <div className="ask-modal-overlay">
          {orphanApprovals.map((p) => (
            <ApprovalCard
              key={p.requestId}
              payload={p}
              onRespond={(_requestId, decision) =>
                handleApprovalResponse(p.requestId, p.toolCallId, decision)
              }
              nickname={extState.nickname}
            />
          ))}
        </div>
      )}
      <PreviewBanner
        previews={state.pendingPreviews}
        onOpen={handleOpenPreview}
        onDismiss={handleDismissPreview}
      />
      {/* v2.3.12 · 主区域打开会话时用会话内输入框，避免两套发送入口 */}
      {/* v2.4.1 · 用 display 隐藏而不是卸载：卸载会丢掉草稿与内部选择状态，
          从小 agent 切回主智能体时“发送窗口没还原”就是这么来的 */}
      <div style={{ display: (!mainThreadKey || !activeThreadSummary) ? undefined : 'none' }}>
      <Composer
        disabled={false}
        isRunning={isRunning}
        hidden={!!(mainThreadKey && activeThreadSummary)}
        onSend={handleSend}
        onAbort={handleAbort}
        onPause={handlePauseTask}
        prefill={state.pendingPrefill}
        provider={state.providerStatus}
        onSelectProvider={handleSelectProvider}
        mode={state.modeStatus}
        onSelectMode={handleSelectMode}
        collabEnabled={collabConfig?.enabled === true}
        collabMode={collabMode}
        onSelectCollabMode={handleSelectCollabMode}
        teams={teams.map((t) => ({ teamId: t.teamId, name: t.name }))}
        currentTeamId={currentTeamId}
        onSelectTeam={setCurrentTeamId}
        agentNames={Array.from(new Set(
          teams.flatMap((t) => [t.name, ...(t.members ?? []).map((m) => m.name)]),
        ))}
        cost={costLine}
        usage={usageLine}
        contextBadge={state.lastContextStats ? <ContextBadge stats={state.lastContextStats} /> : null}
        usedTokens={state.lastUsage?.promptTokens ?? 0}
        totalTokens={1048576}
      />
      </div>
      {/* QuestionCard 已提升到 AppWithNav 层级，AppInner 不再渲染 */}
    </div>
  );
}

function formatNumber(n: number): string {
  if (n < 0.0001) return '0';
  if (n < 0.01) return n.toFixed(5);
  if (n < 1) return n.toFixed(4);
  return n.toFixed(3);
}
