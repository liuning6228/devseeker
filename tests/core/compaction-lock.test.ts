/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { CompactionLock } from '../../src/core/context/compaction-lock.js';

describe('CompactionLock', () => {
  it('同一时刻只允许一个压缩事务', () => {
    const lock = new CompactionLock();
    expect(lock.tryAcquire('semantic-byte')).toBe(true);
    expect(lock.tryAcquire('mechanical-heavy')).toBe(false);
    expect(lock.currentOwner()).toBe('semantic-byte');
    expect(lock.isActive()).toBe(true);
  });

  it('只有持有者能释放，释放后可再次获取', () => {
    const lock = new CompactionLock();
    expect(lock.tryAcquire('a')).toBe(true);
    lock.release('b');
    expect(lock.isActive()).toBe(true);
    lock.release('a');
    expect(lock.isActive()).toBe(false);
    expect(lock.tryAcquire('b')).toBe(true);
  });
});
