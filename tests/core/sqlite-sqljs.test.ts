/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * sql.js 回退路径测试（生产实际路径）
 *
 * 生产 VSIX 的 better-sqlite3 与 VS Code Electron ABI 不匹配时会降级到 sql.js。
 * 通过 DEVSEEKER_SQLITE_FORCE_SQLJS=1 强制走该路径，覆盖：
 *   - 异步 debounce 落盘（不 close 也能在磁盘看到数据）
 *   - close() 最终同步落盘
 *   - 共享连接释放后再打开可读回数据
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import {
  openSqliteDatabase,
  closeAllSharedSqliteDatabases,
} from '../../src/core/storage/sqlite-db.js';
import { makeTempDir } from '../helpers/tmp.js';

const KEY = 'DEVSEEKER_SQLITE_FORCE_SQLJS';
let previous: string | undefined;

beforeAll(() => {
  previous = process.env[KEY];
  process.env[KEY] = '1';
});

afterAll(async () => {
  await closeAllSharedSqliteDatabases();
  if (previous === undefined) delete process.env[KEY];
  else process.env[KEY] = previous;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readCountWithNative(dbPath: string, table: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
  } finally {
    db.close();
  }
}

describe('sql.js 回退路径', () => {
  it('强制后端为 sql.js', async () => {
    const dir = await makeTempDir('sqljs-force-');
    const db = await openSqliteDatabase({ dbPath: path.join(dir, 'force.sqlite') });
    expect(db.backend).toBe('sql.js');
    db.close();
  });

  it('写入后 debounce 自动落盘（未 close 也可从磁盘读到）', async () => {
    const dir = await makeTempDir('sqljs-debounce-');
    const dbPath = path.join(dir, 'debounce.sqlite');
    const db = await openSqliteDatabase({ dbPath });
    db.exec('CREATE TABLE IF NOT EXISTS probe(x INTEGER)');
    db.prepare('INSERT INTO probe(x) VALUES(?)').run(1);

    // debounce 1s + export/写盘：给足余量
    await sleep(2_500);
    expect(readCountWithNative(dbPath, 'probe')).toBe(1);
    db.close();
  });

  it('close() 同步落盘，释放共享连接后可读回数据', async () => {
    const dir = await makeTempDir('sqljs-close-');
    const dbPath = path.join(dir, 'close.sqlite');
    const db = await openSqliteDatabase({ dbPath });
    db.exec('CREATE TABLE IF NOT EXISTS probe(x INTEGER)');
    db.prepare('INSERT INTO probe(x) VALUES(?)').run(7);
    db.close();

    const reopened = await openSqliteDatabase({ dbPath });
    const row = reopened.prepare('SELECT COUNT(*) AS c FROM probe').get() as { c: number };
    expect(row.c).toBe(1);
    reopened.close();
  });

  it('连续写入合并为一次 debounce，最终包含全部行', async () => {
    const dir = await makeTempDir('sqljs-batch-');
    const dbPath = path.join(dir, 'batch.sqlite');
    const db = await openSqliteDatabase({ dbPath });
    db.exec('CREATE TABLE IF NOT EXISTS probe(x INTEGER)');
    for (let i = 0; i < 100; i++) {
      db.prepare('INSERT INTO probe(x) VALUES(?)').run(i);
    }
    db.close();
    expect(readCountWithNative(dbPath, 'probe')).toBe(100);
  });

  it('在途写盘时 close 返回 Promise，await 后包含关库前最后一次写入', async () => {
    const dir = await makeTempDir('sqljs-close-inflight-');
    const dbPath = path.join(dir, 'inflight.sqlite');
    const db = await openSqliteDatabase({ dbPath });
    db.exec('CREATE TABLE IF NOT EXISTS probe(x INTEGER)');

    const original = fsp.writeFile.bind(fsp);
    let markWriteStarted: () => void = () => undefined;
    const writeStarted = new Promise<void>((resolve) => {
      markWriteStarted = resolve;
    });
    const spy = vi.spyOn(fsp, 'writeFile').mockImplementation((async (
      ...args: Parameters<typeof fsp.writeFile>
    ) => {
      markWriteStarted();
      await sleep(800);
      return original(...args);
    }) as typeof fsp.writeFile);

    try {
      db.prepare('INSERT INTO probe(x) VALUES(?)').run(1);
      // 等到异步写盘真正开始（writeFile 被延迟，仍处于在途），避免依赖定时器抖动
      await writeStarted;
      db.prepare('INSERT INTO probe(x) VALUES(?)').run(2);

      const closing = db.close();
      expect(closing).toBeInstanceOf(Promise);
      await closing;
    } finally {
      spy.mockRestore();
    }

    // 最终快照必须包含 close 前的第二次写入，不能被在途旧快照覆盖
    expect(readCountWithNative(dbPath, 'probe')).toBe(2);
  });
});
