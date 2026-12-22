/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * v3.3.0 · 团队交付验证分级（纯函数）。
 *
 * T0 文档/无代码；T1 普通代码；T2 跨模块/接口；T3 高风险（鉴权/DB/迁移/发布等）。
 */

import { isPathInScope, normalizeRelPath } from './scope-guard.js';

export type VerificationTier = 0 | 1 | 2 | 3;

export const HIGH_RISK_PATH_RE =
  /(^|\/)(auth|security|migrations?|db|database|release|deploy|permissions?|secrets?|\.github)(\/|$)|(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|Dockerfile)$/i;

const DOCS_PATH_RE = /\.(md|mdx|txt|rst)$|^docs?\//i;

export function classifyVerificationTier(input: {
  readonly changedFiles: readonly string[];
  readonly interfaces?: readonly string[];
  readonly testCommand?: string;
  readonly prompt?: string;
}): VerificationTier {
  const files = [...new Set(input.changedFiles.map((f) => f.replace(/\\/g, '/')))];
  const prompt = input.prompt ?? '';
  const interfaces = input.interfaces ?? [];
  if (
    files.some((f) => HIGH_RISK_PATH_RE.test(f))
    || /(?:security|auth|permission|migration|database\s*schema|release|deploy)/i.test(prompt)
  ) {
    return 3;
  }
  if (interfaces.length > 0) return 2;
  if (files.length > 0) {
    if (files.every((f) => DOCS_PATH_RE.test(f))) return 0;
    const topDirs = new Set(files.map((f) => f.split('/')[0] ?? f));
    if (topDirs.size > 1) return 2;
    return 1;
  }
  return input.testCommand ? 1 : 0;
}

export interface VerifyScopeEvaluation {
  readonly scopeOk: boolean;
  /** 既不在成员写作用域、也不在 Leader 代改豁免中的文件 */
  readonly outOfScope: readonly string[];
  /** 越出成员作用域，但已由 Leader 显式认领/代改的豁免文件 */
  readonly exempted: readonly string[];
  /** 工作区外文件（如 /tmp 产物）：不参与成员写作用域判定，但必须由 Leader 显式认领 */
  readonly externalFiles: readonly string[];
  /** 工作区外且未被 leaderOwnedPaths 认领的文件（导致 scope 失败） */
  readonly externalUnapproved: readonly string[];
}

/** v3.9.4 · 归一化后的路径是否在工作区之外（../ 逃逸或绝对路径）。 */
export function isWorkspaceExternalPath(relPath: string): boolean {
  const p = normalizeRelPath(relPath);
  return p === '..' || p.startsWith('../') || p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

/** v3.9.4 · 把变更文件拆分工作区内/外：git diff / tier / 指纹只用内部文件。 */
export function partitionVerifyFiles(changedFiles: readonly string[]): {
  internal: string[];
  external: string[];
} {
  const internal: string[] = [];
  const external: string[] = [];
  const seen = new Set<string>();
  for (const file of changedFiles) {
    const normalized = normalizeRelPath(file);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (isWorkspaceExternalPath(normalized)) external.push(normalized);
    else internal.push(normalized);
  }
  return { internal, external };
}

/**
 * v3.9.3 · 验证 scope 判定（纯函数）。
 *
 * 线上故障：Leader 代改越界配置（package.json/tsconfig 等）后，成员证据里包含这些文件，
 * 旧实现只看成员 scope → scope=fail 永久不通过，Leader 反复 verify_task/accept 空转。
 * 现在允许把「确认由 Leader 代改的文件」作为显式豁免，同时把仍越界的文件单独列出。
 */
export function evaluateVerifyScope(input: {
  readonly changedFiles: readonly string[];
  readonly allowedScope: readonly string[];
  readonly leaderOwnedPaths?: readonly string[];
}): VerifyScopeEvaluation {
  const changed = Array.from(new Set(
    input.changedFiles.map((f) => normalizeRelPath(f)).filter(Boolean),
  ));
  if (changed.length === 0) {
    return { scopeOk: true, outOfScope: [], exempted: [], externalFiles: [], externalUnapproved: [] };
  }
  const allowed = input.allowedScope ?? [];
  const exceptions = new Set(
    (input.leaderOwnedPaths ?? []).map((f) => normalizeRelPath(f)).filter(Boolean),
  );
  const outOfScope: string[] = [];
  const exempted: string[] = [];
  const externalFiles: string[] = [];
  const externalUnapproved: string[] = [];
  for (const file of changed) {
    // v3.9.4 · 工作区外文件不按成员 scope 判定，但必须由 Leader 显式在 leaderOwnedPaths 认领；
    // 未认领的外部写入仍判 scope 失败，避免越界/外泄被静默放行。
    if (isWorkspaceExternalPath(file)) {
      externalFiles.push(file);
      if (exceptions.has(file)) {
        exempted.push(file);
      } else {
        externalUnapproved.push(file);
      }
      continue;
    }
    if (isPathInScope(file, allowed)) continue;
    if (exceptions.has(file)) {
      exempted.push(file);
    } else {
      outOfScope.push(file);
    }
  }
  return {
    scopeOk: outOfScope.length === 0 && externalUnapproved.length === 0,
    outOfScope,
    exempted,
    externalFiles,
    externalUnapproved,
  };
}
