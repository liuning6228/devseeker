/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 成员受限写的作用域守卫（v1.6 · FR-11.1 R1 / 架构 §7.2）
 *
 * ## 规则
 *
 * - 团队成员的编辑类工具默认可用，但每次调用都要过 `scope` 校验；
 * - `scope` 为空或缺省 → **只读**（全部写调用被拒，退化为“专家顾问”）；
 * - `scope` 命中 → 放行；越界 → 拒绝并让调用方把原因回给模型/上报 Leader；
 * - `scope` 支持目录前缀与简单 glob（`*` 单段、`**` 任意段）。
 *
 * ## 为什么不在这里判断“成员身份”
 *
 * 身份与 scope 的绑定在方案批准时完成（`OrgPlanMember.scope` → `TeamMemberRecord.scope`），
 * 运行时只负责“路径是否在给定范围内”。这样这个模块是纯函数，可单独测试。
 */

import * as path from 'node:path';
// v1.6 · 写工具名单复用单一事实源，避免新增编辑工具时 checkWriteScope 静默放行
import { EDIT_TOOL_NAMES, isEditTool } from '../tools/edit-tools.js';

/** 写类工具名（与 `EDIT_TOOL_NAMES` 对齐；bash 不在其中，另由 allowBashWrite 控制） */
export const WRITE_TOOL_NAMES: readonly string[] = [...EDIT_TOOL_NAMES];

export function isWriteTool(name: string): boolean {
  return isEditTool(String(name ?? '').toLowerCase());
}

/** 归一化 scope 条目：反斜杠转 `/`、折叠重复斜杠、去掉 `./` 与尾部 `/` */
export function normalizeScopeEntry(raw: string): string {
  let s = String(raw ?? '').trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/{2,}/g, '/');
  s = s.replace(/\/+$/, '');
  return s;
}

/** 归一化相对路径（用于比较） */
export function normalizeRelPath(raw: string): string {
  let s = String(raw ?? '').trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/{2,}/g, '/');
  return s;
}

