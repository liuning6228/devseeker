/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队任务依赖图与写作用域（v3.6.2）。
 *
 * 纯函数：不读写 DB，供任务派发、任务板和测试共用。
 */

export interface TaskGraphNode {
  readonly taskId: string;
  readonly blockedBy: readonly string[];
  readonly state?: string;
}

export interface TaskGraphIssue {
  readonly code: 'self' | 'duplicate' | 'missing' | 'cycle';
  readonly message: string;
}

export interface TaskCandidate {
  readonly taskId: string;
  readonly blockedBy: readonly string[];
  readonly state?: string;
}

export interface WriteScopeTask {
  readonly taskId: string;
  readonly state?: string;
  readonly writeScopes: readonly string[];
}

export interface WriteScopeConflict {
  readonly taskId: string;
  readonly candidateScope: string;
  readonly existingScope: string;
}

const INACTIVE_STATES = new Set(['done', 'accepted', 'failed', 'cancelled', 'in_review', 'deleted']);

/** 校验候选任务的直接依赖：自依赖/重复/缺失/环。 */
export function validateTaskDependencies(
  existing: readonly TaskGraphNode[],
  candidate: TaskCandidate,
): TaskGraphIssue[] {
  const issues: TaskGraphIssue[] = [];
  const seen = new Set<string>();
  for (const id of candidate.blockedBy) {
    if (id === candidate.taskId) {
      issues.push({ code: 'self', message: `任务 ${candidate.taskId} 不能依赖自身` });
      continue;
    }
    if (seen.has(id)) {
      issues.push({ code: 'duplicate', message: `任务 ${candidate.taskId} 重复依赖 ${id}` });
    }
    seen.add(id);
  }
  const nodes = new Map(existing.map((node) => [node.taskId, node]));
  for (const id of candidate.blockedBy) {
    if (id === candidate.taskId) continue;
    const node = nodes.get(id);
    if (!node || node.state === 'deleted') {
      issues.push({ code: 'missing', message: `依赖任务 ${id} 不存在或已删除` });
    }
  }
  if (issues.length > 0) return issues;

  nodes.set(candidate.taskId, candidate);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dep of nodes.get(id)?.blockedBy ?? []) {
      if (visit(dep)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  if (visit(candidate.taskId)) {
    issues.push({ code: 'cycle', message: `任务 ${candidate.taskId} 的依赖形成环` });
  }
  return issues;
}

/** 规范化工作区相对路径；绝对路径/.. 越界返回 undefined。 */
export function normalizeWriteScope(scope: string): string | undefined {
  let value = scope.trim().replace(/\\/g, '/');
  if (!value) return undefined;
  if (value.startsWith('/') || /^[A-Za-z]:\//.test(value)) return undefined;
  value = value.replace(/^\.\/+/, '').replace(/\/+$/, '');
  const parts = value.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part === '..')) return undefined;
  return parts.join('/');
}

/** 两个路径是否为同一目录或祖先/后代关系。 */
export function writeScopesOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** 找出候选写作用域与活跃任务的冲突（advisory，不阻断）。 */
export function findWriteScopeConflicts(
  existing: readonly WriteScopeTask[],
  candidateScopes: readonly string[],
): WriteScopeConflict[] {
  const candidate = candidateScopes
    .map(normalizeWriteScope)
    .filter((scope): scope is string => !!scope);
  const conflicts: WriteScopeConflict[] = [];
  for (const task of existing) {
    if (task.state && INACTIVE_STATES.has(task.state)) continue;
    for (const rawScope of task.writeScopes) {
      const existingScope = normalizeWriteScope(rawScope);
      if (!existingScope) continue;
      for (const scope of candidate) {
        if (writeScopesOverlap(scope, existingScope)) {
          conflicts.push({ taskId: task.taskId, candidateScope: scope, existingScope });
        }
      }
    }
  }
  return conflicts;
}
