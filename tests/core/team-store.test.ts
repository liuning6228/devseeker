/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  InMemoryDb,
  applyMigrations,
  openSqliteDatabase,
  type SqliteDatabaseLike,
} from '../../src/core/storage/sqlite-db.js';
import { TeamStore } from '../../src/core/collab/team-store.js';
import { approvePlan, beginPlanning, revisePlan, type OrgPlan } from '../../src/core/collab/team.js';

const PLAN_BASE = {
  goal: '重构支付模块',
  rationale: '三条线并行',
  parallelism: 2,
  members: [
    { name: 'Agent-1', role: '后端实现', duty: '通道适配', reason: '后端最复杂' },
    { name: 'Agent-2', role: '质量验证', duty: '回归用例', reason: '跨线验证' },
  ],
};

describe('TeamStore（P4 数据层）', () => {
  let db: SqliteDatabaseLike;
  let store: TeamStore;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-team-'));
    const opened = await openSqliteDatabase({ dbPath: join(tmpDir, 't.sqlite') });
    if (opened instanceof InMemoryDb) throw new Error('SQLite 不可用');
    db = opened;
    applyMigrations(db);
    store = new TeamStore(db);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('迁移 v4 建出 teams 表', () => {
    const rows = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
      .all() as Array<{ name: string }>;
    expect(rows.map((r) => r.name)).toContain('teams');
  });

  it('create：团队与主智能体同时诞生（FR-2.6 原子性）', () => {
    const t = store.create({
      teamId: 'alpha', sessionId: 's1', name: 'Alpha', leaderId: 'leader', now: 1000,
    });
    expect(t.leaderId).toBe('leader');
    expect(t.phase).toBe('requirement');
    expect(t.memberIds).toEqual([]);
    expect(t.plan).toBeUndefined();
  });

  it('create 幂等：同 teamId 不覆盖', () => {
    store.create({ teamId: 'alpha', sessionId: 's1', name: 'Alpha', leaderId: 'leader', now: 1000 });
    const again = store.create({
      teamId: 'alpha', sessionId: 's1', name: '改名了', leaderId: 'other', now: 2000,
    });
    expect(again.name).toBe('Alpha');
    expect(again.leaderId).toBe('leader');
  });

  it('save 持久化阶段与方案', () => {
    let t = store.create({
      teamId: 'alpha', sessionId: 's1', name: 'Alpha', leaderId: 'leader', now: 1000,
    });
    t = beginPlanning(t);
    t = revisePlan(t, PLAN_BASE);
    store.save(t, 2000);

    const loaded = store.get('alpha')!;
    expect(loaded.phase).toBe('planning');
    expect(loaded.plan?.version).toBe(1);
    expect(loaded.plan?.members).toHaveLength(2);
  });

  it('方案版本号跨重启继续递增（不会出现两个 v1）', () => {
    let t = store.create({
      teamId: 'alpha', sessionId: 's1', name: 'Alpha', leaderId: 'leader', now: 1000,
    });
    t = beginPlanning(t);
    t = revisePlan(t, PLAN_BASE);
    store.save(t, 2000);

    // 模拟重启：新建 store 实例读同一库
    const store2 = new TeamStore(db);
    const reloaded = store2.get('alpha')!;
    const revised = revisePlan(reloaded, { ...PLAN_BASE, rationale: '去掉质量线', members: PLAN_BASE.members.slice(0, 1) });
    expect(revised.plan?.version).toBe(2);
  });

  it('approvePlan 后 phase = executing 且持久化', () => {
    let t = store.create({
      teamId: 'alpha', sessionId: 's1', name: 'Alpha', leaderId: 'leader', now: 1000,
    });
    t = beginPlanning(t);
    t = revisePlan(t, PLAN_BASE);
    t = approvePlan(t);
    store.save(t, 3000);
    expect(store.get('alpha')!.phase).toBe('executing');
  });

  it('clarifiedOnce 持久化', () => {
    let t = store.create({
      teamId: 'alpha', sessionId: 's1', name: 'Alpha', leaderId: 'leader', now: 1000,
    });
    t = { ...t, clarifiedOnce: true };
    store.save(t, 2000);
    expect(store.get('alpha')!.clarifiedOnce).toBe(true);
  });

  it('list 按 updated_at 倒序', () => {
    store.create({ teamId: 'a', sessionId: 's1', name: 'A', leaderId: 'la', now: 1000 });
    store.create({ teamId: 'b', sessionId: 's1', name: 'B', leaderId: 'lb', now: 1000 });
    const tb = store.get('b')!;
    store.save({ ...tb, phase: 'planning' }, 5000);
    expect(store.list('s1').map((t) => t.teamId)).toEqual(['b', 'a']);
  });

  it('list 只返回本 session 的团队（跨团队隔离）', () => {
    store.create({ teamId: 'a', sessionId: 's1', name: 'A', leaderId: 'la', now: 1 });
    store.create({ teamId: 'b', sessionId: 's2', name: 'B', leaderId: 'lb', now: 1 });
    expect(store.list('s1')).toHaveLength(1);
    expect(store.list('s1')[0]?.teamId).toBe('a');
  });

  it('delete 移除团队', () => {
    store.create({ teamId: 'a', sessionId: 's1', name: 'A', leaderId: 'la', now: 1 });
    store.delete('a');
    expect(store.get('a')).toBeUndefined();
  });

  it('get 不存在的团队返回 undefined', () => {
    expect(store.get('nope')).toBeUndefined();
  });
});

