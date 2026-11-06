/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 协作线程沉淀（v2.1 · 长程记忆）
 *
 * ## 解决什么问题
 *
 * 协作线程（`thread_messages`）只活在侧栏的 `ThreadView` 里：任务结束后，
 * 「这次几个人怎么分工、最后结论是什么」随着会话结束一起消失，
 * `search_memory` 完全搜不到。
 *
 * 而 `onSessionEnd()` 只吃 `session.messages`（`panel.ts`），协作线程
 * 从来不在其中 —— 这就是缺口。
 *
 * ## 做什么 / 不做什么
 *
 * 做：每个 thread 在静默后产出一条 `task_summary_experience` 记忆
 *     （系统类别，`categories.ts:54`），走 `createSystem()` 写入，
 *     不新建存储、不新建表。
 * 不做：不生成 LLM 摘要 —— 检索打分只看 title / keywords / content
 *      （`search.ts:50-62`），规则化字段已够；也不跟踪「脏线程」，
 *      直接用 `threads.seq` 与已沉淀水位比较，天然去重。
 *
 * ## 幂等
 *
 * 水位记在 `meta` 表：键 `collab.mem.seq.<threadKey>`，值为上次沉淀时的
 * `thread.seq`。`seq` 单调递增（`thread-store.ts` 事务内自增），
 * 所以「有新消息就沉淀、没新消息就跳过」不需要额外状态。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import { deleteMetaString, getMetaString, setMetaString } from '../storage/sqlite-db.js';
import type { MemoryRecord } from '../memory/types.js';
import type { ThreadStore } from './thread-store.js';
import type { Thread } from './types.js';

/** 协作线程沉淀使用的系统类别（`categories.ts:54`） */
export const THREAD_MEMORY_CATEGORY = 'task_summary_experience';

/** 水位键前缀 */
export const THREAD_MEMORY_SEQ_PREFIX = 'collab.mem.seq.';

/** 侧栏触发时的静默阈值：线程最后一次活动距今需超过它才沉淀 */
export const THREAD_MEMORY_IDLE_MS = 5 * 60 * 1000;

/** 标题上限 */
const TITLE_MAX = 60;
/** 正文上限 */
const CONTENT_MAX = 800;
/** 单段摘录上限 */
const EXCERPT_MAX = 200;

function clip(text: string | null | undefined, max: number): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

export interface ThreadMemorySource {
  readonly threadKey: string;
  /** 当前线程的 seq（消息条数上界） */
  readonly seq: number;
  readonly participants: readonly string[];
  readonly firstText: string;
  readonly lastText: string;
}

/** 水位键 */
export function threadMemorySeqKey(threadKey: string): string {
  return `${THREAD_MEMORY_SEQ_PREFIX}${threadKey}`;
}

