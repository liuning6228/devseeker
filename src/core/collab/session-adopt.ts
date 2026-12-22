/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 认领「没有会话时创建的协作数据」（v2.3.1）
 *
 * ## 现象
 *
 * 用户先点「新建团队」、再发第一条消息时，团队在侧栏**永久不出现**，
 * 看起来就是“点了创建但什么都没创建”。
 *
 * ## 成因
 *
 * UI 在没有会话时会给协作请求兜底 `sessionId = 'default'`（`App.tsx` 的
 * `sidebarSessionId`）。但第一条消息一到，`startTask` 会新建一个 `s-xxx` 会话；
 * 此后宿主全按新 id 读写，写在 `'default'` 下的团队/线程/事件再也没人查。
 *
 * ## 策略
 *
 * 只认领「时间早于/等于会话起点」的行：这些数据在本会话存在之前产生，
 * 只可能属于本次工作；用户之后**加载更早的旧会话**时，孤儿数据时间更晚，
 * 不会被误抢。
 *
 * ## 三个刻意的实现选择（评审后修正）
 *
 * 1. **不按 `teams` 门控**：三张表各自按自己的条件迁移。旧实现只在“有孤儿团队”
 *    时才动线程，一旦团队先迁移成功、线程那次失败，线程就永久锁死在 `'default'`。
 * 2. **不建事务、改为迁移后复核**：本仓库 sql.js 的 `SqlJsStmt.run` 会**吞掉异常**
 *    并返回 `changes: 0`（`storage/sqlite-db.ts`），事务里也感知不到失败。
 *    所以用「迁移前计数 - 迁移后计数」判断真实迁移量，并把剩余量回给调用方
 *    以便下次重试（本函数幂等）。
 * 3. **连带迁移进度快照**：`meta['progress.<teamId>']` 的 JSON 里存着 `sessionId`，
 *    `readProgressSnapshot` 会校验它；不同步改写的话，认领后进度区是空的。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';

/** 「没有会话」时协作数据的临时归属桶 */
export const ORPHAN_SESSION_ID = 'default';

export interface AdoptResult {
  /** 本次真正改挂的条数 */
  readonly teams: number;
  readonly threads: number;
  readonly events: number;
  /** 连带改写的进度快照数 */
  readonly progress: number;
  /** 迁移后仍留在 default 桶里的行数（>0 表示有失败，需重试） */
  readonly remaining: number;
}

const EMPTY: AdoptResult = { teams: 0, threads: 0, events: 0, progress: 0, remaining: 0 };

/**
 * 解析协作数据该归属哪个会话。
 *
 * 宿主有会话就以宿主为准（UI 传来的 id 可能是过期的 `'default'` 兜底值）；
 * 宿主没有会话时才采信 UI 传来的真实 id。
 *
 * 单独抽成纯函数是为了能单测——这条优先级错了会导致“数据写对但读不到”。
 */
export function resolveCollabSessionId(
  hostSessionId: string | undefined,
  preferred?: string,
): string {
  if (hostSessionId) return hostSessionId;
  return preferred && preferred !== ORPHAN_SESSION_ID ? preferred : ORPHAN_SESSION_ID;
}

const countOf = (db: SqliteDatabaseLike, sql: string, ...args: unknown[]): number => {
  const row = db.prepare(sql).get(...args) as { n: number } | undefined;
  return row?.n ?? 0;
};

/**
 * 把 `session_id='default'` 且时间不晚于会话起点的协作数据改挂到该会话。
 *
 * 幂等：迁移过的行 `session_id` 不再是 `'default'`，重复调用只做一次 COUNT。
 */
export function adoptOrphanCollabData(
  db: SqliteDatabaseLike,
  input: { readonly sessionId: string; readonly sessionCreatedAt: number },
): AdoptResult {
  const { sessionId, sessionCreatedAt } = input;
  if (!sessionId || sessionId === ORPHAN_SESSION_ID) return EMPTY;

  const T = `session_id = '${ORPHAN_SESSION_ID}'`;
  const before = {
    teams: countOf(db, `SELECT COUNT(*) AS n FROM teams WHERE ${T} AND created_at <= ?`, sessionCreatedAt),
    threads: countOf(db, `SELECT COUNT(*) AS n FROM threads WHERE ${T} AND created_at <= ?`, sessionCreatedAt),
    events: countOf(db, `SELECT COUNT(*) AS n FROM work_events WHERE ${T} AND ts <= ?`, sessionCreatedAt),
  };
  if (before.teams + before.threads + before.events === 0) {
    // v2.3.5 · 什么都没认领就不改任何东西。
    // 旧实现这里仍无条件跑 migrateProgressSnapshots，会把“被时间守卫拦下的团队”的
    // 进度快照强行改到本会话，使该团队在两边都读不出进度（快照原值丢失）。
    return EMPTY;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE teams SET session_id = ? WHERE ${T} AND created_at <= ?`)
      .run(sessionId, sessionCreatedAt);
    db.prepare(`UPDATE threads SET session_id = ? WHERE ${T} AND created_at <= ?`)
      .run(sessionId, sessionCreatedAt);
    db.prepare(`UPDATE work_events SET session_id = ? WHERE ${T} AND ts <= ?`)
      .run(sessionId, sessionCreatedAt);
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch { /* rollback best effort */ }
    throw e;
  }

  const after = {
    teams: countOf(db, `SELECT COUNT(*) AS n FROM teams WHERE ${T} AND created_at <= ?`, sessionCreatedAt),
    threads: countOf(db, `SELECT COUNT(*) AS n FROM threads WHERE ${T} AND created_at <= ?`, sessionCreatedAt),
    events: countOf(db, `SELECT COUNT(*) AS n FROM work_events WHERE ${T} AND ts <= ?`, sessionCreatedAt),
  };

  return {
    teams: before.teams - after.teams,
    threads: before.threads - after.threads,
    events: before.events - after.events,
    progress: migrateProgressSnapshots(db, sessionId),
    remaining: after.teams + after.threads + after.events,
  };
}

/**
 * 把进度快照里内嵌的 `sessionId='default'` 改写为目标会话。
 *
 * `readProgressSnapshot()` 会校验 `sessionId` 是否匹配，不改写则认领后恢复不出进度。
 * 全部是 `meta` 表的小 JSON，量级为团队数，代价可忽略。
 */
function migrateProgressSnapshots(db: SqliteDatabaseLike, sessionId: string): number {
  const rows = db
    .prepare(`SELECT key, value FROM meta WHERE key LIKE ?`)
    .all('progress.%') as Array<{ key: string; value: string }>;
  let moved = 0;
  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.value) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.sessionId !== ORPHAN_SESSION_ID) continue;

    // v2.3.5 · 只改“团队确实已挂到本会话”的那些。
    // 否则被时间守卫拦在 'default' 里的团队，其进度快照会被搬到当前会话，
    // 结果两边都 readProgressSnapshot 失败（快照原值丢了）。
    const teamId = typeof parsed.teamId === 'string' ? parsed.teamId : '';
    if (!teamId) continue;
    const owned = db
      .prepare(`SELECT 1 AS ok FROM teams WHERE team_id = ? AND session_id = ?`)
      .get(teamId, sessionId) as { ok: number } | undefined;
    if (!owned) continue;

    parsed.sessionId = sessionId;
    try {
      db.prepare(`UPDATE meta SET value = ? WHERE key = ?`).run(JSON.stringify(parsed), row.key);
      moved++;
    } catch {
      /* 单条失败不影响其它；下次重试会再扫一遍 */
    }
  }
  return moved;
}
