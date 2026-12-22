/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * node:sqlite 后端测试
 *
 * VS Code Electron Node 与打包的 better-sqlite3 ABI 不一致时，优先使用宿主自带的
 * `node:sqlite`（DatabaseSync）：同 ABI、直接读写磁盘，避免 sql.js 整库内存副本。
 * 通过 DEVSEEKER_SQLITE_FORCE_NODE_SQLITE=1 覆盖该路径。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as path from 'node:path';
import {
  openSqliteDatabase,
  closeAllSharedSqliteDatabases,
  CURRENT_SCHEMA_VERSION,
  type SqliteDatabaseLike,
} from '../../src/core/storage/sqlite-db.js';
import { makeTempDir } from '../helpers/tmp.js';

const FORCE_NODE = 'DEVSEEKER_SQLITE_FORCE_NODE_SQLITE';
const FORCE_SQLJS = 'DEVSEEKER_SQLITE_FORCE_SQLJS';
let prevNode: string | undefined;
let prevSqlJs: string | undefined;

beforeAll(() => {
  prevNode = process.env[FORCE_NODE];
  prevSqlJs = process.env[FORCE_SQLJS];
  process.env[FORCE_NODE] = '1';
  delete process.env[FORCE_SQLJS];
});

afterAll(async () => {
  await closeAllSharedSqliteDatabases();
  if (prevNode === undefined) delete process.env[FORCE_NODE];
  else process.env[FORCE_NODE] = prevNode;
  if (prevSqlJs === undefined) delete process.env[FORCE_SQLJS];
  else process.env[FORCE_SQLJS] = prevSqlJs;
});

async function openNodeDb(prefix: string): Promise<{ db: SqliteDatabaseLike; dbPath: string }> {
  const dir = await makeTempDir(prefix);
  const dbPath = path.join(dir, 'node.sqlite');
  const db = await openSqliteDatabase({ dbPath });
  return { db, dbPath };
}

describe('node:sqlite 后端', () => {
  it('后端选择为 node:sqlite，CRUD 正常', async () => {
    const { db } = await openNodeDb('node-crud-');
    if (db.backend !== 'node:sqlite') {
      // 宿主 Node 过低时允许跳过（CI 老版本）
      db.close();
      return;
    }
    db.exec('CREATE TABLE IF NOT EXISTS probe(x INTEGER, flag TEXT)');
    db.prepare('INSERT INTO probe(x, flag) VALUES(?, ?)').run(1, true);
    db.prepare('INSERT INTO probe(x, flag) VALUES(?, ?)').run(2, undefined);
    expect(db.prepare('SELECT COUNT(*) AS c FROM probe').get()).toMatchObject({ c: 2 });
    expect(db.prepare('SELECT x FROM probe ORDER BY x').all()).toEqual([{ x: 1 }, { x: 2 }]);
    db.close();
  });

  it('事务、iterate 与 PRAGMA 可用', async () => {
    const { db } = await openNodeDb('node-tx-');
    if (db.backend !== 'node:sqlite') {
      db.close();
      return;
    }
    db.exec('CREATE TABLE IF NOT EXISTS tx(x INTEGER)');
    db.exec('BEGIN');
    db.prepare('INSERT INTO tx(x) VALUES(?)').run(1);
    db.prepare('INSERT INTO tx(x) VALUES(?)').run(2);
    db.exec('COMMIT');
    const seen: number[] = [];
    for (const row of db.prepare('SELECT x FROM tx ORDER BY x').iterate() as Iterable<{ x: number }>) {
      seen.push(row.x);
    }
    expect(seen).toEqual([1, 2]);

    db.pragma('user_version = 7');
    const version = db.pragma('user_version') as Array<{ user_version: number }>;
    expect(version[0]?.user_version).toBe(7);
    db.close();
  });

  it('迁移后 user_version 为 CURRENT_SCHEMA_VERSION', async () => {
    const { db } = await openNodeDb('node-schema-');
    if (db.backend !== 'node:sqlite') {
      db.close();
      return;
    }
    const version = db.pragma('user_version') as Array<{ user_version: number }>;
    expect(version[0]?.user_version).toBe(CURRENT_SCHEMA_VERSION);
    db.close();
  });

  it('close 后重新打开可读回数据（实时落盘）', async () => {
    const { db, dbPath } = await openNodeDb('node-persist-');
    if (db.backend !== 'node:sqlite') {
      db.close();
      return;
    }
    db.exec('CREATE TABLE IF NOT EXISTS persist(x INTEGER)');
    db.prepare('INSERT INTO persist(x) VALUES(?)').run(42);
    db.close();

    const again = await openSqliteDatabase({ dbPath });
    expect(again.backend).toBe('node:sqlite');
    expect(again.prepare('SELECT x FROM persist').get()).toMatchObject({ x: 42 });
    again.close();
  });
});