/** 读取已沉淀水位（无记录 → 0） */
export function readSedimentedSeq(db: SqliteDatabaseLike, threadKey: string): number {
  const raw = getMetaString(db, threadMemorySeqKey(threadKey));
  const n = raw === undefined ? 0 : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 写入水位 */
export function writeSedimentedSeq(db: SqliteDatabaseLike, threadKey: string, seq: number): void {
  if (!Number.isFinite(seq) || seq <= 0) return;
  setMetaString(db, threadMemorySeqKey(threadKey), String(Math.floor(seq)));
}

/** 清除水位（线程被删除时用） */
export function clearSedimentedSeq(db: SqliteDatabaseLike, threadKey: string): void {
  deleteMetaString(db, threadMemorySeqKey(threadKey));
}

/** 清除全部水位（「清除所有会话历史」时用） */
export function clearAllSedimentedSeqs(db: SqliteDatabaseLike): number {
  const rows = db
    .prepare(`SELECT key FROM meta WHERE key LIKE ?`)
    .all(`${THREAD_MEMORY_SEQ_PREFIX}%`) as Array<{ key: string }>;
  for (const r of rows) deleteMetaString(db, r.key);
  return rows.length;
}

/** 判断该线程是否有新内容需要沉淀 */
export function needsSediment(source: ThreadMemorySource, sedimentedSeq: number): boolean {
  return source.seq > sedimentedSeq;
}

/** 判断线程是否已静默（`idleMs <= 0` 视为即刻可沉淀） */
export function isThreadQuiet(updatedAt: number, now: number, idleMs: number): boolean {
  if (idleMs <= 0) return true;
  return now - updatedAt >= idleMs;
}

/** 标题：`<参与人> 协作摘要`（最多 3 人，其余省略） */
export function buildThreadMemoryTitle(source: ThreadMemorySource): string {
  const names = source.participants.filter((n) => n.length > 0);
  if (names.length === 0) return clip('协作线程摘要', TITLE_MAX);
  const shown = names.slice(0, 3).join('、');
  const suffix = names.length > 3 ? ` 等 ${names.length} 人` : '';
  return clip(`${shown}${suffix} 协作摘要`, TITLE_MAX);
}

/** 正文：首条意图 + 末条结论 + 参与人 + 条数 */
export function buildThreadMemoryContent(source: ThreadMemorySource): string {
  const opening = clip(source.firstText, EXCERPT_MAX) || '无';
  const closing = clip(source.lastText, EXCERPT_MAX) || '无';
  const names = source.participants.filter((n) => n.length > 0).join('、') || '无';
  const body = [
    `开场：${opening}`,
    `收尾：${closing}`,
    `参与人：${names}`,
    `消息数：${source.seq}`,
  ].join('\n');
  return body.length <= CONTENT_MAX ? body : `${body.slice(0, CONTENT_MAX)}…`;
}

/** 关键词：参与人（≤4）+ 开场 excerpt（≤30 字，便于文本匹配） */
export function buildThreadMemoryKeywords(source: ThreadMemorySource): string[] {
  const names = source.participants.filter((n) => n.length > 0).slice(0, 4);
  const opening = clip(source.firstText, 30);
  const merged: string[] = [];
  for (const k of [...names, ...(opening ? [opening] : [])]) {
    if (!merged.some((m) => m.toLowerCase() === k.toLowerCase())) merged.push(k);
  }
  return merged;
}

/** 写入方需要的最小接口（便于单测注入假 store） */
export interface ThreadMemoryStore {
  createSystem?(input: {
    title: string;
    content: string;
    category: string;
    keywords: string[];
    scope?: 'workspace' | 'global';
  }): Promise<MemoryRecord> | Promise<unknown>;
}

/**
 * 沉淀一个线程。
 *
 * @returns `true` 表示写入了（调用方据此更新水位）
 */
export async function sedimentThread(
  store: ThreadMemoryStore | undefined,
  source: ThreadMemorySource,
): Promise<boolean> {
  if (!store || typeof store.createSystem !== 'function') return false;
  try {
    await store.createSystem({
      title: buildThreadMemoryTitle(source),
      content: buildThreadMemoryContent(source),
      category: THREAD_MEMORY_CATEGORY,
      keywords: buildThreadMemoryKeywords(source),
      scope: 'workspace',
    });
    return true;
  } catch {
    // 记忆写入是旁路：失败不阻塞协作主链路
    return false;
  }
}

/** 从线程与 ThreadStore 取一条消息的纯文本 */
function textOf(threadStore: ThreadStore, threadKey: string, afterSeq: number): string {
  const msg = threadStore.getMessages(threadKey, { afterSeq, limit: 1 })[0];
  return msg?.content.text ?? '';
}

/** 把线程对象 + 消息正文拼成沉淀源 */
export function buildSourceFromThread(
  thread: Thread,
  threadStore: ThreadStore,
): ThreadMemorySource {
  return {
    threadKey: thread.threadKey,
    seq: thread.seq,
    participants: thread.participants.map((p) => p.name),
    firstText: textOf(threadStore, thread.threadKey, 0),
    lastText: textOf(threadStore, thread.threadKey, Math.max(0, thread.seq - 1)),
  };
}

export interface FlushThreadMemoryResult {
  readonly scanned: number;
  readonly sedimented: number;
}

/**
 * 批量沉淀某会话下所有「有新消息 + 已静默」的线程。
 *
 * @param idleMs 静默阈值；任务收尾时传 0（任务结束即视为静默），侧栏触发时传默认 5 分钟
 */
export async function flushThreadMemory(
  db: SqliteDatabaseLike | undefined,
  threadStore: ThreadStore | undefined,
  store: ThreadMemoryStore | undefined,
  opts: {
    readonly sessionId: string;
    readonly now: number;
    readonly idleMs?: number;
  },
): Promise<FlushThreadMemoryResult> {
  if (!db || !threadStore || !store) return { scanned: 0, sedimented: 0 };
  const idleMs = opts.idleMs ?? THREAD_MEMORY_IDLE_MS;

  let scanned = 0;
  let sedimented = 0;
  for (const thread of threadStore.listThreads(opts.sessionId)) {
    scanned += 1;
    if (!isThreadQuiet(thread.updatedAt, opts.now, idleMs)) continue;
    const source = buildSourceFromThread(thread, threadStore);
    if (!needsSediment(source, readSedimentedSeq(db, thread.threadKey))) continue;
    if (await sedimentThread(store, source)) {
      writeSedimentedSeq(db, thread.threadKey, source.seq);
      sedimented += 1;
    }
  }
  return { scanned, sedimented };
}
