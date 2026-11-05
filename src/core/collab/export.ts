/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 协作记录导出（FR-9.3）。
 *
 * 产物结构：
 * ```
 * .devseeker/exports/collab-20261105-1130/
 *   index.json            ← 索引：会话、团队、线程清单
 *   dm--agent-1--agent-2.jsonl
 *   group--dev.jsonl
 * ```
 *
 * ## JSONL 的可读性要求（AC-9.3.2）
 *
 * 每行必须是**人能直接读懂**的：用 `from` / `to` 而非 `senderId` / `recipientIds`，
 * 时间用 ISO 字符串而非 epoch。这样 `less file.jsonl` 就能读。
 *
 * ## 为什么用 JSONL 而不是一个大 JSON
 *
 * - `less` / `grep` 直接可用，不需要先解析
 * - 500 条消息的线程不会把整个文件读进内存
 * - 追加写天然安全
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ThreadStore } from './thread-store.js';
import type { TeamStore } from './team-store.js';
import type { ChatMessage } from './types.js';

export interface ExportCollabInput {
  readonly sessionId: string;
  /** 会话标题（仅用于索引，可空） */
  readonly sessionTitle: string;
  readonly threadStore: ThreadStore;
  readonly teamStore: TeamStore;
  /** 输出根目录（通常是 `<workspaceRoot>/.devseeker/exports`） */
  readonly outRoot: string;
  /** 注入的时间戳（便于测试；缺省用 Date.now()） */
  readonly now?: number;
  /** 取某条消息的影响判定（从 mailboxes.impact 读，由调用方提供） */
  readonly lookupImpact?: (messageId: string) => string | undefined;
}

export interface ExportCollabResult {
  readonly dir: string;
  readonly indexPath: string;
  readonly threadFiles: readonly string[];
  readonly totalMessages: number;
}

/** 索引结构（`index.json`） */
interface IndexFile {
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly exportedAt: string;
  readonly teams: ReadonlyArray<{
    teamId: string;
    name: string;
    phase: string;
    leaderId: string;
    members: ReadonlyArray<{ name: string; role: string; state: string }>;
    planVersion?: number;
  }>;
  readonly threads: ReadonlyArray<{
    threadKey: string;
    kind: string;
    title: string;
    participants: readonly string[];
    messageCount: number;
    file: string;
  }>;
}

/**
 * 把一条消息转成 JSONL 的一行。
 *
 * 字段名刻意用人话：`from` / `to` / `text`，
 * 而不是 `sender` / `recipientIds` / `content.text`（AC-9.3.2）。
 */
function toLine(m: ChatMessage, impact?: string): Record<string, unknown> {
  return {
    time: new Date(m.ts).toISOString(),
    seq: m.seq,
    from: m.sender.name,
    to: m.recipientIds,
    text: m.content.text,
    ...(m.content.mentions && m.content.mentions.length > 0
      ? { mentions: m.content.mentions }
      : {}),
    priority: m.delivery.priority,
    ...(m.delivery.requiresReply ? { requiresReply: true } : {}),
    // AC-9.3.3：影响类型与摘要
    ...(impact
      ? (() => {
        try {
          const p = JSON.parse(impact) as { kind?: string; summary?: string };
          return { impactKind: p.kind, impactSummary: p.summary };
        } catch {
          return {};
        }
      })()
      : {}),
  };
}

/** 文件名安全化：`dm--a--b` 保留，去掉路径分隔符与危险字符 */
function safeFileName(threadKey: string): string {
  return threadKey.replace(/[\\/:*?"<>|]/g, '_');
}

/**
 * 导出某会话的全部协作记录。
 *
 * 幂等：同一毫秒重复调用会覆盖（目录名带时间戳，实际不会撞）。
 */
export async function exportCollab(input: ExportCollabInput): Promise<ExportCollabResult> {
  const now = input.now ?? Date.now();
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 13); // 20261105T1130
  const dir = path.join(input.outRoot, `collab-${stamp}`);
  await fs.mkdir(dir, { recursive: true });

  const threads = input.threadStore.listThreads(input.sessionId);
  const mutableThreads: Array<IndexFile['threads'][number]> = [];
  const threadFiles: string[] = [];
  let totalMessages = 0;

  for (const t of threads) {
    const messages = input.threadStore.getMessages(t.threadKey);
    totalMessages += messages.length;

    const fileName = `${safeFileName(t.threadKey)}.jsonl`;
    const filePath = path.join(dir, fileName);
    const lines = messages.map((m) => {
      const impact = input.lookupImpact?.(m.messageId);
      return JSON.stringify(toLine(m, impact));
    });
    await fs.writeFile(filePath, lines.join('\n') + (lines.length > 0 ? '\n' : ''), 'utf8');
    threadFiles.push(filePath);

    mutableThreads.push({
      threadKey: t.threadKey,
      kind: t.kind,
      title: t.group ? `#${t.group.name}` : t.participants.map((p) => p.name).join(' ↔ '),
      participants: t.participants.map((p) => p.name),
      messageCount: messages.length,
      file: fileName,
    });
  }

  const teams = input.teamStore.list(input.sessionId).map((t) => ({
    teamId: t.teamId,
    name: t.name,
    phase: t.phase,
    leaderId: t.leaderId,
    members: (t.members ?? []).map((m) => ({ name: m.name, role: m.role, state: m.state })),
    ...(t.plan ? { planVersion: t.plan.version } : {}),
  }));

  const index: IndexFile = {
    sessionId: input.sessionId,
    sessionTitle: input.sessionTitle,
    exportedAt: new Date(now).toISOString(),
    teams,
    threads: mutableThreads,
  };

  const indexPath = path.join(dir, 'index.json');
  await fs.writeFile(indexPath, JSON.stringify(index, null, 2), 'utf8');

  return { dir, indexPath, threadFiles, totalMessages };
}

/**
 * 导出后生成一句话摘要（给 Toast 用）。
 */
export function describeExport(r: ExportCollabResult): string {
  return `已导出 ${r.threadFiles.length} 个窗口、${r.totalMessages} 条消息到 ${r.dir}`;
}
