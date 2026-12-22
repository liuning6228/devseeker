/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SqliteWriteReservationTable,
  WriteScopeReservationTable,
} from '../../src/core/collab/write-reservation.js';
import { applyMigrations, openSqliteDatabase, type SqliteDatabaseLike } from '../../src/core/storage/sqlite-db.js';

describe('WriteScopeReservationTable', () => {
  it('阻断同一团队活跃任务的路径重叠', () => {
    const table = new WriteScopeReservationTable();
    expect(table.reserve({
      teamId: 't1',
      taskId: 'a',
      agentId: 'agent-a',
      scopes: ['src/core/task'],
    }).ok).toBe(true);
    const conflict = table.check('t1', 'b', 'src/core/task/loop.ts');
    expect(conflict).toMatchObject({ taskId: 'a', agentId: 'agent-a' });
    expect(table.check('t1', 'a', 'src/core/task/loop.ts')).toBeUndefined();
    expect(table.check('t2', 'b', 'src/core/task/loop.ts')).toBeUndefined();
  });

  it('release 后冲突消失，releaseAgentAllTeams 清理所有团队', () => {
    const table = new WriteScopeReservationTable();
    table.reserve({ teamId: 't1', taskId: 'a', agentId: 'agent-a', scopes: ['src'] });
    table.reserve({ teamId: 't2', taskId: 'b', agentId: 'agent-a', scopes: ['lib'] });
    table.release('t1', 'a');
    expect(table.check('t1', 'c', 'src/x.ts')).toBeUndefined();
    expect(table.check('t2', 'c', 'lib/x.ts')).toMatchObject({ taskId: 'b' });
    table.releaseAgentAllTeams('agent-a');
    expect(table.list('t2')).toEqual([]);
  });
});

describe('SqliteWriteReservationTable', () => {
  let dir: string;
  let db: SqliteDatabaseLike;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'write-reservation-'));
    db = await openSqliteDatabase({ dbPath: join(dir, 'test.sqlite') });
    applyMigrations(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('跨实例共享租约并检测重叠', () => {
    const a = new SqliteWriteReservationTable(db);
    const b = new SqliteWriteReservationTable(db);
    expect(a.reserve({
      teamId: 't1', taskId: 'a', agentId: 'agent-a', scopes: ['src/core/task'],
    }).ok).toBe(true);
    expect(b.check('t1', 'b', 'src/core/task/loop.ts'))
      .toMatchObject({ taskId: 'a', agentId: 'agent-a' });
    b.release('t1', 'a');
    expect(a.check('t1', 'b', 'src/core/task/loop.ts')).toBeUndefined();
  });

  it('lease 过期后自动回收，心跳可续租', () => {
    let now = 1_000;
    const table = new SqliteWriteReservationTable(db, 60_000, () => now);
    table.reserve({
      teamId: 't1', taskId: 'a', agentId: 'agent-a', scopes: ['src'], leaseMs: 5_000,
    });
    now = 7_000;
    expect(table.check('t1', 'b', 'src/x.ts')).toBeUndefined();

    table.reserve({
      teamId: 't1', taskId: 'a', agentId: 'agent-a', scopes: ['src'], leaseMs: 5_000,
    });
    now = 4_000;
    table.heartbeat('t1', 'a', 10_000);
    now = 9_000;
    expect(table.check('t1', 'b', 'src/x.ts')).toMatchObject({ taskId: 'a' });  });
});
