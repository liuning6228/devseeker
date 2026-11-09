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
  readonly memberStates?: Readonly<Record<string, 'active' | 'pending'>>;
  /** v2.3.14 · 运行中 → 标题栏提供「中断」（原型 renderMain 的 ⏸ 打断）；Composer 被隐藏时唯一入口 */
  readonly isRunning?: boolean;
  readonly onAbort?: () => void;
}

export function ThreadPane({
  thread, view, onViewChange, messages, hasMoreBefore, onLoadMore, onSend, onClose,
  timelineItems, onExport, mentionCandidates, memberStates, isRunning, onAbort,
}: ThreadPaneProps): JSX.Element {
  const isAgentOnly = thread.kind === 'agent-agent';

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
          {isRunning && onAbort && (
            <button
              type="button"
              onClick={onAbort}
              title="中止本轮（工具执行中会等当前工具结束）"
              style={{
                fontSize: 10, padding: '1px 6px', cursor: 'pointer', background: 'transparent',
                border: '1px solid var(--vscode-errorForeground, #f14c4c)',
                borderRadius: 4, color: 'var(--vscode-errorForeground, #f14c4c)',
              }}
            >
              ⏸ 中断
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
          readOnlyInput={isAgentOnly}
          title={thread.title}
          kind={thread.kind}
          participants={thread.participantNames}
          messages={messages}
          hasMoreBefore={hasMoreBefore}
          onLoadMore={onLoadMore}
          onSend={isAgentOnly ? undefined : onSend}
          mentionCandidates={mentionCandidates}
          memberStates={memberStates}
        />
      )}
    </div>
  );
}
