/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  findWriteScopeConflicts,
  normalizeWriteScope,
  validateTaskDependencies,
  writeScopesOverlap,
} from '../../src/core/collab/task-graph.js';

describe('task-graph', () => {
  it('拒绝缺失、重复、自依赖和环', () => {
    const existing = [
      { taskId: 'a', blockedBy: [] },
      { taskId: 'b', blockedBy: ['a'] },
    ];
    expect(validateTaskDependencies(existing, { taskId: 'c', blockedBy: ['missing'] }))
      .toEqual([expect.objectContaining({ code: 'missing' })]);
    expect(validateTaskDependencies(existing, { taskId: 'c', blockedBy: ['a', 'a'] }))
      .toEqual([expect.objectContaining({ code: 'duplicate' })]);
    expect(validateTaskDependencies(existing, { taskId: 'c', blockedBy: ['c'] }))
      .toEqual([expect.objectContaining({ code: 'self' })]);
    expect(validateTaskDependencies(existing, { taskId: 'c', blockedBy: ['b'] }))
      .toEqual([]);
  });

  it('检测依赖环', () => {
    const existing = [
      { taskId: 'a', blockedBy: ['b'] },
      { taskId: 'b', blockedBy: ['a'] },
    ];
    expect(validateTaskDependencies(existing, { taskId: 'c', blockedBy: ['a'] }))
      .toEqual([expect.objectContaining({ code: 'cycle' })]);
  });

  it('规范化写作用域并检测重叠', () => {
    expect(normalizeWriteScope('./src/core/')).toBe('src/core');
    expect(normalizeWriteScope('/abs/path')).toBeUndefined();
    expect(normalizeWriteScope('src/../secret')).toBeUndefined();
    expect(writeScopesOverlap('src/core', 'src/core/agent.ts')).toBe(true);
    expect(writeScopesOverlap('src/core', 'src/ui')).toBe(false);
  });

  it('只对活跃任务报告写作用域冲突', () => {
    const conflicts = findWriteScopeConflicts([
      { taskId: 'done', state: 'done', writeScopes: ['src/core'] },
      { taskId: 'active', state: 'running', writeScopes: ['src/core/task'] },
    ], ['src/core/task/loop.ts']);
    expect(conflicts).toEqual([
      { taskId: 'active', candidateScope: 'src/core/task/loop.ts', existingScope: 'src/core/task' },
    ]);
  });
});
