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
import { createReviewRound } from '../../src/core/collab/review-round.js';
import { ReviewRoundStore } from '../../src/core/collab/review-round-store.js';

function makeRound(id = 'r1', status: 'collecting' | 'summarizing' | 'tasks_published' = 'collecting') {
  const r = createReviewRound({
    roundId: id,
    sessionId: 's1',
    teamId: 't1',
    threadKey: 'group--review-t1',
    initiator: { id: 'm1', name: 'Agent-1', role: 'worker' },
    closerId: 'leader',
    topic: '评审',
    expectedOutcome: 'tasks',
    participants: [{ id: 'm2', name: 'Agent-2' }],
    deadlineAt: 9999,
    now: 1000,
  });
  r.status = status;
  return r;
}

describe('ReviewRoundStore', () => {
  let dir: string;
  let db: SqliteDatabaseLike;
  let store: ReviewRoundStore;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'review-rounds-'));
    db = await openSqliteDatabase({ dbPath: join(dir, 'test.sqlite') });
    applyMigrations(db);
    store = new ReviewRoundStore(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('create/get/update round', () => {
    const r = makeRound();
    expect(store.create(r)).toBe(true);
    const got = store.get('r1')!;
    expect(got.topic).toBe('评审');
    expect(got.initiator.name).toBe('Agent-1');

    got.status = 'summarizing';
    got.missing = [{ id: 'm2', name: 'Agent-2' }];
    got.updatedAt = 2000;
    expect(store.update(got)).toBe(true);
    const updated = store.get('r1')!;
    expect(updated.status).toBe('summarizing');
    expect(updated.missing?.[0]?.name).toBe('Agent-2');
  });

  it('lists active rounds by team/thread/session and ignores closed', () => {
    store.create(makeRound('r1'));
    store.create(makeRound('r2', 'summarizing'));
    store.create(makeRound('r3', 'tasks_published'));
    expect(store.listActiveByTeam('t1').map((r) => r.roundId)).toEqual(['r1', 'r2']);
    expect(store.listActiveByThread('group--review-t1').map((r) => r.roundId)).toEqual(['r1', 'r2']);
    expect(store.listActiveBySession('s1').map((r) => r.roundId)).toEqual(['r1', 'r2']);
  });

  it('schema v9 is idempotent', () => {
    expect(() => applyMigrations(db)).not.toThrow();
    expect(store.get('missing')).toBeUndefined();
  });
});
