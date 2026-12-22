/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 窗口列表（UI §7.3 / FR-3.3）。
 *
 * 「窗口」不是一个新实体，而是 **Thread 的一个视图** —— 同一组参与者
 * 永远复用同一行（`threadKey` 由参与者字典序派生）。所以这里展示的
 * 每一行都对应一条真实的 `thread_messages` 记录链。
 */

import type { ThreadSummaryPayload } from '../../protocol.js';

export interface ThreadListProps {
  readonly threads: readonly ThreadSummaryPayload[];
  /** 当前打开的窗口（高亮） */
  readonly activeKey?: string;
  readonly onSelect?: (threadKey: string) => void;
  /**
   * 每个线程的未读数（FR-8.3）。
   *
   * 由前端维护：后端不知道「谁读了什么」，只能靠前端对比 messageCount 增量。
   */
  readonly unread?: Readonly<Record<string, number>>;
  /** 只显示包含该 agent 的线程（AC-6.2.3）；undefined = 不筛选 */
  readonly filterAgent?: string;
}

const KIND_ICON: Record<ThreadSummaryPayload['kind'], string> = {
  'user-agent': '·',
  'agent-agent': '↔',
  group: '#',
};

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export function ThreadList({
  threads, activeKey, onSelect, unread, filterAgent,
}: ThreadListProps): JSX.Element | null {
  if (threads.length === 0) return null;

  const visible = filterAgent
    ? threads.filter((t) => t.participantNames.includes(filterAgent))
    : threads;

  return (
    <div>
      <div className="session-drawer__header">
        <span>窗口</span>
        {filterAgent
          ? <span className="session-drawer__count">{visible.length}/{threads.length}</span>
          : <span className="session-drawer__count">{threads.length}</span>}
      </div>
      {filterAgent && (
        <div style={{ fontSize: 9, opacity: 0.5, padding: '0 8px 4px' }}>
          仅显示含「{filterAgent}」的窗口
        </div>
      )}
      <div style={{ padding: '0 6px 6px' }}>
        {visible.length === 0 && filterAgent && (
          <div style={{ fontSize: 10, opacity: 0.5, padding: '4px 2px' }}>
            没有包含「{filterAgent}」的窗口
          </div>
        )}
        {visible.map((t) => {
          const active = t.threadKey === activeKey;
          const n = unread?.[t.threadKey] ?? 0;
          const hasUnread = n > 0 && !active;
          return (
            <button
              key={t.threadKey}
              type="button"
              onClick={() => onSelect?.(t.threadKey)}
              title={`${t.title}\n${t.lastText}`}
              style={{
                display: 'block',
                width: '100%',
                textAlign: 'left',
                border: 'none',
                borderRadius: 4,
                padding: '4px 6px',
                marginBottom: 1,
                cursor: 'pointer',
                color: 'inherit',
                fontSize: 11,
                // FR-8.3.2：未读行带左侧红条
                borderLeft: hasUnread
                  ? '2px solid var(--vscode-errorForeground, #f14c4c)'
                  : '2px solid transparent',
                background: active
                  ? 'var(--vscode-list-activeSelectionBackground, rgba(128,128,128,.25))'
                  : 'transparent',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ fontSize: 9, opacity: 0.5, flexShrink: 0 }}>
                  {KIND_ICON[t.kind]}
                </span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {t.title}
                </span>
                {/* v2.2.1 · 超过一页的历史：标“按需加载”（FR-8.1 R2），不推全量 */}
                {t.hasMore && (
                  <span
                    title={`共 ${t.messageCount} 条，打开后按需加载更早的历史`}
                    style={{ fontSize: 9, opacity: 0.45, flexShrink: 0 }}
                  >
                    …
                  </span>
                )}
                <span style={{ marginLeft: 'auto', fontSize: 9, opacity: 0.45, flexShrink: 0 }}>
                  {relativeTime(t.lastTs)}
                </span>
                {hasUnread && (
                  <span
                    aria-label={`${n} 条未读`}
                    style={{
                      fontSize: 9, fontWeight: 600, flexShrink: 0,
                      minWidth: 14, textAlign: 'center',
                      padding: '0 3px', borderRadius: 7,
                      background: 'var(--vscode-errorForeground, #f14c4c)',
                      color: '#fff',
                    }}
                  >
                    {n > 99 ? '99+' : n}
                  </span>
                )}
              </div>
              <div
                style={{
                  fontSize: 10,
                  opacity: 0.5,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  paddingLeft: 13,
                }}
              >
                {t.messageCount} 条{t.lastText ? ` · ${t.lastText}` : ''}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
