/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * B-P1-16 · SqliteSessionStore —— 基于 SQLite 的会话持久化（DESIGN §M16.6）
 *
 * 替换原 `SessionStore`（基于 vscode.Memento），但保持 public API 兼容：
 *   listSessions / latestSession / getSession / saveSession / deleteSession /
 *   clearAll / appendMessage / markReverted / exportSession / gc /
 *   loadTotalCost / saveTotalCost / snapshot
 *
 * 表结构见 `sqlite-db.ts`：
 *   sessions(id PK, createdAt, updatedAt, title, messages JSON, sessionCost JSON)
 *   session_messages(session_id, seq, payload_json, PK(session_id, seq))
 *   total_cost(provider PK, data JSON)
 *
 * 读写策略（schema v17 起）：
 * - 消息真相源：`session_messages` 按 (session_id, seq) 一行一条消息；
 * - `saveSession`：单会话缓存上一次保存的消息签名，快照可确定为「末尾追加」时只序列化
 *   并插入新增消息行（增量）；否则（首次写入/压缩改写/回退/跨实例）重建该会话消息行。
 *   序列化分块让出事件循环，写库在事务内完成；写操作经内部队列串行化避免竞态；
 * - `sessions.messages`：新写入统一存 `'[]'` 兼容哨兵；旧版本遗留的行（session_messages
 *   无对应行）读取时回退解析该列，首次保存时惰性迁移到归一化表；
 * - 读写/异常语义保持：异常统一吞进 logger.warn，不阻塞主流程。
 */

import { randomUUID } from 'node:crypto';
import type { Message } from '../../providers/types.js';
import type { ProviderCost } from '../cost/tracker.js';
import {
  type StoredSession,
  type SessionStoreSnapshot,
  renderSessionMarkdown,
} from '../session/store.js';
import type { SqliteDatabaseLike } from './sqlite-db.js';
import { getLogger } from '../../infra/logger.js';

const log = getLogger('sqlite.session-store');

const DEFAULT_MAX_SESSIONS = 100;
const NORMALIZED_MESSAGES_SENTINEL = '[]';
const STRINGIFY_YIELD_CHARS = 256 * 1024;
const KNOWN_MESSAGE_KEYS = new Set([
  'role',
  'content',
  'toolCalls',
  'toolCallId',
  'reasoningContent',
  'name',
  '_compacted',
  '_reverted',
]);

interface MessageSignature {
  readonly role: Message['role'];
  readonly contentKind: 'string' | 'null' | 'other';
  readonly contentValue: string | null;
  readonly contentJson?: string;
  readonly toolCallsJson?: string;
  readonly toolCallId?: string;
  readonly reasoningContent?: string;
  readonly name?: string;
  readonly compacted: boolean;
  readonly reverted: boolean;
  readonly extraJson?: string;
}

interface SavedMessagesCache {
  readonly sessionId: string;
  readonly count: number;
  readonly signatures: readonly MessageSignature[];
  /** 写入指纹：与 sessions.messages_fingerprint 一致；其它实例写入后会变化 */
  readonly fingerprint: string;
}

interface SessionRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  title: string;
  messages: string;
  sessionCost: string;
}

export interface SqliteSessionStoreOptions {
  db: SqliteDatabaseLike;
  maxSessions?: number;
}

export class SqliteSessionStore {
  private readonly db: SqliteDatabaseLike;
  private readonly maxSessions: number;
  /** 写操作串行队列：防止异步 yield 后并发 saveSession 交错乱序 */
  private writeChain: Promise<void> = Promise.resolve();
  /** 最近一次成功保存的单个会话签名缓存（限制内存占用） */
  private savedCache: SavedMessagesCache | null = null;

  constructor(opts: SqliteSessionStoreOptions) {
    this.db = opts.db;
    this.maxSessions = Math.max(1, opts.maxSessions ?? DEFAULT_MAX_SESSIONS);
  }

  // ─────────── read ───────────