/** 把一条 scope 规则转成正则（目录前缀或简单 glob） */
function scopeToRegExp(entry: string): RegExp {
  const p = normalizeScopeEntry(entry);
  const hasGlob = /[*?]/.test(p);

  let re = '^';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!;
    if (ch === '*') {
      if (p[i + 1] === '*') {
        re += '.*';
        i++;
        // `**/` 允许匹配零层目录
        if (p[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      re += '[^/]';
      continue;
    }
    re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // 无通配符 → 目录前缀（`src/core` 命中 `src/core/a.ts`）
  re += hasGlob ? '$' : '(?:/.*)?$';
  return new RegExp(re);
}

/**
 * 相对路径是否命中 scope。
 *
 * 兼容两种情况：斜杠风格、目录前缀；`scope` 为空 → 永远 false。
 */
export function isPathInScope(relPath: string, scope: readonly string[]): boolean {
  if (!scope || scope.length === 0) return false;
  const p = normalizeRelPath(relPath);
  if (!p) return false;
  return scope.some((entry) => scopeToRegExp(entry).test(p));
}

/**
 * 从工具调用参数里提取待写路径。
 *
 * 不同的编辑工具字段名不同，这里统一成数组；解析不到返回空数组（调用方保守拒绝）。
 */
export function extractWriteTargets(
  name: string,
  args: Record<string, unknown> | undefined,
): string[] {
  if (!isWriteTool(name) || !args) return [];
  const out: string[] = [];
  for (const key of ['file_path', 'path', 'target_file'] as const) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  // search_replace 的部分调用会带多个文件（未来扩展）；这里只取主路径
  return Array.from(new Set(out));
}

/** 把绝对路径转成相对工作区根的路径；无法相对化时原样返回 */
export function toWorkspaceRelPath(filePath: string, workspaceRoot?: string): string {
  const p = String(filePath ?? '').trim();
  if (!p) return '';
  if (!workspaceRoot) return normalizeRelPath(p);
  const rel = path.relative(workspaceRoot, path.resolve(workspaceRoot, p));
  // 跳出工作区（`../x`）时保留 `..`，让 scope 匹配自然失败
  return normalizeRelPath(rel);
}

/**
 * 校验一次写调用。
 *
 * @returns `null` = 放行；否则为拒绝原因（可直接回给模型）
 */
export function checkWriteScope(input: {
  readonly name: string;
  readonly args: Record<string, unknown> | undefined;
  readonly scope: readonly string[] | undefined;
  readonly workspaceRoot?: string;
}): string | null {
  if (!isWriteTool(input.name)) return null;

  const scope = (input.scope ?? []).map(normalizeScopeEntry).filter(Boolean);
  if (scope.length === 0) {
    return `写作用域为空：当前成员只读，请把改动建议交给主智能体执行（工具 ${input.name}）`;
  }

  const targets = extractWriteTargets(input.name, input.args);
  if (targets.length === 0) {
    return `无法从参数中解析待写路径，已保守拒绝（工具 ${input.name}）`;
  }

  for (const target of targets) {
    const rel = toWorkspaceRelPath(target, input.workspaceRoot);
    if (!isPathInScope(rel, scope)) {
      return `越界写：${rel || target} 不在你的作用域（${scope.join('、')}）内，已拒绝`;
    }
  }
  return null;
}

/**
 * v2.6 · 成员读面 deny-list（设计 §7.2「成员的读权限也要有边界」）。
 *
 * 写有 scope 兜底，读却曾完全开放：成员可以 `read_file .env`、翻 `.git/config`
 * 里的 token、或读其他会话的 `.devseeker/memories.jsonl`。这里按**路径形状**拒绝，
 * 与成员身份无关（所有团队成员一致），命中即回原因给模型。
 *
 * 只覆盖带显式路径参数的读工具；`search_codebase` 之类的语义检索不在名单内
 * （它的结果由索引侧决定，路径级拦截在工具层做反而容易误伤）。
 */
export const MEMBER_READ_DENY: readonly string[] = [
  // 密钥/环境变量
  '.env',
  '.env.*',
  '**/.env',
  '**/.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/id_rsa',
  '**/id_ed25519',
  '**/.npmrc',
  '**/.netrc',
  // 版本库内部（remote URL 里可能带 token）
  '.git',
  '.git/**',
  '**/.git',
  '**/.git/**',
  // 本扩展的私有数据（记忆 / checkpoint / 审计）
  '.devseeker',
  '.devseeker/**',
  '**/.devseeker',
  '**/.devseeker/**',
];

/** 能带显式路径参数的读工具（其余读工具不受 deny-list 约束） */
const READ_PATH_TOOLS = new Set(['read_file', 'list_dir', 'grep_code']);

/**
 * 校验一次读调用是否落在 deny-list 内。
 *
 * @returns `null` = 放行；否则为拒绝原因（可直接回给模型）
 */
export function checkReadDeny(input: {
  readonly name: string;
  readonly args: Record<string, unknown> | undefined;
  readonly workspaceRoot?: string;
}): string | null {
  const name = String(input.name ?? '').toLowerCase();
  if (!READ_PATH_TOOLS.has(name) || !input.args) return null;
  const raw = input.args['file_path'] ?? input.args['path'] ?? input.args['target_file'];
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const rel = toWorkspaceRelPath(raw.trim(), input.workspaceRoot);
  const hit = MEMBER_READ_DENY.some((entry) => scopeToRegExp(entry).test(rel));
  if (!hit) return null;
  return `禁止读取：${rel} 属于成员读面 deny-list（密钥/版本库/扩展私有数据），请改为向主智能体说明需要什么`;
}

/**
 * 同一文件的写锁（v1.6 · §7.2「同一文件同一时刻只允许一个成员写」）。
 *
 * 当前 Q-8=A 是串行调度，锁主要用于“未来并行 / 同一轮多 Agent”时兜底；
 * v2.6 已接入子代理写路径（`runner.ts` 的 `toolGuard` 加锁、`onToolSettled` 释放），
 * 独立成类便于单测与后续接入。
 */
export class WriteLockTable {
  private readonly locks = new Map<string, string>();

  /** 尝试加锁；返回 `owner` 表示被他人占用 */
  acquire(target: string, owner: string): { ok: boolean; owner?: string } {
    const key = normalizeRelPath(target);
    const cur = this.locks.get(key);
    if (cur && cur !== owner) return { ok: false, owner: cur };
    this.locks.set(key, owner);
    return { ok: true };
  }

  release(target: string, owner: string): void {
    const key = normalizeRelPath(target);
    if (this.locks.get(key) === owner) this.locks.delete(key);
  }

  releaseOwner(owner: string): void {
    for (const [k, v] of this.locks) {
      if (v === owner) this.locks.delete(k);
    }
  }

  reset(): void {
    this.locks.clear();
  }

  get size(): number {
    return this.locks.size;
  }
}
