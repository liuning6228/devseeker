import { useEffect, useRef, useState, useMemo } from 'react';
import type { ToolDiffPayload } from '../protocol';
import { CopyButton } from './common/CopyButton.js';
import { ErrorRow } from './chat/ErrorRow.js';
import { DiffEditRow } from './chat/DiffEditRow.js';
import { CommandOutputRow } from './chat/CommandOutputRow.js';
import { TaskFeedbackButtons } from './chat/TaskFeedbackButtons.js';
import { SubagentCard } from './chat/SubagentCard.js';
import { Separator } from './ui/separator.js';
import { explainCommand } from '../utils/commandExplainer';
import type { ApprovalRequestPayload } from '../protocol';
import type { SubagentState } from '../state/reducer';

/** 文件读写类工具：只显示文件名+状态，不显示内容 */
const FILE_TOOLS = new Set(['read_file', 'write_file', 'append_file', 'search_replace', 'delete_file', 'create_file', 'apply_patch']);

/** 网络搜索类工具：只显示URL/查询词+状态+成功/失败 */
const WEB_TOOLS = new Set(['search_web', 'fetch_content', 'read_url']);

/** 从 argsPreview 中提取 file_path */
function extractFilePath(name: string, argsPreview?: string): string {
  if (!argsPreview) return '';
  try {
    const obj = JSON.parse(argsPreview);
    if (typeof obj?.file_path === 'string') return obj.file_path;
    if (typeof obj?.path === 'string') return obj.path;
  } catch { /* streaming JSON may be incomplete */ }
  const m = argsPreview.match(/"file_path"\s*:\s*"([^"]+)"/);
  if (m) return m[1];
  return '';
}

/** 从 argsPreview 中提取 URL 或搜索查询词 */
function extractWebInfo(name: string, argsPreview?: string): { url?: string; query?: string } {
  if (!argsPreview) return {};
  try {
    const obj = JSON.parse(argsPreview);
    if (name === 'search_web') {
      return { query: typeof obj?.query === 'string' ? obj.query : undefined };
    }
    return { url: typeof obj?.url === 'string' ? obj.url : undefined };
  } catch { /* streaming JSON may be incomplete */ }
  const urlM = argsPreview.match(/"url"\s*:\s*"([^"]+)"/);
  if (urlM) return { url: urlM[1] };
  const queryM = argsPreview.match(/"query"\s*:\s*"([^"]+)"/);
  if (queryM) return { query: queryM[1] };
  return {};
}

/** 从 argsPreview 中提取 command（bash 工具） */
function extractCommand(argsPreview?: string): string {
  if (!argsPreview) return '';
  try {
    const obj = JSON.parse(argsPreview);
    if (typeof obj?.command === 'string') return obj.command;
  } catch { /* argsPreview 可能是流式不完整 JSON */ }
  return '';
}

/** 从 unified diff 文本中解析 hunk 数组 */
function parseHunksFromDiff(unified: string): Array<{ content: string; added: number; removed: number }> {
  const hunks: Array<{ content: string; added: number; removed: number }> = [];
  const lines = unified.split('\n');
  let currentHunk: string[] = [];
  let added = 0;
  let removed = 0;

  for (const line of lines) {
    if (line.startsWith('@@')) {
      if (currentHunk.length > 0) {
        hunks.push({ content: currentHunk.join('\n'), added, removed });
      }
      currentHunk = [line];
      added = 0;
      removed = 0;
    } else if (currentHunk.length > 0) {
      currentHunk.push(line);
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
    }
  }
  if (currentHunk.length > 0) {
    hunks.push({ content: currentHunk.join('\n'), added, removed });
  }
  return hunks;
}

