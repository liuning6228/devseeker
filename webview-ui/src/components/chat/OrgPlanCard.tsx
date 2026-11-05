/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 组织架构方案卡片（FR-2.2 / UI §7.5.1）。
 *
 * 为什么是「消息卡」而不是独立面板：
 * 用户看完方案要能**直接回消息**（"可以" / "不要前端"），
 * 独立面板会迫使他在两个地方操作，而审批本质上就是一次对话回复。
 *
 * 三态：
 * | state | 表现 |
 * |---|---|
 * | pending | 徽章「待审批」，底部按钮可用 |
 * | approved | 「✓ 已批准」（**不写数量**：子智能体创建由 Leader 执行，前端不可预知结果） |
 * | superseded | 「已被 v2 取代」置灰 |
 */

import { postToHost } from '../../vscode-api.js';
import type { OrgPlanPayload } from '../../protocol.js';

export type OrgPlanCardState = 'pending' | 'approved' | 'superseded';

export interface OrgPlanCardProps {
  readonly teamId: string;
  readonly plan: OrgPlanPayload;
  readonly state: OrgPlanCardState;
}

const CARD: React.CSSProperties = {
  border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
  borderRadius: 8,
  background: 'var(--vscode-editor-background)',
  padding: '10px 12px',
  margin: '6px 0',
  maxWidth: 560,
};

const HEAD: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  marginBottom: 8,
  fontSize: 12,
  fontWeight: 600,
};

const BADGE: React.CSSProperties = {
  marginLeft: 'auto',
  fontSize: 10,
  padding: '1px 6px',
  borderRadius: 10,
  border: '1px solid currentColor',
  opacity: 0.75,
};

const META: React.CSSProperties = {
  fontSize: 11,
  opacity: 0.65,
  marginBottom: 8,
  lineHeight: 1.5,
};

const ROW: React.CSSProperties = {
  borderTop: '1px solid var(--vscode-panel-border, rgba(128,128,128,.2))',
  padding: '6px 0',
  fontSize: 11,
  lineHeight: 1.5,
};

const ROLE: React.CSSProperties = {
  marginLeft: 6,
  fontSize: 10,
  opacity: 0.6,
};

export function OrgPlanCard({ teamId, plan, state }: OrgPlanCardProps): JSX.Element {
  const pending = state === 'pending';

  const badgeText =
    state === 'pending' ? '待审批'
      : state === 'approved' ? '✓ 已批准'
        : `已被 v${plan.version} 取代`;

  function approve(): void {
    postToHost({ type: 'team_submit_feedback', teamId, text: '可以', sessionId: '' });
  }

  return (
    <div style={{ ...CARD, opacity: state === 'superseded' ? 0.55 : 1 }}>
      <div style={HEAD}>
        <span>组织架构方案 v{plan.version}</span>
        <span style={{ ...BADGE, color: state === 'approved' ? 'var(--vscode-testing-iconPassed, #3fb950)' : undefined }}>
          {badgeText}
        </span>
      </div>

      {plan.goal && <div style={META}>目标：{plan.goal}</div>}
      <div style={META}>
        {plan.rationale}
        {plan.parallelism > 0 && ` · 并行度 ${plan.parallelism}`}
      </div>

      <div>
        {plan.members.map((m) => (
          <div key={m.name} style={ROW}>
            <div>
              <b>{m.name}</b>
              <span style={ROLE}>{m.role}</span>
            </div>
            {m.duty && <div style={{ opacity: 0.8 }}>{m.duty}</div>}
            {m.reason && (
              <div style={{ opacity: 0.55, fontSize: 10 }}>需要它的原因：{m.reason}</div>
            )}
          </div>
        ))}
      </div>

      {pending && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
          <button
            type="button"
            onClick={approve}
            style={{
              fontSize: 11,
              padding: '3px 10px',
              borderRadius: 4,
              border: '1px solid var(--vscode-button-background, #0e639c)',
              background: 'var(--vscode-button-background, #0e639c)',
              color: 'var(--vscode-button-foreground, #fff)',
              cursor: 'pointer',
            }}
          >
            开始创建
          </button>
          <span style={{ fontSize: 10, opacity: 0.55 }}>或直接回复消息调整（例如「不要前端」）</span>
        </div>
      )}
    </div>
  );
}
