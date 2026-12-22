/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 主区域会话面板（v2.3.12，对齐 docs/plans/mockups/07-prototype.html 的 `renderMain()`）
 *
 * ## 为什么需要它
 *
 * 原型里「点子智能体 → 主区域切到它那个会话」，并且主区域标题栏带
 * **对话 / 合并** 分段切换（chat | timeline）。此前实现把会话塞在侧栏内联，
 * 主区域只有一个空着的"在主区域打开"，既不是原型的交互，也造成两个视图互相串台。
 *
 * ## 结构（与原型一致）
 *
 * ```
 * ┌ 标题栏：图标 + 会话名 + 类型 + [对话|合并] + 记录 + × ┐
 * │ 群聊：成员条（含状态点）                              │
 * │ 对话视图：消息流 + 输入框（agent-agent 只读）          │
 * │ 合并视图：工作事件 × 聊天消息 双泳道时间线             │
 * └──────────────────────────────────────────────┘
 * ```
 */

import { useEffect, useState } from 'react';
import { SubagentRunPanel } from './chat/SubagentRunPanel.js';
import type { SubagentRunState } from '../state/subagent-runs.js';
import { ThreadView } from './org/ThreadView.js';
import { Timeline, type TimelineItem } from './org/Timeline.js';
import type { ThreadMessagePayload, ThreadSummaryPayload } from '../protocol.js';

export type ThreadPaneView = 'chat' | 'timeline';

const KIND_ICON: Record<ThreadSummaryPayload['kind'], string> = {
  'user-agent': '◧',
  'agent-agent': '⇄',
  group: '◨',
};

const KIND_LABEL: Record<ThreadSummaryPayload['kind'], string> = {
  'user-agent': '人机对话',
  'agent-agent': '智能体私聊',
  group: '群聊',
};

export interface ThreadPaneProps {
  readonly thread: ThreadSummaryPayload;
  readonly view: ThreadPaneView;
  readonly onViewChange: (view: ThreadPaneView) => void;
  readonly messages: readonly ThreadMessagePayload[];
  readonly hasMoreBefore?: boolean;
  readonly onLoadMore?: () => void;
  /** 缺省 = 只读（agent-agent 会话由智能体自己产生） */
  readonly onSend?: (text: string) => void;
  readonly onClose: () => void;
  readonly timelineItems: readonly TimelineItem[];
  readonly onExport?: () => void;
  /** v2.3.13 · @ 补全候选（通常是线程参与者，组件内部会过滤掉“我”） */
  readonly mentionCandidates?: readonly string[];
  /** v2.3.13 · 群成员状态点 */
  readonly memberStates?: Readonly<Record<string, 'active' | 'pending' | 'paused'>>;
  /** v2.3.14 · 运行中 → 标题栏提供「打断」；Composer 被隐藏时唯一入口 */
  readonly isRunning?: boolean;
  readonly onAbort?: () => void;
  /**
   * FR-10.1 · 打断（**本轮结束后**暂停）。缺省时不渲染该入口。
   *
   * Composer 在该视图被 display:none 隐藏，所以这里的 ⏸ 必须与 Composer 同语义：
   * 先确认、再在本轮结束生效；「立即停止」是另一个按钮（■）。
   */
  readonly onPause?: () => void;
  /**
   * v2.7.4 · 该窗口对应子代理的「执行过程」（轮次/工具/正文）。
   *
   * 只在「子智能体 ↔ 主智能体」窗口传入；与聊天区并列、可折叠（与进度窗同构）。
   */
  readonly run?: SubagentRunState;
}

