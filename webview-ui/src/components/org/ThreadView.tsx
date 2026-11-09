/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 窗口详情（FR-3.3）：点开某个 Thread 后显示它的历史消息。
 *
 * 为什么先放在侧栏内联而不是主区域：
 * 主区域当前承载「人与主智能体的对话」，贸然替换会打断用户正在进行的会话。
 * 侧栏内联是低风险的第一步；等 P6 有了多窗口切换器再迁到主区域。
 */

import { useEffect, useState } from 'react';
import type { ThreadMessagePayload } from '../../protocol.js';

export interface ThreadViewProps {
  /** 窗口标题（如 "Alpha ↔ Agent-1"） */
  readonly title: string;
  readonly messages: readonly ThreadMessagePayload[];
  readonly onClose?: () => void;
  /** 线程形态（AC-3.1.2：群聊才显示成员条） */
  readonly kind?: 'user-agent' | 'agent-agent' | 'group';
  /** 参与者名（群聊时渲染成成员条） */
  readonly participants?: readonly string[];
  /** v2.2.1 · 更早的历史是否还有（FR-8.2 R4 按需加载） */
  readonly hasMoreBefore?: boolean;
  /** v2.2.1 · 点击「加载更早」 */
  readonly onLoadMore?: () => void;
  /**
   * v2.3.8 · 可发言（人↔成员 / 群聊）。
   *
   * agent-agent 窗口仍保持只读：那是智能体之间的对话记录，
   * 用户不应以第一人称插话。
   */
  readonly onSend?: (text: string) => void;
  /** v2.3.8 · 在主编辑区打开（而非侧栏内联） */
  readonly onOpenInMain?: () => void;
  /** v2.3.12 · 主区域有外层标题栏时隐藏自带 header（避免两套标题） */
  readonly hideHeader?: boolean;
  /**
   * v2.3.13 · @ 补全候选（对齐 07-prototype 的 pickerItems：线程参与者去掉自己）。
   * 为空时不显示 @ 提示，也不拦截键盘。
   */
  readonly mentionCandidates?: readonly string[];
  /**
   * v2.3.13 · 成员状态（群聊成员条的状态点，对齐原型的 `.dot work/think/pause`）。
   * 我们只有 active/pending 两态，其余按 idle 处理。
   */
  readonly memberStates?: Readonly<Record<string, 'active' | 'pending'>>;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 渲染正文并把 `@xxx` 高亮（AC-4.1.2）。
 *
 * 为什么用正则而不是设计器：@ 提及是纯文本约定，
 * 后端存的就是带 @ 的原文，前端不该再维护第二套结构。
 */
function renderWithMentions(text: string): React.ReactNode {
  const parts = text.split(/(@[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*)/g);
  return parts.map((p, i) =>
    p.startsWith('@') ? (
      <span
        key={i}
        style={{
          color: 'var(--vscode-textLink-foreground, #3794ff)',
          fontWeight: 600,
          // 只靠颜色 + 字重区分，不做底色（深色主题下底色 + 同色字会看不清）
          padding: '0 1px',
          borderRadius: 2,
        }}
      >
        {p}
      </span>
    ) : (
      <TextFragment key={i} text={p} />
    ),
  );
}

/** @ 高亮时正文要保持原样式，拆出来避免内联 style 污染 */
function TextFragment({ text }: { text: string }): JSX.Element {
  return <>{text}</>;
}

export function ThreadView({
  title, messages, onClose, kind, participants, hasMoreBefore, onLoadMore, onSend, onOpenInMain, hideHeader,
  mentionCandidates, memberStates,
}: ThreadViewProps): JSX.Element {
  const [draft, setDraft] = useState('');
  /** v2.3.13 · @ 补全：记录 `@` 在草稿中的位置与已输入前缀 */
  const [picker, setPicker] = useState<{ at: number; query: string } | null>(null);
  const [pickerIdx, setPickerIdx] = useState(0);

  const candidates = (mentionCandidates ?? []).filter((n) => n && n !== '我');
  const filtered = picker
    ? candidates.filter((n) => n.toLowerCase().includes(picker.query.toLowerCase()))
    : [];

  const pick = (name: string): void => {
    if (!picker) return;
    const next = `${draft.slice(0, picker.at)}@${name} ${draft.slice(picker.at + 1 + picker.query.length)}`;
    setDraft(next);
    setPicker(null);
    setPickerIdx(0);
  };

  const onDraftChange = (value: string, caret: number): void => {
    setDraft(value);
    if (candidates.length === 0) return;
    const before = value.slice(0, caret);
    const at = before.lastIndexOf('@');
    if (at < 0) { setPicker(null); return; }
    // @ 之后不能有空白（否则视为普通文本）
    const query = before.slice(at + 1);
    if (/\s/.test(query)) { setPicker(null); return; }
    setPicker({ at, query });
    setPickerIdx(0);
  };

  // v2.3.9 · 切窗口时清空草稿，避免“在 A 写的字被发到 B”
  useEffect(() => { setDraft(''); }, [title]);
  const submit = () => {
    const text = draft.trim();
    if (!text || !onSend) return;
    onSend(text);
    setDraft('');
  };
  return (
    <div
      style={{
        borderTop: '1px solid var(--vscode-panel-border, rgba(128,128,128,.25))',
        marginTop: 4,
      }}
    >
      {!hideHeader && (
      <div className="session-drawer__header">
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={title}>
          {title}
        </span>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭窗口详情"
            style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: 'inherit', opacity: 0.6, fontSize: 12 }}
          >
            ×
          </button>
        )}
      </div>
      )}

      {!hideHeader && onOpenInMain && (
        <div style={{ padding: '2px 10px 4px' }}>
          <button
            type="button"
            onClick={onOpenInMain}
            style={{
              fontSize: 10, padding: '1px 6px', cursor: 'pointer',
              background: 'transparent', borderRadius: 3,
              border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
              color: 'inherit', opacity: 0.7,
            }}
          >
            在主区域打开
          </button>
        </div>
      )}

      {/* v2.2.1 · 更早的历史按需加载（FR-8.2 R4）；不自动拉，避免打断阅读位置 */}
      {hasMoreBefore && onLoadMore && (
        <div style={{ padding: '4px 10px' }}>
          <button
            type="button"
            onClick={onLoadMore}
            style={{
              width: '100%',
              fontSize: 10,
              padding: '2px 0',
              cursor: 'pointer',
              background: 'transparent',
              border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
              borderRadius: 3,
              color: 'inherit',
              opacity: 0.75,
            }}
          >
            加载更早的消息
          </button>
        </div>
      )}

      {/* AC-3.1.2：群聊才显示成员条（两个人不需要） */}
      {kind === 'group' && participants && participants.length > 0 && (
        <div
          role="list"
          aria-label="群成员"
          style={{
            display: 'flex', flexWrap: 'wrap', gap: 4,
            padding: '0 8px 6px', fontSize: 10,
          }}
        >
          {participants.map((p) => {
            // v2.3.13 · 状态点：active=工作、pending=待审批、其余=空闲
            const st = memberStates?.[p];
            const dot = st === 'active'
              ? 'var(--vscode-testing-iconPassed, #3fb950)'
              : st === 'pending'
                ? 'transparent'
                : 'transparent';
            return (
              <span
                key={p}
                role="listitem"
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 4,
                  padding: '1px 6px', borderRadius: 8,
                  border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
                  opacity: 0.85,
                }}
              >
                <span
                  aria-hidden
                  style={{
                    width: 6, height: 6, borderRadius: 999, flexShrink: 0,
                    background: dot,
                    border: st === 'pending'
                      ? '1px dashed var(--vscode-editorWarning-foreground, #d29922)'
                      : st === 'active' ? 'none' : '1px solid var(--vscode-descriptionForeground, #888)',
                  }}
                />
                {p}
              </span>
            );
          })}
          <span style={{ marginLeft: 'auto', opacity: 0.45 }}>{participants.length} 人</span>
        </div>
      )}

      {/* AC-2.4.3：子智能体窗口只读，入口就是这行说明 */}
      <div
        style={{
          fontSize: 9, opacity: 0.45, padding: '0 8px 4px',
          display: 'flex', alignItems: 'center', gap: 4,
        }}
        title="这个窗口是智能体之间的对话记录"
      >
        <span aria-hidden>🔒</span>
        {onSend
          ? '运行中的智能体将在下一轮看到你的消息 · 被 @ 的成员必须回复（最迟下一轮）· 输入 @ 可补全'
          : '智能体间对话 · 只读（要与团队沟通，请用主对话或成员窗口）'}
      </div>

      <div style={{ maxHeight: 260, overflowY: 'auto', padding: '4px 8px 8px' }}>
        {messages.length === 0 && (
          <div style={{ fontSize: 10, opacity: 0.5, padding: '6px 0' }}>这个窗口还没有消息。</div>
        )}
        {messages.map((m) => (
          <div key={m.messageId} style={{ marginBottom: 6 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 5, fontSize: 10, opacity: 0.6 }}>
              <span style={{ fontWeight: 600 }}>{m.senderName}</span>
              <span style={{ marginLeft: 'auto' }}>{hhmm(m.ts)}</span>
            </div>
            <div
              style={{
                fontSize: 11,
                lineHeight: 1.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                paddingLeft: 2,
              }}
            >
              {renderWithMentions(m.text)}
            </div>
          </div>
        ))}
      </div>

      {/* v2.3.8 · 可发言窗口的输入框（人↔成员 / 群聊） */}
      {onSend && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '0 8px 8px' }}>
          {/* v2.3.13 · @ 补全（对齐 07-prototype 的 picker） */}
          {picker && filtered.length > 0 && (
            <div
              role="listbox"
              aria-label="提及成员"
              style={{
                border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
                borderRadius: 4, maxHeight: 120, overflowY: 'auto',
                background: 'var(--vscode-editorSuggestWidget-background, var(--vscode-editor-background))',
              }}
            >
              {filtered.map((name, i) => (
                <div
                  key={name}
                  role="option"
                  aria-selected={i === pickerIdx}
                  onMouseDown={(e) => { e.preventDefault(); pick(name); }}
                  style={{
                    padding: '2px 8px', fontSize: 11, cursor: 'pointer',
                    background: i === pickerIdx
                      ? 'var(--vscode-list-activeSelectionBackground, rgba(128,128,128,.25))'
                      : 'transparent',
                  }}
                >
                  @{name}
                </div>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: 4 }}>
          <textarea
            value={draft}
            onChange={(e) => onDraftChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
            onKeyDown={(e) => {
              // v2.3.13 · 补全打开时先处理方向键 / 确认 / 取消
              if (picker && filtered.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setPickerIdx((i) => (i + 1) % filtered.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setPickerIdx((i) => (i - 1 + filtered.length) % filtered.length);
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  pick(filtered[pickerIdx] ?? filtered[0]!);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setPicker(null);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                // v2.3.9 · 中文输入法选词时按 Enter 是上屏，不是发送
                if (e.nativeEvent.isComposing) return;
                e.preventDefault();
                submit();
              }
            }}
            placeholder="输入消息，Enter 发送（Shift+Enter 换行）"
            rows={2}
            style={{
              flex: 1, resize: 'vertical', fontSize: 11, padding: '4px 6px',
              color: 'inherit', background: 'var(--vscode-input-background, transparent)',
              border: '1px solid var(--vscode-input-border, rgba(128,128,128,.35))',
              borderRadius: 3,
            }}
          />
          <button
            type="button"
            onClick={submit}
            disabled={!draft.trim()}
            style={{
              fontSize: 10, padding: '0 8px', cursor: draft.trim() ? 'pointer' : 'default',
              background: 'transparent', borderRadius: 3,
              border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
              color: 'inherit', opacity: draft.trim() ? 0.85 : 0.4,
            }}
          >
            发送
          </button>
          </div>
        </div>
      )}
    </div>
  );
}