  listSessions(): StoredSession[] {
    try {
      const rows = this.db
        .prepare(
          'SELECT id, createdAt, updatedAt, title, messages, sessionCost, messages_fingerprint FROM sessions ORDER BY updatedAt DESC',
        )
        .all() as SessionRow[];
      if (rows.length === 0) return [];
      // 一次拉齐所有归一化消息行，避免 N+1 查询
      const normalized = new Map<string, Message[]>();
      try {
        const msgRows = this.db
          .prepare(
            'SELECT session_id, payload_json FROM session_messages ORDER BY session_id ASC, seq ASC',
          )
          .all() as Array<{ session_id: string; payload_json: string }>;
        for (const r of msgRows) {
          const parsed = parseMessagePayload(r.payload_json);
          if (!parsed) continue;
          const list = normalized.get(r.session_id);
          if (list) list.push(parsed);
          else normalized.set(r.session_id, [parsed]);
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'listSessions normalized rows read failed; fallback legacy column');
      }
      return rows.map((r) => {
        const msgs = normalized.get(r.id);
        return rowToSession(r, msgs ?? parseLegacyMessages(r.messages));
      });
    } catch (e) {
      log.warn({ err: String(e) }, 'listSessions failed; fallback []');
      return [];
    }
  }

  latestSession(): StoredSession | undefined {
    try {
      const row = this.db
        .prepare('SELECT id FROM sessions ORDER BY updatedAt DESC LIMIT 1')
        .get() as { id: string } | undefined;
      return row ? this.getSession(row.id) : undefined;
    } catch (e) {
      log.warn({ err: String(e) }, 'latestSession failed');
      return undefined;
    }
  }

  getSession(id: string): StoredSession | undefined {
    try {
      const row = this.db
        .prepare(
          'SELECT id, createdAt, updatedAt, title, messages, sessionCost, messages_fingerprint FROM sessions WHERE id = ?',
        )
        .get(id) as SessionRow | undefined;
      if (!row) return undefined;
      let messages: Message[] | undefined;
      try {
        const msgRows = this.db
          .prepare(
            'SELECT payload_json FROM session_messages WHERE session_id = ? ORDER BY seq ASC',
          )
          .all(id) as Array<{ payload_json: string }>;
        if (msgRows.length > 0) {
          messages = [];
          for (const r of msgRows) {
            const parsed = parseMessagePayload(r.payload_json);
            if (parsed) messages.push(parsed);
          }
        }
      } catch (e) {
        log.warn({ err: String(e), id }, 'getSession normalized rows read failed; fallback legacy column');
      }
      return rowToSession(row, messages ?? parseLegacyMessages(row.messages));
    } catch (e) {
      log.warn({ err: String(e), id }, 'getSession failed');
      return undefined;
    }
  }

  // ─────────── write ───────────

