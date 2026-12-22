/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 工作事件存储（`work_events` 表）—— 双泳道时间线的「工作」一岸。
 *
 * ## 为什么不记每个工具调用
 *
 * `tool_call` 一类的细粒度事件量大（一次任务几百上千条），
 * 写库会明显拖慢主循环，而用户真正关心的是**决策节点**：
 *
 * | type | 何时写 | 用户在时间线上看到 |
 * |---|---|---|
 * | `phase_change` | 需求沟通 → 方案 → 执行 | 「进入执行阶段」 |
 * | `plan_change` | 方案改版 | 「方案 v2：去掉前端」 |
 * | `decision` | Leader 裁决子 agent 请示 | 「接口签名保留旧版」 |
 * | `blocker` | 升级到人的阻塞 | 「等待确认：删除表」 |
 * | `steering` | 用户追加指令生效 | 「你的话在第 8 轮生效」 |
 *
 * `tool_call` 保留在枚举里但不主动写 —— 将来看需要再开。
 *
 * ## 因果关系
 *
 * `triggerMessageIds` 记录「哪几条消息导致了这次计划变更」（BR-6）。
 * 这是时间线能把两条泳道对齐的唯一依据。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type { WorkEvent, WorkEventType } from './types.js';

interface EventRow {
  event_id: string;
  session_id: string;
  agent_id: string;
  type: string;
  ts: number;
  turn: number;
  payload: string;
  trigger_msgs: string | null;
}

function rowToEvent(r: EventRow): WorkEvent {
  return {
    eventId: r.event_id,
    sessionId: r.session_id,
    agentId: r.agent_id,
    type: r.type as WorkEventType,
    ts: r.ts,
    turn: r.turn,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
    ...(r.trigger_msgs ? { triggerMessageIds: JSON.parse(r.trigger_msgs) as string[] } : {}),
  };
}

/** 追加事件的输入（eventId 由调用方生成，保证幂等重放不重复） */
export interface AppendWorkEventInput {
  readonly eventId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly type: WorkEventType;
  readonly ts: number;
  readonly turn?: number;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly triggerMessageIds?: readonly string[];
}

export class WorkEventStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  /**
   * 追加一条事件。
   *
   * 幂等：同一 `eventId` 重复写入不产生第二行（重放安全）。
   */
  append(input: AppendWorkEventInput): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO work_events
           (event_id, session_id, agent_id, type, ts, turn, payload, trigger_msgs)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.eventId,
        input.sessionId,
        input.agentId,
        input.type,
        input.ts,
        input.turn ?? 0,
        JSON.stringify(input.payload ?? {}),
        input.triggerMessageIds ? JSON.stringify(input.triggerMessageIds) : null,
      );
  }

  /** 按时间正序读取某会话的事件（时间线渲染用） */
  list(sessionId: string, opts: { limit?: number } = {}): WorkEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM work_events
          WHERE session_id = ?
          ORDER BY ts ASC
          ${opts.limit ? 'LIMIT ?' : ''}`,
      )
      .all(...(opts.limit ? [sessionId, opts.limit] : [sessionId])) as EventRow[];
    return rows.map(rowToEvent);
  }

  /** 某会话的事件总数 */
  count(sessionId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM work_events WHERE session_id = ?`)
      .get(sessionId) as { n: number } | undefined;
    return row?.n ?? 0;
  }
}

/**
 * 生成事件 id（调用方负责保证唯一）。
 *
 * 用「类型 + 时间 + 随机」而非纯递增：跨重启不会撞号。
 */
export function makeEventId(type: WorkEventType, now: number): string {
  return `evt-${type}-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
