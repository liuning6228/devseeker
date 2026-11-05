/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 进度面板（FR-7 / UI §7.6）。
 *
 * 只有三行：
 * ```
 * 45% · 支付通道已完成，正在联调
 * ████████░░░░░░░░░░░░░░░░
 * 更新于 14:35
 * ```
 *
 * **明确不显示**（FR-7.1）：
 * - 逐个子智能体的状态行
 * - 阶段树 / 里程碑列表
 * - 「去处理」按钮
 *
 * 因为进度是**主智能体总结**出来的，不是数据聚合。
 */

import { useState } from 'react';

export interface ProgressPanelProps {
  /** 0–100；允许回退 */
  readonly percent: number;
  /** 一句话总结（≤60 字） */
  readonly summary: string;
  /** 上次更新时间（epoch ms） */
  readonly updatedAt: number;
  /** 可折叠（Q-3 默认：可折叠，收起后留一行摘要） */
  readonly collapsible?: boolean;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const WRAP: React.CSSProperties = {
  padding: '6px 10px',
  fontSize: 11,
  borderBottom: '1px solid var(--vscode-panel-border, rgba(128,128,128,.2))',
};

const BAR_OUTER: React.CSSProperties = {
  height: 4,
  borderRadius: 2,
  background: 'var(--vscode-panel-border, rgba(128,128,128,.25))',
  overflow: 'hidden',
  margin: '4px 0 3px',
};

export function ProgressPanel({
  percent,
  summary,
  updatedAt,
  collapsible = true,
}: ProgressPanelProps): JSX.Element {
  const pct = Math.min(100, Math.max(0, Math.round(percent)));
  /** AC-7.3.1：折叠后只留一行，对话区完整可见 */
  const [folded, setFolded] = useState(false);

  if (folded) {
    return (
      <div
        style={{ ...WRAP, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}
        onClick={() => setFolded(false)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') setFolded(false); }}
        aria-label="展开进度"
        title="点击展开进度"
      >
        <span style={{ fontWeight: 600, flexShrink: 0 }}>{pct}%</span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.8 }}>
          · {summary || '尚未开始'}
        </span>
        <span style={{ marginLeft: 'auto', fontSize: 10, opacity: 0.4, flexShrink: 0 }}>展开</span>
      </div>
    );
  }

  return (
    <div style={WRAP} role="status" aria-label="团队进度">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
        <span style={{ fontWeight: 600, flexShrink: 0 }}>{pct}%</span>
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            opacity: 0.85,
          }}
          title={summary}
        >
          · {summary || '尚未开始'}
        </span>
      </div>

      <div style={BAR_OUTER}>
        <div
          style={{
            width: `${pct}%`,
            height: '100%',
            // 回退时不换色：颜色只表达「健康度」，不表达「方向」
            background: 'var(--vscode-progressBar-background, #0e70c0)',
            transition: 'width .3s ease',
          }}
        />
      </div>

      <div style={{ fontSize: 10, opacity: 0.5, display: 'flex', alignItems: 'center', gap: 6 }}>
        <span>更新于 {hhmm(updatedAt)}{!collapsible && ' · 主智能体总结'}</span>
        <button
          type="button"
          onClick={() => setFolded(true)}
          style={{
            marginLeft: 'auto', background: 'transparent', border: 'none',
            cursor: 'pointer', color: 'inherit', opacity: 0.7, fontSize: 10, padding: 0,
          }}
          aria-label="折叠进度"
          title="折叠后对话区更宽"
        >
          收起
        </button>
      </div>
    </div>
  );
}