export function ThreadPane({
  thread, view, onViewChange, messages, hasMoreBefore, onLoadMore, onSend, onClose,
  timelineItems, onExport, mentionCandidates, memberStates, isRunning, onAbort, onPause, run,
}: ThreadPaneProps): JSX.Element {
  const isAgentOnly = thread.kind === 'agent-agent';
  const hasWorkerAgent = (thread.participants ?? []).some((p) => p.role === 'worker');
  const isTeamGroup = thread.kind === 'group' && thread.mode === 'team';
  // v2.8.8 · 团队模式：用户只与主智能体对话——智能体间记录、用户↔子智能体历史、团队评审群均为只读
  const isReadOnlyThread =
    isAgentOnly || (thread.kind === 'user-agent' && hasWorkerAgent && thread.mode === 'team') || isTeamGroup;
  const readOnlyHint = isTeamGroup
    ? '团队评审群 · 只读（请通过主智能体表达意见）'
    : isAgentOnly
      ? '智能体间对话 · 只读（要与团队沟通，请用主对话）'
      : '你与子智能体的记录为只读，请通过主智能体沟通';
  // v2.8.10 · 聊天气泡对齐：主智能体在右、成员在左；人机线程「我」在右
  const rightSideName = thread.kind === 'user-agent'
    ? '我'
    : (thread.participants ?? []).find((p) => p.role === 'main')?.name;
  const [pauseConfirming, setPauseConfirming] = useState(false);
  // 任务收尾后复位确认态，避免下一次开跑时直接停在「本轮结束后暂停？」上
  useEffect(() => {
    if (!isRunning) setPauseConfirming(false);
  }, [isRunning]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
      {/* 标题栏：与原型 `.hd` 一致 */}
      <div
        style={{
          display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px',
          borderBottom: '1px solid var(--vscode-panel-border, rgba(128,128,128,.25))',
          fontSize: 12, fontWeight: 600, flex: '0 0 auto',
        }}
      >
        <span style={{ opacity: 0.8 }} aria-hidden>{KIND_ICON[thread.kind]}</span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {thread.title}
        </span>
        <span style={{ fontSize: 11, fontWeight: 400, opacity: 0.55 }}>{KIND_LABEL[thread.kind]}</span>

        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
          {/* 对话 / 合并：本次要补的核心交互 */}
          <div
            role="tablist"
            aria-label="显示方式"
            style={{
              display: 'inline-flex', border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
              borderRadius: 4, overflow: 'hidden',
            }}
          >
            {(['chat', 'timeline'] as const).map((v) => (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={view === v}
                onClick={() => onViewChange(v)}
                style={{
                  fontSize: 10, padding: '1px 8px', cursor: 'pointer',
                  border: 'none',
                  background: view === v
                    ? 'var(--vscode-button-secondaryBackground, rgba(128,128,128,.28))'
                    : 'transparent',
                  color: 'inherit', opacity: view === v ? 1 : 0.65,
                }}
              >
                {v === 'chat' ? '对话' : '合并'}
              </button>
            ))}
          </div>
          {isRunning && onPause && (
            pauseConfirming ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10 }}>
                <span style={{ opacity: 0.7 }}>本轮结束后暂停？</span>
                <button
                  type="button"
                  onClick={() => { setPauseConfirming(false); onPause(); }}
                  style={{
                    fontSize: 10, padding: '1px 6px', cursor: 'pointer', background: 'transparent',
                    border: '1px solid var(--vscode-focusBorder, #007fd4)',
                    borderRadius: 4, color: 'inherit',
                  }}
                >
                  确认
                </button>
                <button
                  type="button"
                  onClick={() => setPauseConfirming(false)}
                  style={{
                    fontSize: 10, padding: '1px 6px', cursor: 'pointer', background: 'transparent',
                    border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
                    borderRadius: 4, color: 'inherit', opacity: 0.75,
                  }}
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setPauseConfirming(true)}
                title="打断（本轮结束后暂停）"
                aria-label="打断（本轮结束后暂停）"
                style={{
                  fontSize: 10, padding: '1px 6px', cursor: 'pointer', background: 'transparent',
                  border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
                  borderRadius: 4, color: 'inherit', opacity: 0.8,
                }}
              >
                ⏸ 打断
              </button>
            )
          )}
          {isRunning && onAbort && (
            <button
              type="button"
              onClick={onAbort}
              title="立即停止（不等本轮结束）"
              aria-label="立即停止"
              style={{
                fontSize: 10, padding: '1px 6px', cursor: 'pointer', background: 'transparent',
                border: '1px solid var(--vscode-errorForeground, #f14c4c)',
                borderRadius: 4, color: 'var(--vscode-errorForeground, #f14c4c)',
              }}
            >
              ■ 停止
            </button>
          )}
          {onExport && (
            <button
              type="button"
              onClick={onExport}
              style={{
                fontSize: 10, padding: '1px 6px', cursor: 'pointer', background: 'transparent',
                border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
                borderRadius: 4, color: 'inherit', opacity: 0.7,
              }}
            >
              记录
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="返回主对话"
            title="返回主对话"
            style={{
              background: 'transparent', border: 'none', cursor: 'pointer',
              color: 'inherit', opacity: 0.6, fontSize: 13,
            }}
          >
            ×
          </button>
        </div>
      </div>

      {/* v2.7.4 · 成员详情：聊天窗口之上并列「执行过程」（可折叠） */}
      {run && <SubagentRunPanel run={run} />}

      {view === 'timeline' ? (
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          {/* v2.3.14 · workEvents 是会话级、无 threadKey，避免被读成“属于本窗口” */}
          <div style={{ fontSize: 10, opacity: 0.5, padding: '4px 10px 0' }}>
            本会话全部工作事件 × 当前窗口消息（按时间交错）
          </div>
          <Timeline items={timelineItems} limit={200} />
        </div>
      ) : (
        <ThreadView
          key={thread.threadKey}
          threadKey={thread.threadKey}
          hideHeader
          fillHeight
          readOnlyInput={isReadOnlyThread}
          title={thread.title}
          kind={thread.kind}
          participants={thread.participantNames}
          messages={messages}
          hasMoreBefore={hasMoreBefore}
          onLoadMore={onLoadMore}
          onSend={isReadOnlyThread ? undefined : onSend}
          readOnlyHint={isReadOnlyThread ? readOnlyHint : undefined}
          rightSideName={rightSideName}
          mentionCandidates={mentionCandidates}
          memberStates={memberStates}
        />
      )}
    </div>
  );
}
