/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * v2.7.4 · 子代理「执行过程」面板（成员详情页）。
 *
 * 与 ProgressPanel 同构：一行头部（标题 + 摘要 + 折叠箭头），点一下收起/展开，
 * 主体是轮次 / 工具调用 / 正文片段的只读流水。数据来自 subagent_event
 * （按运行实例 agentId 归档，见 state/subagent-runs.ts）。
 */

import { useState } from 'react';
import type { SubagentRunState } from '../../state/subagent-runs.js';

export interface SubagentRunPanelProps {
  readonly run: SubagentRunState;
  /** 初始是否展开；缺省展开（成员窗口打开时先看到过程） */
  readonly defaultOpen?: boolean;
}

function fmtMs(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

const HEAD: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 10px',
  cursor: 'pointer',
  userSelect: 'none',
  borderBottom: '1px solid var(--vscode-panel-border, rgba(128,128,128,.2))',
  background: 'var(--vscode-sideBar-background, transparent)',
  flexShrink: 0,
};

const BODY: React.CSSProperties = {
  maxHeight: 240,
  overflow: 'auto',
  padding: '6px 10px',
  borderBottom: '1px solid var(--vscode-panel-border, rgba(128,128,128,.2))',
  fontSize: 11,
  flexShrink: 0,
};

const STEP_ROW: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '1px 0',
  fontFamily: 'var(--vscode-editor-font-family, monospace)',
};

export function SubagentRunPanel({ run, defaultOpen = true }: SubagentRunPanelProps): JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  const ended = run.ended;
  const status = ended
    ? (ended.ok ? (ended.partial ? '部分完成' : '已完成') : '执行失败')
    : '运行中';
  const statusColor = ended
    ? (ended.ok ? 'var(--vscode-testing-iconPassed, #3fb950)' : 'var(--vscode-errorForeground, #f14c4c)')
    : 'var(--vscode-charts-blue, #3794ff)';
  const duration = fmtMs(ended?.durationMs ?? (ended ? undefined : Date.now() - run.startedAt));
  const meta = [
    run.maxTurns ? `第 ${run.turns}/${run.maxTurns} 轮` : `第 ${run.turns} 轮`,
    `${run.toolCalls} 次工具`,
    ...(duration ? [`用时 ${duration}`] : []),
    status,
  ].join(' · ');

  return (
    <div role="region" aria-label="子代理执行过程">
      <div
        style={HEAD}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        title={open ? '收起执行过程' : '展开执行过程'}
      >
        <span style={{ fontSize: 10, opacity: 0.6, transform: open ? 'none' : 'rotate(-90deg)' }}>▼</span>
        <span style={{ fontSize: 12, fontWeight: 600 }}>执行过程</span>
        <span
          style={{
            fontSize: 10,
            opacity: 0.7,
            flex: 1,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {meta}
        </span>
        <span style={{ width: 6, height: 6, borderRadius: 999, background: statusColor, flexShrink: 0 }} />
      </div>
      {open && (
        <div style={BODY}>
          {run.steps.length === 0 && (
            <div style={{ opacity: 0.55 }}>暂无执行记录（事件可能尚未到达）</div>
          )}
          {run.steps.map((s, i) => {
            if (s.kind === 'turn') {
              return (
                <div
                  key={`t-${i}`}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 6,
                    fontSize: 10, opacity: 0.55, margin: '5px 0 1px',
                  }}
                >
                  第 {s.turn} 轮
                  <span style={{ flex: 1, height: 1, background: 'var(--vscode-panel-border, rgba(128,128,128,.25))' }} />
                </div>
              );
            }
            if (s.kind === 'tool') {
              const mark = s.ok === undefined ? '…' : s.ok ? '✓' : '✗';
              const color = s.ok === undefined
                ? 'var(--vscode-descriptionForeground, #888)'
                : s.ok
                  ? 'var(--vscode-testing-iconPassed, #3fb950)'
                  : 'var(--vscode-errorForeground, #f14c4c)';
              return (
                <div key={`k-${s.toolId}-${i}`} style={STEP_ROW}>
                  <span style={{ color, width: 10, flexShrink: 0 }}>{mark}</span>
                  <span style={{ minWidth: 96 }}>{s.name}</span>
                  <span style={{ opacity: 0.5, fontSize: 10 }}>{fmtMs(s.durationMs)}</span>
                </div>
              );
            }
            return (
              <div
                key={`x-${i}`}
                style={{
                  whiteSpace: 'pre-wrap',
                  opacity: 0.7,
                  borderLeft: '2px solid var(--vscode-panel-border, rgba(128,128,128,.25))',
                  paddingLeft: 8,
                  margin: '2px 0 4px',
                }}
              >
                {s.text}
              </div>
            );
          })}
          {ended && ended.summary && (
            <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed var(--vscode-panel-border, rgba(128,128,128,.25))', opacity: 0.8 }}>
              <strong>{status}</strong>：{ended.summary}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
