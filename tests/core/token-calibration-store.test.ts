/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, openSqliteDatabase, type SqliteDatabaseLike } from '../../src/core/storage/sqlite-db.js';
import { TokenCalibrationStore } from '../../src/core/context/token-calibration-store.js';

describe('TokenCalibrationStore', () => {
  let dir: string;
  let db: SqliteDatabaseLike;
  let store: TokenCalibrationStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'token-calibration-'));
    db = await openSqliteDatabase({ dbPath: join(dir, 'test.sqlite') });
    applyMigrations(db);
    store = new TokenCalibrationStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('按 provider/model 保存并覆盖', () => {
    store.save({ providerId: 'deepseek:llm:L1', model: 'flash', ratio: 1.8, samples: 3, updatedAt: 100 });
    expect(store.load('deepseek:llm:L1', 'flash')).toMatchObject({ ratio: 1.8, samples: 3 });

    store.save({ providerId: 'deepseek:llm:L1', model: 'flash', ratio: 2.1, samples: 4, updatedAt: 200 });
    expect(store.load('deepseek:llm:L1', 'flash')).toMatchObject({ ratio: 2.1, samples: 4 });
    expect(store.load('deepseek:llm:L1', 'pro')).toBeUndefined();
  });

  it('reset 只删除对应 provider/model', () => {
    store.save({ providerId: 'p', model: 'm1', ratio: 1.5, samples: 2, updatedAt: 100 });
    store.save({ providerId: 'p', model: 'm2', ratio: 1.7, samples: 2, updatedAt: 100 });
    store.reset('p', 'm1');
    expect(store.load('p', 'm1')).toBeUndefined();
    expect(store.load('p', 'm2')?.ratio).toBe(1.7);
  });
});
