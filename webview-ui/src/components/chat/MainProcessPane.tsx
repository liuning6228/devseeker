/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * v2.8.8 · 主 Agent 工作过程区（团队模式主窗口上半部）。
 *
 * 与「进度 + 对话」旧形态的区别：这里展示主智能体调用 LLM 的**工作过程**
 * （思考、工具调用与结果、子 agent 派发状态），进度条/摘要保留在其上方；
 * 纯对话（用户 ↔ 主 agent 的文字）在下半部，工具卡不再混入对话流。
 *
 * 折叠只收起过程流水，进度行仍可见；默认展开。
 */

import { useMemo, useState } from 'react';
import type { UiMessage } from '../../state/reducer';
import type { ApprovalRequestPayload } from '../../protocol';
import { MessageList } from '../MessageList';
import type { OpenFileRequest } from '../MessageItem';

export interface MainProcessProgress {
  percent: number;
  summary: string;
  updatedAt: number;
}

export interface MainProcessPaneProps {
  messages: UiMessage[];
  progress?: MainProcessProgress | null;
  isRunning: boolean;
  pendingApprovals?: Record<string, ApprovalRequestPayload>;
  onApprovalResponse?: (toolCallId: string, decision: 'allow_once' | 'remember' | 'deny' | 'redirect_terminal') => void;
  onRevert?: (checkpointId: string) => void;
  onOpenFile?: (req: OpenFileRequest) => void;
  onOpenTerminal?: (command: string) => void;
  onRevertHunk?: (relPath: string, hunkUnified: string, nonce: string) => void;
  revertedHunks?: Set<string>;
  currentStreamMsgId?: string;
  nickname?: string;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function MainProcessPane({
  messages,
  progress,
  isRunning,
  pendingApprovals,
  onApprovalResponse,
  onRevert,
  onOpenFile,
  onOpenTerminal,
  onRevertHunk,
  revertedHunks,
  currentStreamMsgId,
  nickname,
}: MainProcessPaneProps): JSX.Element {
  const [folded, setFolded] = useState(false);

  const stats = useMemo(() => {
    let toolCount = 0;
    let runningSubagents = 0;
    let hasContent = false;
    for (const m of messages) {
      if (m.reasoning) hasContent = true;
      for (const p of m.parts) {
        if (p.kind !== 'tool') continue;
        if (pendingApprovals?.[p.toolCallId] !== undefined) continue;
        hasContent = true;
        toolCount += 1;
        if (p.subagent?.status === 'running') runningSubagents += 1;
      }
    }
    return { toolCount, runningSubagents, hasContent };
  }, [messages, pendingApprovals]);

  const pct = progress ? Math.min(100, Math.max(0, Math.round(progress.percent))) : undefined;

  return (
    <div
      role="region"
      aria-label="主 Agent 工作过程"
      style={{
        flex: '0 0 auto',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        borderBottom: '1px solid var(--vscode-panel-border, rgba(128,128,128,.22))',
        background: 'var(--vscode-sideBar-background, transparent)',
      }}
    >
      <button
        type="button"
        onClick={() => setFolded((v) => !v)}
        aria-expanded={!folded}
        title={folded ? '展开工作过程' : '收起工作过程'}
        style={{
          display: 'flex',
          alignItems: 'baseline',
          gap: 8,
          padding: '5px 10px',
          background: 'transparent',
          border: 'none',
          color: 'inherit',
          cursor: 'pointer',
          textAlign: 'left',
          width: '100%',
          fontSize: 11,
        }}
      >
        <span style={{ opacity: 0.7, flexShrink: 0 }} aria-hidden>
          {folded ? '▸' : '▾'}
        </span>
        <span style={{ fontWeight: 600, flexShrink: 0 }}>主 Agent 工作过程</span>
        {isRunning && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, opacity: 0.75, flexShrink: 0 }}>
            <span
              aria-hidden
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                background: 'var(--vscode-charts-blue, #3794ff)',
                animation: 'pulse 1.2s ease-in-out infinite',
              }}
            />
            工作中
          </span>
        )}
        {pct !== undefined && (
          <span style={{ flexShrink: 0, fontWeight: 600 }}>{pct}%</span>
        )}
        {progress?.summary && (
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              opacity: 0.75,
            }}
            title={progress.summary}
          >
            · {progress.summary}
          </span>
        )}
        <span style={{ marginLeft: 'auto', opacity: 0.45, flexShrink: 0 }}>
          {stats.toolCount} 次工具
          {stats.runningSubagents > 0 ? ` · ${stats.runningSubagents} 子代理运行中` : ''}
          {progress ? ` · 更新于 ${hhmm(progress.updatedAt)}` : ''}
        </span>
      </button>

      {pct !== undefined && (
        <div
          style={{ padding: '0 10px 5px' }}
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            style={{
              height: 3,
              borderRadius: 2,
              background: 'var(--vscode-panel-border, rgba(128,128,128,.25))',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${pct}%`,
                height: '100%',
                background: 'var(--vscode-progressBar-background, #0e70c0)',
                transition: 'width .3s ease',
              }}
            />
          </div>
        </div>
      )}

      {!folded && (
        <div
          style={{
            height: 'clamp(120px, 30vh, 340px)',
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            overflow: 'hidden',
          }}
        >
          {stats.hasContent ? (
            <MessageList
              messages={messages}
              mode="process"
              onRevert={onRevert}
              onOpenFile={onOpenFile}
              onOpenTerminal={onOpenTerminal}
              onRevertHunk={onRevertHunk}
              revertedHunks={revertedHunks}
              pendingApprovals={pendingApprovals}
              onApprovalResponse={onApprovalResponse}
              currentStreamMsgId={currentStreamMsgId}
              nickname={nickname}
            />
          ) : (
            <div style={{ padding: '8px 12px', fontSize: 11, opacity: 0.45 }}>
              暂无工作过程。主 agent 调用工具/思考时会实时显示在这里。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
