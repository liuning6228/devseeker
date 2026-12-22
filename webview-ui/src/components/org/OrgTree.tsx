/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 组织架构树（UI §7.2，FR-6.2）。
 *
 * 三级缩进（**不用竖线**，避免与待审批虚影的虚线边框冲突）：
 * ```
 * ▼ 团队 Alpha          执行中     ← 0px
 *      Alpha  主智能体            ← 16px，600 字重
 *        Agent-1  后端实现        ← 30px
 *        Agent-2  质量验证  (待创建) ← 30px，虚线边框
 * ```
 *
 * 折叠规则：
 * - 点三角：折叠/展开，**不切换团队**；
 * - 点团队名：折叠/展开（与三角一致，避免误以为是切团队）；
 * - 折叠后只留团队行。
 */

import { Fragment, useState } from 'react';
import type { TeamSnapshotPayload } from '../../protocol.js';

export interface OrgTreeProps {
  readonly teams: readonly TeamSnapshotPayload[];
  /** 当前对话中的团队（高亮） */
  readonly currentTeamId?: string;
  /** 新建团队回调（空态与列表底部都有入口） */
  readonly onCreate?: (name: string) => void;
  /** 「开始组建」回调（仅 requirement 阶段可见） */
  readonly onStartPlanning?: (teamId: string) => void;
  /** 导出协作记录（FR-9.3） */
  readonly onExport?: () => void;
  /**
   * v2.2.0 · 删除团队（FR-13）。
   *
   * 不弹二次确认对话框（Webview 内模态成本高且易误触），而是在团队行放一个
   * 小号 ×：单击即发请求，宿主在执行中会拒绝并把原因回推成提示。
   * 删除是**不可逆**的（会连带清线程），所以按钮只在鼠标悬停时显现。
   */
  readonly onDeleteTeam?: (teamId: string) => void;
  /** 点 agent 节点筛选线程（AC-6.2.3）；传 null 解除筛选 */
  readonly onSelectAgent?: (agentName: string | null) => void;
  /**
   * v2.3.8 · 打开「人 ↔ 该成员」的对话窗口。
   *
   * 设计 §4.1 有 `user--<agentId>` 线程，但此前没有入口。
   */
  readonly onOpenAgentChat?: (agentId: string, agentName: string) => void;
  /**
   * v2.3.12 · 点团队名 = 切换当前团队并打开它的主窗口（对齐 07-prototype 的 data-team）。
   * 三角仍然是折叠/展开，两者语义分开。
   */
  readonly onSelectTeam?: (teamId: string, leaderId: string, teamName: string) => void;
  /** v2.8.8 · 打开团队评审群（主 agent + 全部子 agent，只读） */
  readonly onOpenReviewGroup?: (teamId: string) => void;
  /** 当前筛选的 agent（高亮） */
  readonly selectedAgent?: string;
}

const PHASE_LABEL: Record<TeamSnapshotPayload['phase'], string> = {
  requirement: '需求沟通',
  planning: '待审批方案',
  executing: '执行中',
};

const PHASE_COLOR: Record<TeamSnapshotPayload['phase'], string> = {
  requirement: 'var(--vscode-descriptionForeground, #888)',
  planning: 'var(--vscode-editorWarning-foreground, #d29922)',
  executing: 'var(--vscode-testing-iconPassed, #3fb950)',
};