describe('TeamStore.deleteAll（v2.1.8 清历史时清团队）', () => {
  let db: SqliteDatabaseLike;
  let tmpDir: string;
  let store: TeamStore;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-team-delall-'));
    db = await openSqliteDatabase({ dbPath: join(tmpDir, 'team.sqlite') });
    if (db instanceof InMemoryDb) throw new Error('SQLite 不可用');
    applyMigrations(db);
    store = new TeamStore(db);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('清空全部并返回删除条数', () => {
    store.create({ teamId: 't1', sessionId: 's1', name: 'A', leaderId: 'l1', now: 1 });
    store.create({ teamId: 't2', sessionId: 's2', name: 'B', leaderId: 'l2', now: 2 });
    expect(store.deleteAll()).toBe(2);
    expect(store.list('s1')).toHaveLength(0);
    expect(store.list('s2')).toHaveLength(0);
  });

  it('空表 → 返回 0', () => {
    expect(store.deleteAll()).toBe(0);
  });
});

describe('TeamStore · listExecutingAcrossSessions（v2.7.5）', () => {
  let db: SqliteDatabaseLike;
  let store: TeamStore;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ds-team-x-'));
    const opened = await openSqliteDatabase({ dbPath: join(tmpDir, 't.sqlite') });
    if (opened instanceof InMemoryDb) throw new Error('SQLite 不可用');
    db = opened;
    applyMigrations(db);
    store = new TeamStore(db);
  });

  afterEach(() => {
    try { db?.close(); } catch { /* ignore */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('只返回 executing，且按 updated_at 倒序（跨会话）', () => {
    store.create({ teamId: 'a', sessionId: 's1', name: 'A', leaderId: 'l1', now: 1 });
    store.create({ teamId: 'b', sessionId: 's2', name: 'B', leaderId: 'l2', now: 2 });
    store.create({ teamId: 'c', sessionId: 's3', name: 'C', leaderId: 'l3', now: 3 });
    const plan: OrgPlan = { ...PLAN_BASE, version: 1, createdAt: 1 } as OrgPlan;
    // a/c → executing；b 保持 requirement
    store.save({ ...store.get('a')!, phase: 'executing', plan }, 10);
    store.save({ ...store.get('c')!, phase: 'executing', plan }, 30);

    const got = store.listExecutingAcrossSessions();
    expect(got.map((t) => t.teamId)).toEqual(['c', 'a']);
    expect(got.every((t) => t.phase === 'executing')).toBe(true);

    expect(store.listExecutingAcrossSessions(1).map((t) => t.teamId)).toEqual(['c']);
  });
});