export interface ToolCardProps {
  name: string;
  status: 'pending' | 'running' | 'success' | 'error';
  argsPreview?: string;
  contentPreview?: string;
  errorCode?: string;
  /** Step 9: 执行耗时 ms */
  duration?: number;
  diff?: ToolDiffPayload;
  /** WP-06 · 多文件工具的完整 diff 列表（apply_patch） */
  diffs?: ToolDiffPayload[];
  /** WP-06 · 按 relPath 精确记录的回滚状态 */
  diffRevertStates?: Record<string, { ok: boolean; message?: string }>;
  revertState?: { ok: boolean; message?: string };
  onRevert?: (checkpointId: string) => void;
  onRevertHunk?: (relPath: string, hunkUnified: string, nonce: string) => void;
  revertedHunks?: Set<string>;
  onOpenTerminal?: (command: string) => void;
  /** 内联审批：是否等待用户审批 */
  awaitingApproval?: boolean;
  /** 内联审批：本工具的审批请求 payload（支持非命令类工具就地审批） */
  approvalPayload?: ApprovalRequestPayload;
  /** 内联审批：用户点击同意/拒绝/记住 */
  onApprovalResponse?: (decision: 'allow_once' | 'remember' | 'deny' | 'redirect_terminal') => void;
  /** Agent 工具专用：子代理过程状态（subagent_event 累积） */
  subagent?: SubagentState;
}
/**
 * 正在处理指示器：旋转正方体 + 汉字（CSS 纯实现）
 */
function ProcessingIndicator(): JSX.Element {
  return (
    <span className="tool-card__processing">
      <span className="tool-card__cube" />
      <span className="tool-card__processing-text">正在处理...</span>
    </span>
  );
}

/** 精简版 ProcessingIndicator：只显示旋转方块，不显示汉字，用于 header 右侧空间不足的场景 */
function ProcessingIndicatorMini(): JSX.Element {
  return (
    <span className="tool-card__processing">
      <span className="tool-card__cube" />
    </span>
  );
}

/**
 * W-UI3 · 获取工具图标 emoji
 */
function getToolIcon(name: string): string {
  const ICONS: Record<string, string> = {
    read_file: '📖', write_file: '✏️', append_file: '✏️', search_replace: '🔄',
    delete_file: '🗑️', create_file: '📄', list_dir: '📁', bash: '💻',
    get_terminal_output: '💻', search_codebase: '🔍', search_web: '🌐',
    fetch_content: '📥', read_url: '🔗', search_memory: '🧠', update_memory: '🧠',
    search_symbol: '🔍', lsp: '🔧', goto_definition: '↪️', find_references: '🔗',
    document_symbol: '📋', workspace_symbol: '🔎', goto_implementation: '⬇️',
    call_hierarchy: '🌳', get_problems: '🚨', todo_write: '📋', git_status: '🌿',
    git_diff: '📝', git_log: '📜', Agent: '🤖', skill: '⚡',
    create_skill: '✨', create_agent: '✨', create_plan: '📋', switch_mode: '🔄',
    run_preview: '👁️', ask_user_question: '❓', fetch_rules: '📜',
    search_knowledge: '📚', search_file: '🔍', grep_code: '🔎',
  };
  return ICONS[name] ?? '🔧';
}

/**
 * W-UI3 · 生成 collapsed summary 文本
 */
/** Step 8: 根据错误内容分类 */
function classifyError(text: string): 'api' | 'network' | 'tool' | 'timeout' | 'auth' | 'unknown' {
  if (!text) return 'unknown';
  const t = text.toLowerCase();
  if (t.includes('enotfound') || t.includes('econnrefused') || t.includes('econnreset') || t.includes('network') || t.includes('eai_again')) return 'network';
  if (t.includes('eacces') || t.includes('eperm') || t.includes('permission denied')) return 'auth';
  if (t.includes('timeout') || t.includes('timed out') || t.includes('etimedout')) return 'timeout';
  if (t.includes('api') || t.includes('rate limit') || t.includes('quota') || t.includes('401') || t.includes('403') || t.includes('429')) return 'api';
  if (t.includes('enoent') || t.includes('not found') || t.includes('parse error')) return 'tool';
  return 'unknown';
}

function buildSummary(name: string, status: ToolCardProps['status'], argsPreview?: string): string {
  if (status === 'pending' || status === 'running') {
    return '';  // 状态由 header 的 ProcessingIndicator 指示，不依赖文字
  }
  // 成功/失败 → 工具名 + 状态
  const icon = status === 'success' ? '✓' : '✗';
  return `${icon} · ${name}`;
}

