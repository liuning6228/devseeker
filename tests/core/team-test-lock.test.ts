/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { TeamTestLock, isHeavyTestCommand } from '../../src/core/collab/team-test-lock.js';

describe('isHeavyTestCommand', () => {
  it('识别常见测试命令', () => {
    for (const cmd of [
      'npx vitest run',
      'vitest run tests/core/a.test.ts',
      'npm test',
      'npm run test -- --watch=false',
      'pnpm test',
      'yarn test',
      'node_modules/.bin/jest --runInBand',
      'cd app && npx jest src/x.test.ts',
    ]) {
      expect(isHeavyTestCommand(cmd), cmd).toBe(true);
    }
  });

  it('不误判普通命令/git 提交信息', () => {
    for (const cmd of [
      'git status',
      'git commit -m "test fix"',
      'grep -rn "vitest" src',
      'cat package.json',
      'npm run build',
    ]) {
      expect(isHeavyTestCommand(cmd), cmd).toBe(false);
    }
  });
});

describe('TeamTestLock', () => {
  it('同一团队只允许一个成员持有；同成员重入成功', () => {
    const lock = new TeamTestLock();
    expect(lock.acquire('t1', 'm1', 'Agent-1', 'npx vitest run', 1000).ok).toBe(true);
    expect(lock.acquire('t1', 'm2', 'Agent-2', 'npm test', 2000)).toEqual({
      ok: false,
      owner: 'Agent-1',
      command: 'npx vitest run',
      heldMs: 1000,
    });
    expect(lock.acquire('t1', 'm1', 'Agent-1', 'vitest run', 3000).ok).toBe(true);
  });

  it('不同团队互不影响', () => {
    const lock = new TeamTestLock();
    expect(lock.acquire('t1', 'm1', 'A', 'vitest run', 1).ok).toBe(true);
    expect(lock.acquire('t2', 'm2', 'B', 'vitest run', 1).ok).toBe(true);
    expect(lock.size()).toBe(2);
  });

  it('release 只释放持有者；过期锁可被其他成员接管', () => {
    const lock = new TeamTestLock();
    lock.acquire('t1', 'm1', 'A', 'vitest run', 1000);
    lock.release('t1', 'm2');
    expect(lock.get('t1')?.agentId).toBe('m1');
    lock.release('t1', 'm1');
    expect(lock.get('t1')).toBeUndefined();

    lock.acquire('t1', 'm1', 'A', 'vitest run', 1000);
    expect(lock.acquire('t1', 'm2', 'B', 'vitest run', 1000 + 21 * 60_000).ok).toBe(true);
  });
});
