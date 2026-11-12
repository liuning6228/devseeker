/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * TeamStore —— 团队阶段与方案的持久化（`teams` 表）。
 *
 * 为什么不复用 ThreadStore：团队是「组织结构」，Thread 是「对话容器」。
 * 一个团队可以有 0 个 Thread（刚创建、还没聊），也可以有 N 个。
 *
 * 持久化的三个理由：
 * 1. 窗口重开后团队不能消失；
 * 2. `phase` 决定 UI 显示（是否有「开始组建」按钮）；
 * 3. `plan` 的版本号必须在重启后继续递增，否则会出现两个 v1。
 */

import type { SqliteDatabaseLike } from '../storage/sqlite-db.js';
import type { OrgPlan, TeamMemberRecord, TeamPhase, TeamSnapshot } from './team.js';

interface TeamRow {
  team_id: string;
  session_id: string;
  name: string;
  phase: string;
  leader_id: string;
  member_ids: string;
  plan_json: string | null;
  clarified: number;
  created_at: number;
  updated_at: number;
}

function rowToTeam(r: TeamRow): TeamSnapshot {
  // `member_ids` 列兼容两种格式：
  // - 旧：`["agent-1"]`（纯 id）
  // - 新：`[{ id, name, role, state }]`（带角色与创建状态）
  const raw = JSON.parse(r.member_ids) as Array<string | TeamMemberRecord>;
  const isRecords = raw.length > 0 && typeof raw[0] === 'object';
  const members = isRecords ? (raw as TeamMemberRecord[]) : undefined;
  const memberIds = isRecords
    ? (raw as TeamMemberRecord[]).map((m) => m.id)
    : (raw as string[]);

  return {
    teamId: r.team_id,
    sessionId: r.session_id,
    name: r.name,
    phase: r.phase as TeamPhase,
    leaderId: r.leader_id,
    memberIds,
    ...(members ? { members } : {}),
    ...(r.plan_json ? { plan: JSON.parse(r.plan_json) as OrgPlan } : {}),
    clarifiedOnce: r.clarified === 1,
  };
}

export interface CreateTeamInput {
  readonly teamId: string;
  readonly sessionId: string;
  readonly name: string;
  readonly leaderId: string;
  readonly now: number;
}

export class TeamStore {
  constructor(private readonly db: SqliteDatabaseLike) {}

  /**
   * 创建团队。
   *
   * **原子性要求（FR-2.6）**：`leaderId` 必填 —— 团队与主智能体同时诞生，
   * 否则用户创建完团队后没人可对话。
   *
   * 幂等：同 `teamId` 重复创建不覆盖（返回已存在的）。
   */
  create(input: CreateTeamInput): TeamSnapshot {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO teams
           (team_id, session_id, name, phase, leader_id, member_ids, plan_json, clarified, created_at, updated_at)
         VALUES (?, ?, ?, 'requirement', ?, '[]', NULL, 0, ?, ?)`,
      )
      .run(
        input.teamId,
        input.sessionId,
        input.name,
        input.leaderId,
        input.now,
        input.now,
      );
    const got = this.get(input.teamId);
    if (!got) throw new Error(`团队创建失败：${input.teamId}`);
    return got;
  }

  get(teamId: string): TeamSnapshot | undefined {
    const row = this.db
      .prepare(`SELECT * FROM teams WHERE team_id = ?`)
      .get(teamId) as TeamRow | undefined;
    return row ? rowToTeam(row) : undefined;
  }

  list(sessionId: string): TeamSnapshot[] {
    const rows = this.db
      .prepare(`SELECT * FROM teams WHERE session_id = ? ORDER BY updated_at DESC`)
      .all(sessionId) as TeamRow[];
    return rows.map(rowToTeam);
  }

  /**
   * v2.7.5 · 跨会话查询「执行中」的团队（按更新时间倒序）。
   *
   * 用途：重载窗口/新建会话后，旧会话里的团队在侧栏不可见；
   * 宿主用它决定是否自动恢复该会话，或给用户一条「切回」提示。
   */
  listExecutingAcrossSessions(limit = 20): TeamSnapshot[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM teams WHERE phase = 'executing' ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(Math.max(1, Math.floor(limit))) as TeamRow[];
    return rows.map(rowToTeam);
  }

  /** 保存完整快照（阶段 / 方案 / 成员 / 追问计数一次写完） */
  save(team: TeamSnapshot, now: number): void {
    this.db
      .prepare(
        `UPDATE teams
            SET phase = ?, member_ids = ?, plan_json = ?, clarified = ?, updated_at = ?
          WHERE team_id = ?`,
      )
      .run(
        team.phase,
        team.members ? JSON.stringify(team.members) : JSON.stringify(team.memberIds),
        team.plan ? JSON.stringify(team.plan) : null,
        team.clarifiedOnce ? 1 : 0,
        now,
        team.teamId,
      );
  }

  /** 删除团队（含成员解绑；真正的 agent 清理由调用方负责） */
  delete(teamId: string): void {
    this.db.prepare(`DELETE FROM teams WHERE team_id = ?`).run(teamId);
  }

  /**
   * v2.1.8 · 清空全部团队（「清除所有会话历史」时用）。
   *
   * 之前清历史只删了 `sessions` 与协作线程，`teams` 行会残留，
   * 侧栏重新拉取时旧团队又会回来。
   */
  deleteAll(): number {
    const before = this.db.prepare(`SELECT COUNT(*) AS n FROM teams`).get() as { n: number };
    this.db.prepare(`DELETE FROM teams`).run();
    return before.n;
  }
}
