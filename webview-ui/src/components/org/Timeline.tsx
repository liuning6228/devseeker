/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 双泳道时间线（UI §7.8 / FR-8）。
 *
 * ## 两条泳道
 *
 * | 泳道 | 内容 | 回答的问题 |
 * |---|---|---|
 * | `work` | 阶段迁移 / 计划变更 / 裁决 / 阻塞 | 「系统做了什么决定」 |
 * | `chat` | agent 之间的消息 | 「大家说了什么」 |
 *
 * 两条泳道**按时间交错**排列，而不是左右分栏 ——
 * 因为用户真正想知道的是「在说这句话的时候，工作到了哪一步」。
 * 分栏会让人左右来回看，交错才是因果顺序。
 *
 * ## 因果链
 *
 * 如果一条 `work` 项的 `detail` 里带 `← msg-xxx`，说明它由那条消息触发。
 * 这是 BR-6「计划变更必须可追溯到触发它的消息」的最小呈现。
 */

export interface TimelineItem {
  readonly id: string;
  readonly lane: 'work' | 'chat';
  readonly ts: number;
  /** 主标题（如「进入执行阶段」/「Alpha：接口契约确认」） */
  readonly title: string;
  /** 副标题（如「← msg-abc123」/「方案 v2」） */
  readonly detail?: string;
}

export interface TimelineProps {
  readonly items: readonly TimelineItem[];
  /** 最多显示多少条（默认全部） */
  readonly limit?: number;
}

function hhmmss(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const LANE_COLOR: Record<TimelineItem['lane'], string> = {
  work: 'var(--vscode-progressBar-background, #0e70c0)',
  chat: 'var(--vscode-descriptionForeground, #888)',
};

const LANE_LABEL: Record<TimelineItem['lane'], string> = {
  work: '工作',
  chat: '对话',
};

export function Timeline({ items, limit }: TimelineProps): JSX.Element {
  const shown = limit && items.length > limit ? items.slice(-limit) : items;

  if (shown.length === 0) {
    return (
      <div style={{ padding: '10px 8px', fontSize: 10, opacity: 0.5, lineHeight: 1.6 }}>
        还没有可追溯的记录。<br />
        进入团队执行阶段后，这里会按时间显示「做了什么决定」与「说了什么」。
      </div>
    );
  }

  return (
    <div role="list" aria-label="时间线" style={{ padding: '4px 8px 8px' }}>
      {shown.map((item, i) => (
        <div
          key={item.id}
          role="listitem"
          style={{
            display: 'flex',
            gap: 6,
            position: 'relative',
            paddingBottom: i === shown.length - 1 ? 0 : 8,
          }}
        >
          {/* 竖线 + 圆点 */}
          <div style={{ width: 8, flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                marginTop: 3,
                flexShrink: 0,
                background: item.lane === 'work' ? LANE_COLOR.work : 'transparent',
                border: `1px solid ${LANE_COLOR[item.lane]}`,
              }}
            />
            {i !== shown.length - 1 && (
              <span style={{ flex: 1, width: 1, background: 'var(--vscode-panel-border, rgba(128,128,128,.25))', marginTop: 2 }} />
            )}
          </div>

          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 4 }}>
              <span style={{ fontSize: 10, opacity: 0.45, flexShrink: 0 }}>{LANE_LABEL[item.lane]}</span>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: item.lane === 'work' ? 600 : 400,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={item.title}
              >
                {item.title}
              </span>
              <span style={{ marginLeft: 'auto', fontSize: 9, opacity: 0.4, flexShrink: 0 }}>
                {hhmmss(item.ts)}
              </span>
            </div>
            {item.detail && (
              <div
                style={{
                  fontSize: 10,
                  opacity: 0.55,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={item.detail}
              >
                {item.detail}
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
