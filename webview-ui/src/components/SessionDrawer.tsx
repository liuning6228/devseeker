import { useEffect, useRef, useState, useMemo } from 'react';
import type { SessionSummary, TeamSnapshotPayload, ThreadSummaryPayload } from '../protocol';
import { OrgTree } from './org/OrgTree.js';
import { ThreadList } from './org/ThreadList.js';
import { Timeline, type TimelineItem } from './org/Timeline.js';

export interface SessionDrawerProps {
  sessions: SessionSummary[];
  currentSessionId?: string;
  onLoad: (id: string) => void;
  onDelete: (id: string) => void;
  /** Step 13: 批量删除 */
  onDeleteMultiple?: (ids: string[]) => void;
  /** Step 13: 更新标签 */
  onUpdateTags?: (sessionId: string, tags: string[]) => void;
  /** Step 13: 用于 postMessage 的类型传递 */
  postToHost?: (msg: any) => void;
  /** 团队列表（FR-13：多团队）；缺省或空则不渲染团队区 */
  teams?: readonly TeamSnapshotPayload[];
  /** 窗口列表（Thread 视图）；缺省或空则不渲染窗口区 */
  threads?: readonly ThreadSummaryPayload[];
  /** 当前打开的窗口 key */
  activeThreadKey?: string;
  /** 点选窗口（空字符串 = 关闭详情） */
  onSelectThread?: (threadKey: string) => void;
  /** 双泳道时间线条目（工作事件 × 窗口消息，已按时间合并） */
  timelineItems?: readonly TimelineItem[];
  /** 新建团队 */
  onCreateTeam?: (name: string) => void;
  /** 开始组建（requirement → planning） */
  onStartPlanning?: (teamId: string) => void;
  /** v2.2.0 · 删除团队（FR-13 多团队） */
  onDeleteTeam?: (teamId: string) => void;
  /** v2.3.8 · 打开与某个成员的对话窗口 */
  onOpenAgentChat?: (agentId: string, agentName: string) => void;
  /** v2.3.12 · 点团队名切换团队并打开其主窗口 */
  onSelectTeam?: (teamId: string, leaderId: string, teamName: string) => void;
  /** v2.8.8 · 打开团队评审群（只读） */
  onOpenReviewGroup?: (teamId: string) => void;
  /**
   * 当前协作模式（FR-6.1.2）。
   *
   * `qa` 时不渲染「组织架构」Tab——智能问答不碰工作区，
   * 展示组织结构会让人误以为它在管团队。
   */
  collabMode?: 'qa' | 'expert' | 'team';
  /** 未读数映射（FR-8.3） */
  threadUnread?: Readonly<Record<string, number>>;
  /**
   * v2.1.9 · Leader 邮箱待处理消息数（FR-8.3：侧栏可见、不弹窗）。
   *
   * 场景：Leader 空闲时子代理的请示会堆在信箱里，要等下一次任务第 1 轮才被消费。
   * 不做 Toast / 声音 / 闪烁（FR-8.3 R5），只给一个可点击的数字。
   */
  leaderPending?: number;
  /** 导出协作记录（FR-9.3） */
  onExportCollab?: () => void;
  /**
   * v2.7.5 · 其它会话里仍在执行的团队。
   *
   * 团队按会话归属：窗口重载后第一条消息会新建会话，旧团队在侧栏“消失”。
   * 当前会话没有团队时，用它给一条「切回」提示（数据其实还在，不是丢失）。
   */
  otherExecutingTeams?: readonly {
    teamId: string;
    name: string;
    sessionId: string;
    sessionTitle?: string;
  }[];
}

