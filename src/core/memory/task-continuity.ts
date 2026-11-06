/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 任务连续性记忆（v2.1 · 长程记忆）
 *
 * ## 解决什么问题
 *
 * 跨会话时，「上次做到哪、改过哪些文件、还差什么」只存在于上一轮的对话里。
 * 新会话打开后模型对此一无所知，用户得自己复述一遍。
 *
 * `categories.ts:51-52` 早就定义了 `history_task_workflow` /
 * `history_task_reference_files` 两个系统类别，但**没有任何写入者**。
 * 本模块就是那个写入者。
 *
 * ## 为什么用规则而不是 LLM
 *
 * 注入侧用的是 `renderTaskContextSection()`（`overview.ts:97`），它只读
 * `title / content / category` 三个字段，并取「最新 2 条」。检索侧
 * `searchMemories()` 的打分也只吃 title(+0.5) / keywords(+0.4) / content(+0.1)
 * （`search.ts:50-62`）。规则化字段足以支撑召回，再调一次 LLM 只会增加
 * 成本与不确定性。
 *
 * ## 边界
 *
 * - 只写一条记录，内容硬上限 800 字，避免撑大记忆概览；
 * - 琐碎任务（没改文件、轮次很少）不写，避免噪声淹没真正的断点；
 * - 开关关闭时调用方不调用本模块，这里不做开关判断（保持纯函数可测）。
 */

import type { MemoryRecord } from './types.js';
import { extractKeywords } from './store.js';

/** 任务连续性使用的系统类别（`categories.ts:51`） */
export const TASK_CONTINUITY_CATEGORY = 'history_task_workflow';

/** 目标摘要上限（字符） */
export const GOAL_MAX = 120;

/** 整条记录内容上限（字符） */
export const CONTENT_MAX = 800;

/** 标题上限（字符） */
export const TITLE_MAX = 60;

/** 未完成项摘录上限（字符） */
export const UNFINISHED_MAX = 200;

/** 「不算一次真实任务」的轮次阈值：少于此数且没有改文件 → 不写 */
export const MIN_MESSAGES_FOR_CONTINUITY = 6;

/** 识别「未完成」线索的关键词 */
const UNFINISHED_HINTS = [
  'todo',
  'to-do',
  '待办',
  '未完成',
  '下一步',
  '剩余',
  '还需要',
  '尚未',
  '待验证',
  'next step',
];

export interface TaskContinuityInput {
  /** 会话标题（写入标题用） */
  readonly sessionTitle: string;
  /** 用户首条输入（目标） */
  readonly goal: string;
  /** 本 loop 编辑成功的文件（绝对路径） */
  readonly editedFiles: readonly string[];
  /** 末条 assistant 文本（提取未完成项） */
  readonly finalAssistantText: string;
  /** 本任务历史消息条数 */
  readonly messageCount: number;
  /** 工作区根，用于把绝对路径压成相对路径 */
  readonly workspaceRoot?: string;
}

/** 把文本压成单行并截断 */
export function oneLine(text: string | null | undefined, max: number): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** 目标摘要 */
export function summarizeGoal(userInput: string | null | undefined): string {
  return oneLine(userInput, GOAL_MAX);
}

/** 绝对路径 → 工作区相对路径（不在工作区内则原样保留） */
export function relativizeFiles(
  files: readonly string[],
  workspaceRoot: string | undefined,
): string[] {
  const root = (workspaceRoot ?? '').replace(/[/\\]+$/, '');
  return files.map((f) => {
    if (!root) return f;
    const norm = f.replace(/\\/g, '/');
    const normRoot = root.replace(/\\/g, '/');
    return norm.startsWith(`${normRoot}/`) ? norm.slice(normRoot.length + 1) : f;
  });
}

/**
 * 从 assistant 末条文本里提取「未完成项」。
 *
 * 只取第一条命中关键词的句子，不猜语义 —— 命不中就当作没有，
 * 宁可少写一句，也不要把正常收尾误标成未完成。
 */