export function ToolCard(props: ToolCardProps): JSX.Element {
  const {
    name, status, argsPreview, contentPreview, errorCode, duration,
    diff, diffs, diffRevertStates, revertState, onRevert, onRevertHunk, revertedHunks,
    onOpenTerminal, awaitingApproval, approvalPayload, onApprovalResponse, subagent,
  } = props;
  const allDiffs = diffs && diffs.length > 0 ? diffs : (diff ? [diff] : []);

  // W-UI3 · 默认 collapsed（success 折叠、error 展开、运行中折叠）
  // W-UI8 · bash 工具运行中自动展开，让用户看到终端输出
  const isShellTool = name === 'bash' || name === 'get_terminal_output';
  // 子代理卡片：Agent 工具且事件桥已产出过程状态
  const isSubagentTool = name === 'Agent' && subagent !== undefined;

  const [open, setOpen] = useState<boolean>(status === 'error');
  const [splitOpen, setSplitOpen] = useState<boolean>(false);
  // Step 8: 按工具名追踪重试次数
  const [retryAttempts, setRetryAttempts] = useState<Record<string, number>>({});
  const prevStatusRef = useRef(status);
  const prevApprovalRef = useRef(awaitingApproval);
  // 用于强制 CommandOutputRow 在 output 变化时重渲染的递增 key
  // React 默认的 batch 更新可能导致等值的 contentPreview 引用不被触发 re-render
  const outputVersionRef = useRef(0);
  const prevPreviewLenRef = useRef(0);
  if (isShellTool && contentPreview && contentPreview.length !== prevPreviewLenRef.current) {
    prevPreviewLenRef.current = contentPreview.length;
    outputVersionRef.current++;
  }
  // 子代理状态追踪：subagent_start 到达晚于 tool_exec_start，需单独监听过波
  const prevSubagentStatusRef = useRef(subagent?.status);
  useEffect(() => {
    const prev = prevStatusRef.current;
    const prevApproval = prevApprovalRef.current;
    // 后台子代理：工具已返回（success）但子代理仍在运行 → 不折叠，继续展示进度
    const subagentStillRunning = isSubagentTool && subagent?.status === 'running';
    if ((prev === 'running' || prev === 'pending') && status === 'success' && !subagentStillRunning) {
      setOpen(false);
    }
    if (status === 'error' && prev !== 'error') {
      setOpen(true);
    }
    // W-UI8 · bash 工具 running/awaiting 时展开（显示 TerminalOutputRow）
    const statusTransitioned = prev !== status;
    const approvalAppeared = !prevApproval && awaitingApproval;
    if (isShellTool && (status === 'running' || awaitingApproval) && (statusTransitioned || approvalAppeared)) {
      setOpen(true);
    }
    // 子代理：开始运行时自动展开看过程；终态到达后由上方 success 分支自动折叠
    const subagentTransitioned = prevSubagentStatusRef.current !== subagent?.status;
    if (isSubagentTool && subagent?.status === 'running' && (statusTransitioned || subagentTransitioned)) {
      setOpen(true);
    }
    prevStatusRef.current = status;
    prevApprovalRef.current = awaitingApproval;
    prevSubagentStatusRef.current = subagent?.status;
  }, [status, awaitingApproval, isShellTool, isSubagentTool, subagent?.status]);

  const checkpointId = diff?.checkpointId ?? allDiffs.find((d) => d.checkpointId)?.checkpointId;
  const reverted = revertState?.ok === true;
  const canRevert = Boolean(checkpointId) && !reverted && onRevert;
  void onRevertHunk; void revertedHunks; void canRevert; void extractFilePath; void outputVersionRef;
  const isFileTool = FILE_TOOLS.has(name);
  const isWebTool = WEB_TOOLS.has(name);
  const filePath = isFileTool ? extractFilePath(name, argsPreview) : '';
  const webInfo = isWebTool ? extractWebInfo(name, argsPreview) : {};
  const isCompactTool = isFileTool || isWebTool;
  const bashCommand = extractCommand(argsPreview);
  const canOpenTerminal = Boolean(bashCommand) && !!onOpenTerminal;
  // Step 3: 命令解释（本地正则匹配）
  const commandExplanation = useMemo(() => bashCommand ? explainCommand(bashCommand) : null, [bashCommand]);

  // 内联审批：泛化到任意工具（命令类走命令面板；其余走通用面板）—— 卡片契约 K4 可达性
  const showApprovalActions = awaitingApproval === true && onApprovalResponse !== undefined;
  const approvalRiskLevel = approvalPayload?.riskLevel;
  const approvalCommand = approvalPayload?.command ?? extractCommand(argsPreview);
  const isCommandApproval = approvalCommand.length > 0;

  // W-UI3 · 左侧状态彩条颜色
  const statusColor = status === 'success' ? 'var(--vscode-terminal-ansiGreen, #4ec9b0)'
    : status === 'error' ? 'var(--vscode-terminal-ansiRed, #f44747)'
    : status === 'running' ? 'var(--vscode-terminal-ansiYellow, #cca700)'
    : 'var(--vscode-panel-border, rgba(128,128,128,0.3))';

  // W-UI3 · 摘要文本（pending 阶段不展示，避免内容跳动）
  const summary = status === 'pending' ? ''
    : isSubagentTool && subagent
      ? `${subagent.agentType} · ${
          (subagent.status === 'running'
            ? subagent.description
            : (subagent.summary || subagent.description)
          ).split('\n')[0]
        }`.slice(0, 80)
    : isFileTool && filePath ? `${filePath}`
    : isWebTool && webInfo.query ? `🔍 ${webInfo.query}`
    : isWebTool && webInfo.url ? `🌐 ${webInfo.url}`
    : bashCommand ? `$ ${bashCommand}`
    : argsPreview ? argsPreview.slice(0, 60)
    : '';

  // ─── 审批面板模式（  风格）────────────────────
  // 改进：在审批面板中也复用 CommandOutputRow 展示命令+当前累积的 output，
  // 使用户在审批前就能看到命令以及（如果有的话）初始占位输出。
  if (showApprovalActions) {
    const isSafeCommand = approvalRiskLevel === 'safe';
    return (
      <div className="tool-card tool-card--awaiting-approval">
        <div className="tool-card__approval-panel">
          {/* 顶栏：safe 命令不显示风险警告，risky 命令显示 */}
          {!isSafeCommand && (
            <div className="tool-card__approval-topbar">
              <svg className="tool-card__approval-warning-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              <span className="tool-card__approval-warning-text">检测到潜在风险</span>
            </div>
          )}
          {/* 命令展示区（仅命令类工具）/ 通用审批信息（非命令类工具） */}
          {isCommandApproval ? (
            <div className="tool-card__approval-command-box">
              <pre className="tool-card__approval-command-text">
                <code>{approvalCommand}</code>
              </pre>
              {/* Step 3: 命令解释行（仅 bash 命令有解释） */}
              {approvalCommand && commandExplanation && commandExplanation.category !== 'unknown' && (
                <div className="tool-card__approval-explanation">
                  <span className="tool-card__approval-explanation-text">{commandExplanation.summary}</span>
                  {commandExplanation.riskFactors.length > 0 && (
                    <span className="tool-card__approval-explanation-risk" title={commandExplanation.riskFactors.join(' · ')}>
                      {commandExplanation.riskFactors[0]}
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="tool-card__approval-command-box">
              <div className="approval-card__row">
                <span className="approval-card__label">工具</span>
                <span className="approval-card__value">{name}</span>
                {approvalPayload?.safetyLevel && (
                  <span className="approval-card__badge">{approvalPayload.safetyLevel}</span>
                )}
              </div>
              <div className="approval-card__row">
                <span className="approval-card__label">原因</span>
                <span className="approval-card__value">{approvalPayload?.reason ?? '需要人工确认'}</span>
              </div>
            </div>
          )}
          {/* 审批期间只展示命令，不重复展示 CommandOutputRow（命令已在 command-box 中） */}
          {contentPreview && (
            <pre className="tool-card__approval-output-preview">
              <code>{contentPreview}</code>
            </pre>
          )}
          {/* 底部操作栏 */}
          <div className="tool-card__approval-actions">
            <span
              className="tool-card__approval-btn-cancel"
              role="button"
              title="拒绝执行（取消）"
              onClick={(e) => {
                e.stopPropagation();
                onApprovalResponse!('deny');
              }}
            >
              取消
            </span>
            <span className="tool-card__approval-btn-split">
              {/* 通用审批：主按钮=允许执行；命令类：riskLevel=safe 默认「终端运行」/ 其余默认「沙箱运行」 */}
              {!isCommandApproval ? (
                <span
                  className="tool-card__approval-btn-run"
                  role="button"
                  title="允许执行（仅本次）"
                  onClick={(e) => {
                    e.stopPropagation();
                    onApprovalResponse!('allow_once');
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                    <polygon points="5,3 19,12 5,21" />
                  </svg>
                  允许执行
                </span>
              ) : approvalRiskLevel === 'safe' ? (
                <>
                  <span
                    className="tool-card__approval-btn-run"
                    role="button"
                    title="在 VS Code 终端中执行该命令（默认）"
                    onClick={(e) => {
                      e.stopPropagation();
                      // 注意：只发送 approval_response('redirect_terminal')，
                      // 不再额外调用 onOpenTerminal()。
                      // redirect_terminal 由 extension 侧处理（sendToUserTerminal + 返回提示文本）。
                      // 避免命令在用户终端重复执行（此前 ToolsCard 和 BashTool._runInUserTerminal 各一次）。
                      onApprovalResponse!('redirect_terminal');
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <path d="M8 9l3 3-3 3" />
                      <path d="M13 15h3" />
                    </svg>
                    终端运行
                  </span>
                  <span
                    className="tool-card__approval-run-arrow"
                    role="button"
                    title="更多运行方式"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSplitOpen((prev) => !prev);
                    }}
                  >
                    ▾
                  </span>
                </>
              ) : (
                <>
                  <span
                    className="tool-card__approval-btn-run"
                    role="button"
                    title="允许执行（仅本次）"
                    onClick={(e) => {
                      e.stopPropagation();
                      onApprovalResponse!('allow_once');
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                      <polygon points="5,3 19,12 5,21" />
                    </svg>
                    沙箱运行
                    <span className="tool-card__approval-shortcut">Ctrl+↓</span>
                  </span>
                  <span
                    className="tool-card__approval-run-arrow"
                    role="button"
                    title="更多运行方式"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSplitOpen((prev) => !prev);
                    }}
                  >
                    ▾
                  </span>
                </>
              )}
            </span>
          </div>
          {isCommandApproval && splitOpen && (
            <div className="tool-card__approval-dropdown">
              {approvalRiskLevel === 'safe' ? (
                <span
                  className="tool-card__approval-dropdown-item"
                  role="button"
                  title="在沙箱中执行该命令"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSplitOpen(false);
                    onApprovalResponse!('allow_once');
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                    <polygon points="5,3 19,12 5,21" />
                  </svg>
                  沙箱运行
                </span>
              ) : (
                <span
                  className="tool-card__approval-dropdown-item"
                  role="button"
                  title="在 VS Code 终端中执行该命令（跳过沙箱）"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSplitOpen(false);
                    // 只发送 redirect_terminal，由 extension 侧处理用户终端执行
                    onApprovalResponse!('redirect_terminal');
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <path d="M8 9l3 3-3 3" />
                    <path d="M13 15h3" />
                  </svg>
                  终端运行
                </span>
              )}
            </div>
          )}
          {/* Step 3: "记住选择"按钮 — 当 extension 标记 allowRemember 时显示 */}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`tool-card tool-card--${status}${isShellTool ? ' tool-card--shell' : ''}${isCompactTool ? ' tool-card--compact' : ''}`}
      style={{ borderLeft: `3px solid ${statusColor}` }}
    >
      <div className="tool-card__header-row">
        <button
          type="button"
          className="tool-card__header"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
        >
          <span className="tool-card__header-icon" aria-hidden="true">
            {getToolIcon(name)}
          </span>
          <span className="tool-card__tool-info">
            <span className="tool-card__name">{name}</span>
            {summary && <span className="tool-card__summary">{summary}</span>}
          </span>
          <span className="tool-card__status-badge">
            {/* 后台子代理：工具已 success 但子代理仍在跑 → 显脉冲而非 ✓，避免误导 */}
            {status === 'success' && !(isSubagentTool && subagent?.status === 'running') && !(isSubagentTool && subagent?.partial) && '✓'}
            {/* 子代理部分完成（达轮次上限）：与子卡 ⚠️ 状态一致，不显示绿勾 */}
            {status === 'success' && isSubagentTool && subagent?.partial && (
              <span className="text-amber-500" title="部分完成（达轮次上限）">⚠️</span>
            )}
            {status === 'error' && '✗'}
            {status === 'pending' && <ProcessingIndicator />}
            {(status === 'running' || (isSubagentTool && subagent?.status === 'running' && status === 'success')) && (
              <span className="tool-card__dot-pulse" />
            )}
          </span>
          {/* Step 9: 耗时显示（仅成功/失败时） */}
          {duration !== undefined && status !== 'pending' && status !== 'running' && (
            <span className="tool-card__duration" title={`执行耗时 ${(duration / 1000).toFixed(1)}s`}>
              ⏱️ {(duration / 1000).toFixed(1)}s
            </span>
          )}
          {allDiffs.length > 0 && (
            <span
              className="tool-card__diff-badge"
              title={allDiffs.map((d) => `${d.relPath}: ${d.added}+ / ${d.removed}-`).join('\n')}
            >
              +{allDiffs.reduce((s, d) => s + d.added, 0)}/-{allDiffs.reduce((s, d) => s + d.removed, 0)}
            </span>
          )}
          <span className="tool-card__chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        </button>

        {/* header 右侧操作区：终端按钮 */}
        <span className="tool-card__header-actions">
          {canOpenTerminal && (
            <span
              className="tool-card__open-terminal"
              role="button"
              title="在 VS Code 原生终端中执行该命令（可编辑后再运行）"
              onClick={(e) => {
                e.stopPropagation();
                onOpenTerminal?.(bashCommand);
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M8 9l3 3-3 3" />
                <path d="M13 15h3" />
              </svg>
            </span>
          )}
        </span>
      </div>

      {open && (
        <div className="tool-card__body">
          {/* Agent 工具 → 子代理过程卡片（步骤 / 流式文本 / 摘要） */}
          {isSubagentTool && subagent && <SubagentCard state={subagent} />}

          {/* 文件工具 → DiffEditRow（多文件 apply_patch 逐文件渲染） */}
          {isFileTool && allDiffs.map((d, i) => (
            <DiffEditRow
              key={`${d.relPath}-${i}`}
              relPath={d.relPath || filePath}
              hunks={parseHunksFromDiff(d.unified)}
              totalAdded={d.added}
              totalRemoved={d.removed}
              reverted={diffRevertStates ? diffRevertStates[d.relPath]?.ok === true : reverted}
            />
          ))}

          {/* 回滚结果提示（K5：拒绝/回滚失败必须可见，不能只显示“已拒绝”） */}
          {revertState?.message && (
            <div className="tool-card__section">
              <div className="tool-card__label">回滚结果</div>
              <pre className="tool-card__pre">{revertState.message}</pre>
            </div>
          )}

          {/* 错误工具 → ErrorRow（Step 8 增强） */}
          {status === 'error' && contentPreview && (
            <ErrorRow
              code={errorCode}
              message={contentPreview}
              category={classifyError(errorCode || contentPreview)}
              retryCount={retryAttempts[name]}
              maxRetries={3}
              onRetry={canRevert ? () => {
                setRetryAttempts((prev) => ({ ...prev, [name]: (prev[name] || 0) + 1 }));
                onRevert?.(checkpointId!);
              } : undefined}
              ctaLabel={canRevert ? '回滚' : undefined}
              ctaAction={canRevert ? () => onRevert?.(checkpointId!) : undefined}
            />
          )}

          {/* Shell 工具 → CommandOutputRow（get_terminal_output 无 command，用占位标题） */}
          {isShellTool && (bashCommand || name === 'get_terminal_output') && (
            <CommandOutputRow
              key={`${name}-${outputVersionRef.current}`}
              command={bashCommand || 'terminal output'}
              output={contentPreview || ''}
              isStreaming={status === 'running'}
              onOpenTerminal={canOpenTerminal ? () => onOpenTerminal?.(bashCommand) : undefined}
            />
          )}

          {/* 通用 args 展示 */}
          {argsPreview && !isShellTool && !isFileTool && !isWebTool && !isSubagentTool && (
            <div className="tool-card__section">
              <div className="flex items-center justify-between">
                <div className="tool-card__label">args</div>
                <CopyButton text={argsPreview} />
              </div>
              <pre className="tool-card__pre">{argsPreview}</pre>
            </div>
          )}

          {/* 通用 result 展示 */}
          {contentPreview && status !== 'error' && !isShellTool && !isFileTool && !isWebTool && !isSubagentTool && (
            <div className="tool-card__section">
              <div className="flex items-center justify-between">
                <div className="tool-card__label">result</div>
                <CopyButton text={contentPreview} />
              </div>
              <pre className="tool-card__pre">{contentPreview}</pre>
            </div>
          )}

          {/* 反馈按钮 */}
          {status !== 'running' && status !== 'pending' && (
            <div className="px-3 py-1">
              <Separator className="mb-2" />
              <TaskFeedbackButtons />
            </div>
          )}
        </div>
      )}
    </div>
  );
}