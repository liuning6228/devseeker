import { useState, useCallback, useEffect, useRef } from 'react';
import type { ContextSearchItem } from '../protocol';
import { getVsCodeApi } from '../vscode-api';

interface ContextPickerProps {
  query: string;
  onSelect: (item: ContextSearchItem) => void;
  onClose: () => void;
  /**
   * 可 @ 的团队成员名（FR-4.1）。
   *
   * 这些项**不入后端搜索**，由前端本地过滤并置顶 ——
   * 团队人数很少（<20），打后端得不偿失。
   */
  agents?: readonly string[];
}

/** 搜索结果缓存：避免重复请求相同 query */
const searchCache = new Map<string, ContextSearchItem[]>();

/**
 * ContextPicker — @ 上下文选择器弹出面板
 *
 * 用户输入 @ 后弹出，按分类搜索文件/符号/记忆。
 * 文件搜索：首次返回全量文件名 → 前端 fuse.js 模糊匹配（减少 request 次数）
 * 符号搜索：用户切到"符号"Tab 时才触发（lazy fetch）
 */
export function ContextPicker({ query, onSelect, onClose, agents }: ContextPickerProps) {
  const [items, setItems] = useState<ContextSearchItem[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [tab, setTab] = useState<'all' | 'file' | 'symbol' | 'memory'>('all');
  const queryRef = useRef(query);
  const pendingRef = useRef(false);
  /** filtered 的镜像：键盘回调不能依赖每次 render 重建的闭包 */
  const filteredRef = useRef<ContextSearchItem[]>([]);
  const vscode = getVsCodeApi();

  // 实时搜索（防抖 100ms + 缓存）
  useEffect(() => {
    queryRef.current = query;
    const timer = setTimeout(() => {
      if (pendingRef.current) return;
      const q = queryRef.current;
      if (!q) { setItems([]); return; }
      const cacheKey = `${q}:${tab}`;
      const cached = searchCache.get(cacheKey);
      if (cached) {
        setItems(cached);
        setActiveIndex(0);
        return;
      }
      pendingRef.current = true;
      vscode.postMessage({ type: 'context_search', query: q, category: tab });
    }, 100);
    return () => clearTimeout(timer);
  }, [query, tab, vscode]);

  // 监听搜索结果
  useEffect(() => {
    const handler = (ev: MessageEvent) => {
      const msg = ev.data;
      if (msg?.type === 'context_search_result' && msg.query === queryRef.current) {
        pendingRef.current = false;
        setItems(msg.items || []);
        setActiveIndex(0);
        searchCache.set(`${msg.query}:${tab}`, msg.items);
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [tab]);

  // 键盘导航（基于 filtered，不是 items —— 否则 Tab 切后 index 会错）
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIndex((i) => Math.min(i + 1, filteredRef.current.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIndex((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter' && filteredRef.current[activeIndex]) { e.preventDefault(); onSelect(filteredRef.current[activeIndex]); }
    else if (e.key === 'Escape') { onClose(); }
  }, [activeIndex, onSelect, onClose]);

  // 团队模式下即使 `@` 后无输入也要弹性（FR-4.1：输入 @ 即弹成员列表）
  const hasAgents = !!agents && agents.length > 0;
  if (!query && !hasAgents) return null;

  // 本地成员项：置顶，图标用 @
  const q = query.trim().toLowerCase();
  const agentItems: ContextSearchItem[] = (agents ?? [])
    .filter((a) => !q || a.toLowerCase().includes(q))
    .map((a) => ({ id: `agent:${a}`, name: a, path: '', type: 'agent' as const }));

  const backendFiltered = tab === 'all' ? items : items.filter((i) => i.type === tab);
  // 成员只在「全部」Tab 下出现（它们不属于文件/符号/记忆）
  const filtered = tab === 'all' ? [...agentItems, ...backendFiltered] : backendFiltered;
  filteredRef.current = filtered;

  return (
    <div className="context-picker" onKeyDown={handleKeyDown} role="listbox" aria-label="上下文选择器">
      <div className="context-picker__tabs">
        {(['all', 'file', 'symbol', 'memory'] as const).map((t) => (
          <button key={t} className={`context-picker__tab ${tab === t ? 'is-active' : ''}`} onClick={() => setTab(t)}>
            {t === 'all' ? '全部' : t === 'file' ? '📄 文件' : t === 'symbol' ? '🔣 符号' : '🧠 记忆'}
          </button>
        ))}
      </div>
      <div className="context-picker__list">
        {filtered.length === 0 ? (
          <div className="context-picker__empty">{query ? '无匹配结果' : '输入关键词搜索'}</div>
        ) : (
          filtered.map((item, idx) => (
            <div key={item.id} className={`context-picker__item ${idx === activeIndex ? 'is-active' : ''}`}
              role="option" aria-selected={idx === activeIndex}
              onClick={() => onSelect(item)} onMouseEnter={() => setActiveIndex(idx)}>
              <span className="context-picker__item-icon">{item.type === 'agent' ? '@' : item.type === 'file' ? '📄' : item.type === 'symbol' ? '🔣' : '🧠'}</span>
              <span className="context-picker__item-text">
                <span className="context-picker__item-name">{item.name}</span>
                <span className="context-picker__item-path">{item.type === 'agent' ? '团队成员' : item.path}</span>
              </span>
              {item.kind && <span className="context-picker__item-kind">{item.kind}</span>}
            </div>
          ))
        )}
      </div>
      <div className="context-picker__hint">↑↓ 导航 · Enter 选择 · Esc 关闭</div>
    </div>
  );
}