export function extractUnfinished(assistantText: string | null | undefined): string | undefined {
  const text = (assistantText ?? '').trim();
  if (!text) return undefined;
  // 按行 + 中文句号切句，逐句找线索
  const sentences = text
    .split(/[\n。!?！？]/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 0);
  for (const s of sentences) {
    const lower = s.toLowerCase();
    if (UNFINISHED_HINTS.some((h) => lower.includes(h))) {
      return oneLine(s, UNFINISHED_MAX);
    }
  }
  return undefined;
}

/**
 * 是否值得写一条连续性记录。
 *
 * 判据（任一成立即可）：
 * - 改过文件（最硬的信号）
 * - 轮次够多（说明不是一问一答的闲聊）
 */
export function shouldWriteTaskContinuity(input: {
  readonly messageCount: number;
  readonly editedFileCount: number;
}): boolean {
  if (input.editedFileCount > 0) return true;
  return input.messageCount >= MIN_MESSAGES_FOR_CONTINUITY;
}

/** 标题：`<会话标题> · 断点`（总长不超过 TITLE_MAX） */
export function buildContinuityTitle(input: { readonly sessionTitle: string }): string {
  const base = oneLine(input.sessionTitle, TITLE_MAX) || '未命名会话';
  const full = `${base} · 断点`;
  return full.length <= TITLE_MAX ? full : `${full.slice(0, TITLE_MAX - 1)}…`;
}

/** 关键词：改动文件名（≤4）+ 目标里提炼的词（≤3） */
export function buildContinuityKeywords(input: TaskContinuityInput): string[] {
  const rels = relativizeFiles(input.editedFiles, input.workspaceRoot);
  const fromFiles = rels
    .map((p) => p.split('/').pop() ?? p)
    .filter((n) => n.length > 0)
    .slice(0, 4);
  const fromGoal = extractKeywords(input.goal ?? '', 3);
  const merged: string[] = [];
  for (const k of [...fromGoal, ...fromFiles]) {
    if (!merged.some((m) => m.toLowerCase() === k.toLowerCase())) merged.push(k);
  }
  return merged;
}

/**
 * 组装记录正文。
 *
 * 三段结构固定，缺项写「无」而不是省略 —— 让模型一眼看出「这里没有」
 * 而不是「这里没写」。
 */
export function buildContinuityContent(input: TaskContinuityInput): string {
  const goal = summarizeGoal(input.goal) || '无';
  const rels = relativizeFiles(input.editedFiles, input.workspaceRoot);
  const files = rels.length > 0 ? rels.slice(0, 12).join(', ') : '无';
  const unfinished = extractUnfinished(input.finalAssistantText) ?? '无';

  const body = [
    `目标：${goal}`,
    `改动（${rels.length}）：${files}`,
    `未完成：${unfinished}`,
  ].join('\n');

  return body.length <= CONTENT_MAX ? body : `${body.slice(0, CONTENT_MAX)}…`;
}

/** 写入方需要的最小接口（便于单测注入假 store） */
export interface ContinuityStore {
  createSystem?(input: {
    title: string;
    content: string;
    category: string;
    keywords: string[];
    scope?: 'workspace' | 'global';
  }): Promise<MemoryRecord> | Promise<unknown>;
}

/**
 * 写入任务连续性记录。
 *
 * @returns 写入的记录；不值得写 / provider 不支持 / 抛错时返回 `undefined`
 */
export async function writeTaskContinuity(
  store: ContinuityStore | undefined,
  input: TaskContinuityInput,
): Promise<MemoryRecord | undefined> {
  if (!store) return undefined;
  if (typeof store.createSystem !== 'function') return undefined;
  if (!shouldWriteTaskContinuity({
    messageCount: input.messageCount,
    editedFileCount: input.editedFiles.length,
  })) return undefined;

  try {
    const created = await store.createSystem({
      title: buildContinuityTitle(input),
      content: buildContinuityContent(input),
      category: TASK_CONTINUITY_CATEGORY,
      keywords: buildContinuityKeywords(input),
      scope: 'workspace',
    });
    // 伪 store（单测）可能返回非 MemoryRecord，这里只透传
    return created as MemoryRecord;
  } catch {
    // 记忆写入是旁路：失败不影响任务收尾
    return undefined;
  }
}