  saveSession(session: StoredSession): Promise<void> {
    return this.enqueueWrite(async () => {
      await this.saveSessionInternal(session);
    });
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(task, task);
    this.writeChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private async saveSessionInternal(session: StoredSession): Promise<boolean> {
    try {
      // 让出当前调用栈：避免整段序列化 + 同步 SQLite 写入阻塞同一 tick
      await yieldToEventLoop();

      const existing = this.db
        .prepare('SELECT messages, messages_fingerprint FROM sessions WHERE id = ?')
        .get(session.id) as { messages: string; messages_fingerprint?: string | null } | undefined;

      let dbRowCount = 0;
      if (existing) {
        try {
          const countRow = this.db
            .prepare('SELECT COUNT(*) AS c FROM session_messages WHERE session_id = ?')
            .get(session.id) as { c?: number } | undefined;
          dbRowCount = Number(countRow?.c ?? 0);
        } catch {
          dbRowCount = -1; // 表异常时退化为全量重建
        }
      }

      const cache = this.savedCache;
      const canIncremental =
        existing !== undefined
        && existing.messages === NORMALIZED_MESSAGES_SENTINEL
        && cache !== null
        && cache.sessionId === session.id
        && cache.count === dbRowCount
        && cache.fingerprint === existing.messages_fingerprint
        && session.messages.length >= cache.count
        && messagesMatchPrefix(session.messages, cache.signatures);

      const prefixLen = canIncremental ? cache!.count : 0;
      const newMessages = canIncremental
        ? session.messages.slice(prefixLen)
        : session.messages;
      const payloads = await stringifyMessagesChunked(newMessages);
      const signatures = canIncremental
        ? [...cache!.signatures, ...newMessages.map(buildMessageSignature)]
        : session.messages.map(buildMessageSignature);
      const sessionCostJson = JSON.stringify(session.sessionCost);
      const fingerprint = randomUUID();

      this.db.exec('BEGIN');
      let committed = false;
      try {
        if (!canIncremental) {
          this.db
            .prepare('DELETE FROM session_messages WHERE session_id = ?')
            .run(session.id);
        }
        if (payloads.length > 0) {
          const insert = this.db.prepare(
            'INSERT INTO session_messages(session_id, seq, payload_json) VALUES(?, ?, ?)',
          );
          for (let i = 0; i < payloads.length; i++) {
            insert.run(session.id, prefixLen + i, payloads[i]);
          }
        }
        this.db
          .prepare(
            `INSERT INTO sessions(id, createdAt, updatedAt, title, messages, sessionCost, messages_fingerprint)
             VALUES(?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               createdAt   = excluded.createdAt,
               updatedAt   = excluded.updatedAt,
               title       = excluded.title,
               messages    = excluded.messages,
               sessionCost = excluded.sessionCost,
               messages_fingerprint = excluded.messages_fingerprint`,
          )
          .run(
            session.id,
            session.createdAt,
            session.updatedAt,
            session.title,
            NORMALIZED_MESSAGES_SENTINEL,
            sessionCostJson,
            fingerprint,
          );
        this.trimToMax();
        this.db.exec('COMMIT');
        committed = true;
      } catch (e) {
        if (!committed) {
          try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        }
        throw e;
      }

      this.savedCache = {
        sessionId: session.id,
        count: session.messages.length,
        signatures,
        fingerprint,
      };
      return true;
    } catch (e) {
      log.warn({ err: String(e), id: session.id }, 'saveSession failed; swallow');
      return false;
    }
  }

  /** 旧版会话数量：存在 sessions.messages 非哨兵历史且 session_messages 无对应行 */
  countLegacySessions(): number {
    try {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM sessions s
            WHERE s.messages <> ?
              AND NOT EXISTS (
                SELECT 1 FROM session_messages m WHERE m.session_id = s.id
              )`,
        )
        .get(NORMALIZED_MESSAGES_SENTINEL) as { c?: number } | undefined;
      return Number(row?.c ?? 0);
    } catch (e) {
      log.warn({ err: String(e) }, 'countLegacySessions failed; swallow');
      return 0;
    }
  }

  /**
   * 分批把旧版 sessions.messages JSON 迁移到归一化表（写队列内执行，避免与保存交叉）。
   * 一次最多处理 maxSessions 个会话；返回本次迁移数与剩余数，供面板空闲分批调度。
   */
  migrateLegacySessions(maxSessions = 5): Promise<{ migrated: number; remaining: number }> {
    return this.enqueueWrite(async () => {
      let migrated = 0;
      try {
        const limit = Math.max(1, Math.floor(maxSessions));
        const rows = this.db
          .prepare(
            `SELECT id, createdAt, updatedAt, title, messages, sessionCost
               FROM sessions s
              WHERE s.messages <> ?
                AND NOT EXISTS (
                  SELECT 1 FROM session_messages m WHERE m.session_id = s.id
                )
              ORDER BY s.updatedAt DESC
              LIMIT ?`,
          )
          .all(NORMALIZED_MESSAGES_SENTINEL, limit) as SessionRow[];
        const markNormalized = this.db.prepare(
          'UPDATE sessions SET messages = ?, messages_fingerprint = ? WHERE id = ?',
        );
        for (const row of rows) {
          const messages = parseLegacyMessages(row.messages);
          if (messages.length === 0) {
            // 空数组/不可解析历史：直接标记归一化哨兵，避免每次扫描反复命中
            markNormalized.run(NORMALIZED_MESSAGES_SENTINEL, randomUUID(), row.id);
            if (this.savedCache?.sessionId === row.id) this.savedCache = null;
            migrated += 1;
            continue;
          }
          const ok = await this.saveSessionInternal({
            id: row.id,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            title: row.title,
            messages,
            sessionCost: parseSessionCost(row.sessionCost),
          });
          if (ok) migrated += 1;
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'migrateLegacySessions failed; swallow');
      }
      return { migrated, remaining: this.countLegacySessions() };
    });
  }

  deleteSession(id: string): Promise<void> {
    return this.enqueueWrite(async () => {
      try {
        this.deleteSessionsByIds([id]);
      } catch (e) {
        log.warn({ err: String(e), id }, 'deleteSession failed; swallow');
      }
    });
  }

  clearAll(): Promise<void> {
    return this.enqueueWrite(async () => {
      try {
        this.db.exec('DELETE FROM session_messages');
        this.db.exec('DELETE FROM sessions');
        this.savedCache = null;
      } catch (e) {
        log.warn({ err: String(e) }, 'clearAll failed; swallow');
      }
    });
  }

  appendMessage(sessionId: string, msg: Message): Promise<void> {
    return this.enqueueWrite(async () => {
      try {
        const target = this.getSession(sessionId);
        if (!target) return;
        const next: StoredSession = {
          ...target,
          messages: [...target.messages, msg],
          updatedAt: Date.now(),
        };
        // 缓存命中时只追加新行；未命中时重建该会话
        await this.saveSessionInternal(next);
      } catch (e) {
        log.warn({ err: String(e), sessionId }, 'appendMessage failed; swallow');
      }
    });
  }

  markReverted(sessionId: string, messageIndex: number): Promise<void> {
    return this.enqueueWrite(async () => {
      try {
        const target = this.getSession(sessionId);
        if (!target) return;
        if (messageIndex < 0 || messageIndex >= target.messages.length) return;
        const nextMessages = target.messages.map((m, i) =>
          i === messageIndex
            ? ({ ...m, _reverted: true } as Message & { _reverted: true })
            : m,
        );
        const next: StoredSession = {
          ...target,
          messages: nextMessages,
          updatedAt: Date.now(),
        };
        await this.saveSessionInternal(next);
      } catch (e) {
        log.warn({ err: String(e), sessionId }, 'markReverted failed; swallow');
      }
    });
  }

  exportSession(sessionId: string, format: 'md' | 'json'): string | undefined {
    const s = this.getSession(sessionId);
    if (!s) return undefined;
    if (format === 'json') return JSON.stringify(s, null, 2);
    return renderSessionMarkdown(s);
  }

  gc(keepLast: number): Promise<number> {
    if (keepLast <= 0) return Promise.resolve(0);
    return this.enqueueWrite(async () => {
      try {
        const total = (this.db.prepare('SELECT COUNT(*) AS c FROM sessions').get() as
          | { c: number }
          | undefined)?.c ?? 0;
        if (total <= keepLast) return 0;
        const toDelete = total - keepLast;
        const rows = this.db
          .prepare('SELECT id FROM sessions ORDER BY updatedAt ASC LIMIT ?')
          .all(toDelete) as Array<{ id: string }>;
        return this.deleteSessionsByIds(rows.map((r) => r.id));
      } catch (e) {
        log.warn({ err: String(e) }, 'gc failed; swallow');
        return 0;
      }
    });
  }

  // ─────────── total cost ───────────

  loadTotalCost(): ProviderCost[] {
    try {
      const rows = this.db.prepare('SELECT data FROM total_cost').all() as Array<{ data: string }>;
      const out: ProviderCost[] = [];
      for (const r of rows) {
        try {
          out.push(JSON.parse(r.data) as ProviderCost);
        } catch {
          /* skip */
        }
      }
      return out;
    } catch (e) {
      log.warn({ err: String(e) }, 'loadTotalCost failed; fallback []');
      return [];
    }
  }

  saveTotalCost(costs: ProviderCost[]): Promise<void> {
    return this.enqueueWrite(async () => {
      try {
        const stmt = this.db.prepare(
          `INSERT INTO total_cost(provider, data)
           VALUES(?, ?)
           ON CONFLICT(provider) DO UPDATE SET data = excluded.data`,
        );
        // 简化：先清空后全插。数量小（provider 级），一致性更高。
        this.db.exec('DELETE FROM total_cost');
        for (const c of costs) {
          const key = typeof (c as unknown as { provider?: string }).provider === 'string'
            ? (c as unknown as { provider: string }).provider
            : JSON.stringify(c).slice(0, 40);
          stmt.run(key, JSON.stringify(c));
        }
      } catch (e) {
        log.warn({ err: String(e) }, 'saveTotalCost failed; swallow');
      }
    });
  }

  snapshot(): SessionStoreSnapshot {
    return { sessions: this.listSessions(), totalCost: this.loadTotalCost() };
  }

  // ─────────── internals ───────────

  private deleteSessionsByIds(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    const delMsgs = this.db.prepare('DELETE FROM session_messages WHERE session_id = ?');
    const delSession = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    let deleted = 0;
    for (const id of ids) {
      delMsgs.run(id);
      const res = delSession.run(id);
      deleted += res.changes;
      if (this.savedCache?.sessionId === id) this.savedCache = null;
    }
    return deleted;
  }

  private trimToMax(): void {
    try {
      const total = (this.db.prepare('SELECT COUNT(*) AS c FROM sessions').get() as
        | { c: number }
        | undefined)?.c ?? 0;
      if (total <= this.maxSessions) return;
      const toDelete = total - this.maxSessions;
      const rows = this.db
        .prepare('SELECT id FROM sessions ORDER BY updatedAt ASC LIMIT ?')
        .all(toDelete) as Array<{ id: string }>;
      this.deleteSessionsByIds(rows.map((r) => r.id));
    } catch (e) {
      log.warn({ err: String(e) }, 'trimToMax failed; swallow');
    }
  }
}

function parseSessionCost(raw: string): ProviderCost[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as ProviderCost[];
  } catch {
    /* ignore */
  }
  return [];
}

function rowToSession(row: SessionRow, messages: Message[]): StoredSession {
  return {
    id: row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    title: row.title,
    messages,
    sessionCost: parseSessionCost(row.sessionCost),
  };
}

function parseLegacyMessages(raw: string): Message[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as Message[];
  } catch {
    /* ignore */
  }
  return [];
}

function parseMessagePayload(raw: string): Message | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Message;
    }
  } catch {
    /* ignore corrupt row */
  }
  return undefined;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * 分块序列化消息数组：每积累约 256KB 文本就让出一次事件循环，
 * 返回与 JSON.stringify(messages) 元素等价的逐条 JSON 字符串。
 */
async function stringifyMessagesChunked(messages: readonly Message[]): Promise<string[]> {
  const out: string[] = [];
  let pendingChars = 0;
  for (let i = 0; i < messages.length; i++) {
    const raw = JSON.stringify(messages[i]);
    const piece = raw === undefined ? 'null' : raw;
    out.push(piece);
    pendingChars += piece.length + 1;
    if (pendingChars >= STRINGIFY_YIELD_CHARS) {
      await yieldToEventLoop();
      pendingChars = 0;
    }
  }
  return out;
}

function contentSignaturePart(
  content: Message['content'],
): Pick<MessageSignature, 'contentKind' | 'contentValue' | 'contentJson'> {
  if (typeof content === 'string') {
    return { contentKind: 'string', contentValue: content };
  }
  if (content === null) {
    return { contentKind: 'null', contentValue: null };
  }
  return {
    contentKind: 'other',
    contentValue: null,
    contentJson: JSON.stringify(content) ?? 'undefined',
  };
}

function extraFieldsJson(msg: Message): string | undefined {
  const raw = msg as unknown as Record<string, unknown>;
  const extraKeys = Object.keys(raw)
    .filter((k) => !KNOWN_MESSAGE_KEYS.has(k))
    .sort();
  if (extraKeys.length === 0) return undefined;
  const extra: Record<string, unknown> = {};
  for (const k of extraKeys) extra[k] = raw[k];
  return JSON.stringify(extra);
}

function buildMessageSignature(msg: Message): MessageSignature {
  const parts = contentSignaturePart(msg.content);
  const toolCallsJson = msg.toolCalls === undefined
    ? undefined
    : (JSON.stringify(msg.toolCalls) ?? 'null');
  const extraJson = extraFieldsJson(msg);
  return {
    role: msg.role,
    ...parts,
    ...(toolCallsJson !== undefined ? { toolCallsJson } : {}),
    ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.reasoningContent !== undefined ? { reasoningContent: msg.reasoningContent } : {}),
    ...(msg.name !== undefined ? { name: msg.name } : {}),
    compacted: msg._compacted === true,
    reverted: (msg as unknown as Record<string, unknown>)._reverted === true,
    ...(extraJson !== undefined ? { extraJson } : {}),
  };
}

function messageMatchesSignature(msg: Message, sig: MessageSignature): boolean {
  if (msg.role !== sig.role) return false;
  const parts = contentSignaturePart(msg.content);
  if (parts.contentKind !== sig.contentKind) return false;
  if (parts.contentKind === 'string' && parts.contentValue !== sig.contentValue) return false;
  if (parts.contentKind === 'other' && parts.contentJson !== sig.contentJson) return false;
  const toolCallsJson = msg.toolCalls === undefined
    ? undefined
    : (JSON.stringify(msg.toolCalls) ?? 'null');
  if (toolCallsJson !== sig.toolCallsJson) return false;
  if (msg.toolCallId !== sig.toolCallId) return false;
  if (msg.reasoningContent !== sig.reasoningContent) return false;
  if (msg.name !== sig.name) return false;
  if ((msg._compacted === true) !== sig.compacted) return false;
  if (((msg as unknown as Record<string, unknown>)._reverted === true) !== sig.reverted) return false;
  if (extraFieldsJson(msg) !== sig.extraJson) return false;
  return true;
}

function messagesMatchPrefix(
  messages: readonly Message[],
  signatures: readonly MessageSignature[],
): boolean {
  if (messages.length < signatures.length) return false;
  for (let i = 0; i < signatures.length; i++) {
    const msg = messages[i];
    if (!msg || !messageMatchesSignature(msg, signatures[i]!)) return false;
  }
  return true;
}