export function SessionDrawer({
  sessions,
  teams,
  threads,
  activeThreadKey,
  onSelectThread,
  timelineItems,
  onCreateTeam,
  onStartPlanning,
  onDeleteTeam,
  onOpenAgentChat,
  onSelectTeam,
  onOpenReviewGroup,
  collabMode,
  leaderPending,
  threadUnread,
  onExportCollab,
  otherExecutingTeams,
  currentSessionId,
  onLoad,
  onDelete,
  onDeleteMultiple,
  postToHost,
}: SessionDrawerProps): JSX.Element | null {
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'date' | 'title' | 'count'>('date');
  // Step 13: 批量选择
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Step 13: 删除确认
  const [deleteConfirmIds, setDeleteConfirmIds] = useState<string[] | null>(null);
  /** 侧栏内部视图（FR-6.5）：默认组织架构，用户手动切历史 */
  const [tab, setTab] = useState<'org' | 'history'>('org');
  /** 点 agent 节点筛选线程（AC-6.2.3） */
  const [filterAgent, setFilterAgent] = useState<string | null>(null);
  /** qa 模式无组织架构视图（FR-6.1.2） */
  const orgTabAvailable = collabMode !== 'qa';
  const effectiveTab: 'org' | 'history' = orgTabAvailable ? tab : 'history';
  /**
   * FR-6.1 R5 / AC-6.1.4 · 团队降为专家/问答时若正停在组织架构 Tab，自动切回历史会话并播报。
   *
   * 只认「上一模式是团队」的切换：普通模式互切不应该抢走用户停留的 Tab。
   */
  const prevCollabModeRef = useRef(collabMode);
  const [tabAnnounce, setTabAnnounce] = useState('');
  useEffect(() => {
    const prev = prevCollabModeRef.current;
    prevCollabModeRef.current = collabMode;
    if (prev === 'team' && collabMode !== 'team' && tab === 'org') {
      setTab('history');
      setTabAnnounce('已切回历史会话');
    }
  }, [collabMode, tab]);

  // Step 13: 从 sessions 提取所有标签
  const allTags = useMemo(() => {
    const tagSet = new Set<string>();
    sessions.forEach((s) => s.tags?.forEach((t) => tagSet.add(t)));
    return [...tagSet].sort();
  }, [sessions]);

  const [selectedTag, setSelectedTag] = useState<string>('all');

  const filteredSessions = useMemo(() => {
    let result = sessions;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      result = result.filter((s) => s.title.toLowerCase().includes(q) || s.tags?.some((t) => t.includes(q)));
    }
    if (selectedTag !== 'all') {
      result = result.filter((s) => s.tags?.includes(selectedTag));
    }
    result.sort((a, b) => {
      if (sortBy === 'date') return b.updatedAt - a.updatedAt;
      if (sortBy === 'title') return a.title.localeCompare(b.title);
      if (sortBy === 'count') return b.messageCount - a.messageCount;
      return 0;
    });
    return result;
  }, [sessions, searchQuery, sortBy, selectedTag]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleBatchDelete = () => {
    if (selectedIds.size === 0) return;
    setDeleteConfirmIds([...selectedIds]);
  };

  const confirmBatchDelete = () => {
    if (deleteConfirmIds) {
      onDeleteMultiple?.(deleteConfirmIds);
      setSelectedIds(new Set());
      setDeleteConfirmIds(null);
    }
  };

  // 不因「无会话且无团队」而隐藏侧栏：新用户需要看到「还没有团队」的引导，
  // 否则连入口都找不到。

  return (
    <aside className="session-drawer" aria-label="Sessions">
      {/* FR-6.1 R5 · 读屏播报（视觉隐藏，仅 aria-live 可见） */}
      <div
        aria-live="assertive"
        style={{
          position: 'absolute',
          width: 1,
          height: 1,
          overflow: 'hidden',
          clip: 'rect(0 0 0 0)',
          whiteSpace: 'nowrap',
        }}
      >
        {tabAnnounce}
      </div>
      {/* 侧栏内部 Tab（FR-6.5）：默认组织架构；qa 模式隐藏组织架构（FR-6.1.2） */}
      <div
        role="tablist"
        style={{ display: 'flex', gap: 2, padding: '6px 8px 2px' }}
      >
        {(orgTabAvailable
          ? ([['org', '组织架构'], ['history', '历史会话']] as const)
          : ([['history', '历史会话']] as const)
        ).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={effectiveTab === id}
            onClick={() => setTab(id)}
            style={{
              flex: 1,
              fontSize: 11,
              padding: '3px 0',
              borderRadius: 4,
              cursor: 'pointer',
              border: '1px solid transparent',
              background: effectiveTab === id
                ? 'var(--vscode-button-secondaryBackground, rgba(128,128,128,.22))'
                : 'transparent',
              color: 'inherit',
              opacity: effectiveTab === id ? 1 : 0.6,
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {orgTabAvailable && effectiveTab === 'org'
        && (otherExecutingTeams?.length ?? 0) > 0
        && (teams?.length ?? 0) === 0 && (
        <div
          role="status"
          style={{
            margin: '4px 8px 6px', padding: '6px 8px', fontSize: 10,
            border: '1px solid var(--vscode-editorWarning-foreground, #d29922)',
            borderRadius: 4, lineHeight: 1.6,
            background: 'rgba(210,153,34,.08)',
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 2 }}>其它会话里有执行中的团队</div>
          {(otherExecutingTeams ?? []).map((t) => (
            <div key={t.teamId} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                {t.name}
                {t.sessionTitle ? ` · ${t.sessionTitle}` : ''}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                style={{ fontSize: 10, padding: '0 6px', flexShrink: 0 }}
                onClick={() => postToHost?.({ type: 'load_session', sessionId: t.sessionId })}
              >
                切回
              </button>
            </div>
          ))}
        </div>
      )}
      {orgTabAvailable && effectiveTab === 'org' && (
        <OrgTree
          teams={teams ?? []}
          onCreate={onCreateTeam}
          onStartPlanning={onStartPlanning}
          onDeleteTeam={onDeleteTeam}
          onOpenAgentChat={onOpenAgentChat}
          onSelectTeam={onSelectTeam}
          onOpenReviewGroup={onOpenReviewGroup}
          onExport={onExportCollab}
          onSelectAgent={setFilterAgent}
          selectedAgent={filterAgent ?? undefined}
        />
      )}
      {orgTabAvailable && effectiveTab === 'org' && (leaderPending ?? 0) > 0 && (
        <div
          className="drawer-org-inbox"
          title="子智能体发来的请示还在 Leader 邮箱里，等待下一个轮边界处理"
          style={{
            margin: '6px 8px',
            padding: '4px 8px',
            fontSize: 11,
            borderRadius: 4,
            border: '1px solid var(--vscode-charts-orange, #d18616)',
            color: 'var(--vscode-charts-orange, #d18616)',
          }}
        >
          主智能体待处理 {(leaderPending ?? 0) > 99 ? '99+' : leaderPending}
        </div>
      )}
      {orgTabAvailable && effectiveTab === 'org' && (
        <ThreadList
          threads={threads ?? []}
          activeKey={activeThreadKey}
          onSelect={onSelectThread}
          unread={threadUnread}
          filterAgent={filterAgent ?? undefined}
        />
      )}
      {orgTabAvailable && effectiveTab === 'org' && (
        <>
          <div className="session-drawer__header">
            <span>时间线</span>
          </div>
          <Timeline items={timelineItems ?? []} limit={50} />
        </>
      )}
      <div style={{ display: effectiveTab === 'history' ? 'contents' : 'none' }}>
      <div className="session-drawer__header">
        <span>历史会话</span>
        <span className="session-drawer__count">{sessions.length}</span>
      </div>

      {/* Step 13: 搜索框 */}
      <div className="session-drawer__search">
        <input type="text" placeholder="搜索会话..." value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} className="session-drawer__search-input" />
      </div>

      {/* Step 13: 排序选项 */}
      <div className="session-drawer__sort-row">
        <select value={sortBy} onChange={(e) => setSortBy(e.target.value as any)} className="session-drawer__select">
          <option value="date">按时间</option>
          <option value="title">按标题</option>
          <option value="count">按消息数</option>
        </select>
        {allTags.length > 0 && (
          <select value={selectedTag} onChange={(e) => setSelectedTag(e.target.value)} className="session-drawer__select">
            <option value="all">全部标签</option>
            {allTags.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        )}
      </div>

      {/* Step 13: 批量操作栏 */}
      {selectedIds.size > 0 && (
        <div className="session-drawer__batch-bar">
          <span>已选 {selectedIds.size} 项</span>
          <button className="session-drawer__batch-btn session-drawer__batch-btn--delete" onClick={handleBatchDelete}>删除所选</button>
          <button className="session-drawer__batch-btn" onClick={() => setSelectedIds(new Set())}>取消选择</button>
        </div>
      )}

      <ul className="session-drawer__list">
        {filteredSessions.map((s) => {
          const active = s.id === currentSessionId;
          const selected = selectedIds.has(s.id);
          return (
            <li key={s.id} className={`session-drawer__item ${active ? 'session-drawer__item--active' : ''} ${selected ? 'session-drawer__item--selected' : ''}`}>
              {/* Step 13: 复选框 */}
              <input type="checkbox" className="session-drawer__checkbox" checked={selected} onChange={() => toggleSelect(s.id)} aria-label={`选择 ${s.title}`} />
              <button type="button" className="session-drawer__title" title={s.title} onClick={() => onLoad(s.id)}>
                <span className="session-drawer__text">{s.title || '(无标题)'}</span>
                <span className="session-drawer__meta">{s.messageCount} 条 · {formatTime(s.updatedAt)}</span>
                {s.tags && s.tags.length > 0 && (
                  <span className="session-drawer__tags">{s.tags.map((t) => <span key={t} className="session-drawer__tag">{t}</span>)}</span>
                )}
              </button>
              <button type="button" className="session-drawer__delete" aria-label={`删除 ${s.title}`} onClick={(e) => { e.stopPropagation(); setDeleteConfirmIds([s.id]); }}>×</button>
            </li>
          );
        })}
      </ul>
      </div>

      {/* 删除确认对话框 */}
      {deleteConfirmIds && (
        <div className="session-drawer__confirm-overlay" onClick={() => setDeleteConfirmIds(null)}>
          <div className="session-drawer__confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="session-drawer__confirm-title">确认删除</div>
            <div className="session-drawer__confirm-desc">将永久删除 {deleteConfirmIds.length} 个会话，此操作不可撤销。</div>
            <div className="session-drawer__confirm-actions">
              <button className="btn btn-outline" onClick={() => setDeleteConfirmIds(null)}>取消</button>
              <button className="btn btn-primary" onClick={confirmBatchDelete}>确认删除</button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day} 天前`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