export function OrgTree({
  teams, currentTeamId, onCreate, onStartPlanning, onExport, onSelectAgent, selectedAgent, onDeleteTeam,
  onOpenAgentChat,
  onSelectTeam,
  onOpenReviewGroup,
}: OrgTreeProps): JSX.Element {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  /** v2.2.0 · 鼠标悬停中的团队（决定 × 是否显示） */
  const [hoverTeam, setHoverTeam] = useState<string | null>(null);
  /** 新建团队的输入态 */
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState('');

  const toggle = (teamId: string) =>
    setCollapsed((prev) => ({ ...prev, [teamId]: !prev[teamId] }));

  const submitCreate = () => {
    const name = draftName.trim();
    if (!name) return;
    onCreate?.(name);
    setDraftName('');
    setCreating(false);
  };

  /** 新建入口（空态与底部共用） */
  const createEntry = (
    <>
      {!creating ? (
        <button
          type="button"
          onClick={() => setCreating(true)}
          style={{
            fontSize: 11, padding: '3px 8px', borderRadius: 4, cursor: 'pointer',
            border: '1px dashed var(--vscode-panel-border, rgba(128,128,128,.4))',
            background: 'transparent', color: 'inherit', opacity: 0.8,
          }}
        >
          ＋ 新建团队
        </button>
      ) : (
        <div style={{ display: 'flex', gap: 4 }}>
          <input
            autoFocus
            value={draftName}
            placeholder="团队名，如 Alpha"
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitCreate();
              if (e.key === 'Escape') { setCreating(false); setDraftName(''); }
            }}
            style={{
              flex: 1, fontSize: 11, padding: '2px 6px', borderRadius: 4,
              border: '1px solid var(--vscode-input-border, rgba(128,128,128,.5))',
              background: 'var(--vscode-input-background, transparent)', color: 'inherit',
            }}
          />
          <button
            type="button"
            onClick={submitCreate}
            style={{ fontSize: 11, padding: '2px 8px', borderRadius: 4, cursor: 'pointer' }}
          >
            创建
          </button>
        </div>
      )}
    </>
  );

  if (teams.length === 0) {
    return (
      <div style={{ padding: '10px 10px', fontSize: 11, opacity: 0.6, lineHeight: 1.6 }}>
        还没有团队。<br />
        先创建一个，然后告诉主智能体你的目标。
        <div style={{ marginTop: 8, opacity: 1 }}>{createEntry}</div>
      </div>
    );
  }

  return (
    <div role="tree" aria-label="组织架构" style={{ padding: '2px 6px 8px' }}>
      {teams.map((t) => {
        const open = !collapsed[t.teamId];
        const isCurrent = t.teamId === currentTeamId;
        const overLimit = t.memberIds.length > t.maxSubAgents;

        return (
          <div key={t.teamId} role="treeitem" aria-expanded={open}>
            {/* 团队行 */}
            <div
              onMouseEnter={() => setHoverTeam(t.teamId)}
              onMouseLeave={() => setHoverTeam((cur) => (cur === t.teamId ? null : cur))}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11,
                fontWeight: 600,
                padding: '3px 2px',
                opacity: isCurrent ? 1 : 0.85,
              }}
            >
              <span
                role="button"
                tabIndex={0}
                aria-label={open ? '折叠' : '展开'}
                onClick={() => toggle(t.teamId)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') toggle(t.teamId); }}
                style={{ cursor: 'pointer', width: 10, flexShrink: 0, fontSize: 9, opacity: 0.7 }}
              >
                {open ? '▼' : '▶'}
              </span>
              <span
                onClick={(e) => {
                  e.stopPropagation();
                  // v2.3.12 · 原型：点团队名切团队 + 打开主窗口；点三角才是折叠
                  if (onSelectTeam) onSelectTeam(t.teamId, t.leaderId, t.name);
                  else toggle(t.teamId);
                }}
                title={onSelectTeam ? '切换到该团队并打开主窗口' : '折叠/展开'}
                style={{ cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                团队 {t.name}
              </span>
              {isCurrent && (
                <span style={{ fontSize: 9, opacity: 0.5, flexShrink: 0 }}>当前</span>
              )}
              <span style={{ marginLeft: 'auto', fontSize: 10, opacity: 0.6, flexShrink: 0, color: PHASE_COLOR[t.phase] }}>
                {PHASE_LABEL[t.phase]}
              </span>
              {onDeleteTeam && hoverTeam === t.teamId && (
                <span
                  role="button"
                  tabIndex={0}
                  aria-label={`删除团队 ${t.name}`}
                  title="删除团队（连带清除该团队的窗口与进度）"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteTeam(t.teamId);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.stopPropagation();
                      onDeleteTeam(t.teamId);
                    }
                  }}
                  style={{
                    cursor: 'pointer',
                    flexShrink: 0,
                    width: 14,
                    textAlign: 'center',
                    fontSize: 11,
                    opacity: 0.6,
                    color: 'var(--vscode-errorForeground, #f14c4c)',
                  }}
                >
                  ×
                </span>
              )}
            </div>

            {open && (
              <>
                {/* 主智能体：名称 = 团队名（FR-2.8） */}
                <div
                  onClick={() => {
                    // v2.4.1 · 主智能体 = 主对话：点它回主对话，并清掉成员筛选，
                    // 否则筛选残留会让侧栏看起来“东西都不见了”
                    if (onOpenAgentChat) {
                      onSelectAgent?.(null);
                      onOpenAgentChat(t.leaderId, t.name);
                    } else {
                      onSelectAgent?.(selectedAgent === t.name ? null : t.name);
                    }
                  }}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 5,
                    padding: '2px 0 2px 16px', fontSize: 11, fontWeight: 600,
                    cursor: onSelectAgent ? 'pointer' : 'default',
                    borderRadius: 4,
                    background: selectedAgent === t.name
                      ? 'var(--vscode-list-activeSelectionBackground, rgba(128,128,128,.25))'
                      : 'transparent',
                  }}
                  title={`${t.name}（主智能体）${onOpenAgentChat ? ' · 点击回主对话' : ''}`}
                >
                  <span style={{ width: 5, height: 5, borderRadius: 3, background: PHASE_COLOR[t.phase], flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.name}
                  </span>
                  <span style={{ fontSize: 9, opacity: 0.55, flexShrink: 0 }}>主智能体</span>
                </div>

                {/* 子智能体 */}
                {(t.members ?? []).map((m) => (
                  <Fragment key={m.id}>
                  <div
                    onClick={() => {
                      // 待审批成员只筛选列表（不参与调度，也没有可打开的会话）
                      onSelectAgent?.(selectedAgent === m.name ? null : m.name);
                      if (m.state === 'pending') return;
                      // v2.3.12 · 原型：点成员 = 主区域切到「我 ↔ 该成员」会话
                      if (onOpenAgentChat) onOpenAgentChat(m.id, m.name);
                    }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 5,
                      paddingLeft: 30, fontSize: 11,
                      cursor: onSelectAgent ? 'pointer' : 'default',
                      ...(selectedAgent === m.name
                        ? { background: 'var(--vscode-list-activeSelectionBackground, rgba(128,128,128,.25))', borderRadius: 4 }
                        : {}),
                      ...(m.state === 'pending'
                        ? { border: '1px dashed var(--vscode-panel-border, rgba(128,128,128,.4))', borderRadius: 4, opacity: 0.65, margin: '1px 0 1px 30px', padding: '1px 5px' }
                        : { padding: '1px 0 1px 30px' }),
                    }}
                    title={`${m.name} · ${m.role}${m.state === 'pending' ? ' ·  待创建（不参与调度）' : m.state === 'paused' ? ' · 已暂停（切回团队可继续）' : (onOpenAgentChat ? ' · 点击查看主智能体与它的对话（只读）' : '')}`}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {m.name}
                    </span>
                    <span style={{ fontSize: 9, opacity: 0.55, flexShrink: 0 }}>{m.role}</span>
                    {m.state === 'pending' && (
                      <span style={{ fontSize: 9, opacity: 0.5, flexShrink: 0 }}>待创建</span>
                    )}
                    {/* v2.6 · FR-1.4 R2：切到专家模式后成员暂停，切回团队恢复 */}
                    {m.state === 'paused' && (
                      <span style={{ fontSize: 9, opacity: 0.6, flexShrink: 0 }}>已暂停</span>
                    )}
                    <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    {/* v2.8.8 · 写作用域由主智能体（Leader）设置，这里只展示 */}
                    {m.state !== 'pending' && (
                      <span
                        title={m.scope && m.scope.length > 0
                          ? `可写：${m.scope.join('、')}（由主智能体设置）`
                          : '只读（主智能体可通过 set_member_scope 分配写作用域）'}
                        style={{
                          fontSize: 9,
                          opacity: m.scope && m.scope.length > 0 ? 0.9 : 0.5,
                          border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
                          borderRadius: 3, padding: '0 4px',
                        }}
                      >
                        {m.scope && m.scope.length > 0 ? `可写 ${m.scope.length}` : '只读'}
                      </span>
                    )}
                    {/* v2.8.8 · 查看主↔成员对话记录（只读） */}
                    {onOpenAgentChat && m.state !== 'pending' && (
                      <span
                        role="button"
                        tabIndex={0}
                        aria-label={`查看主智能体与 ${m.name} 的对话记录`}
                        title={`查看主智能体与 ${m.name} 的对话（只读）`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenAgentChat(m.id, m.name);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.stopPropagation();
                            onOpenAgentChat(m.id, m.name);
                          }
                        }}
                        style={{
                          flexShrink: 0, cursor: 'pointer',
                          fontSize: 9, opacity: 0.55,
                          border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.35))',
                          borderRadius: 3, padding: '0 4px',
                        }}
                      >
                        记录
                      </span>
                    )}
                    </span>
                  </div>
                  </Fragment>
                ))}

                {/* v2.8.8 · 团队评审群（固定节点，用户只读旁观） */}
                {t.phase === 'executing' && onOpenReviewGroup && (
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenReviewGroup(t.teamId)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onOpenReviewGroup(t.teamId);
                      }
                    }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 5,
                      padding: '1px 0 1px 30px', fontSize: 11, cursor: 'pointer',
                      borderRadius: 4,
                    }}
                    title="团队评审群：主智能体 + 全部子智能体（只读旁观）"
                  >
                    <span aria-hidden style={{ opacity: 0.65, flexShrink: 0 }}>#</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      团队评审
                    </span>
                    <span style={{ fontSize: 9, opacity: 0.5, flexShrink: 0 }}>群聊 · 只读</span>
                  </div>
                )}

                {/* 只有 id 没有详情时的降级显示 */}
                {(!t.members || t.members.length === 0) && t.memberIds.length > 0 && (
                  <div style={{ paddingLeft: 30, fontSize: 10, opacity: 0.5 }}>
                    已创建 {t.memberIds.length} 个子智能体
                  </div>
                )}

                {overLimit && (
                  <div style={{ paddingLeft: 30, fontSize: 10, color: 'var(--vscode-editorWarning-foreground, #d29922)' }}>
                    已超上限（{t.memberIds.length}/{t.maxSubAgents}），建议在设置→协作中调整
                  </div>
                )}

                {/* 需求沟通阶段的唯一入口（FR-2.1） */}
                {t.phase === 'requirement' && onStartPlanning && (
                  <div style={{ paddingLeft: 16, marginTop: 4 }}>
                    <button
                      type="button"
                      onClick={() => onStartPlanning(t.teamId)}
                      title="让主智能体输出组织架构方案"
                      style={{
                        fontSize: 10, padding: '2px 8px', borderRadius: 4, cursor: 'pointer',
                        border: '1px solid var(--vscode-button-background, #0e639c)',
                        background: 'var(--vscode-button-background, #0e639c)',
                        color: 'var(--vscode-button-foreground, #fff)',
                      }}
                    >
                      开始组建
                    </button>
                    <span style={{ fontSize: 9, opacity: 0.5, marginLeft: 6 }}>
                      主智能体会先输出方案供你审批
                    </span>
                  </div>
                )}

                {t.phase === 'planning' && (
                  <div style={{ paddingLeft: 16, marginTop: 4, fontSize: 10, opacity: 0.6 }}>
                    方案待审批 — 点上方卡片的「开始创建」，或在对话里回「可以」
                  </div>
                )}
              </>
            )}
          </div>
        );
      })}
      {/* 列表底部：新建团队 + 导出 */}
      <div style={{ padding: '6px 2px 0', display: 'flex', gap: 6, alignItems: 'center' }}>
        {createEntry}
        {onExport && (
          <button
            type="button"
            onClick={onExport}
            title="把全部窗口导出为 JSONL（可用 less/grep 直接读）"
            style={{
              fontSize: 10, padding: '3px 8px', borderRadius: 4, cursor: 'pointer',
              border: '1px solid var(--vscode-panel-border, rgba(128,128,128,.4))',
              background: 'transparent', color: 'inherit', opacity: 0.75,
            }}
          >
            导出记录
          </button>
        )}
      </div>
    </div>
  );
}
