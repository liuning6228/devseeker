/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 团队级测试互斥（v3.4.0）
 *
 * 多个成员同时跑 vitest/jest/npm test 会互相拖慢，甚至让 Leader 误判“卡住”。
 * 这里提供纯内存的团队级锁：同一团队同一时刻只允许一个成员启动重型测试。
 *
 * 纯状态机 + 纯函数，便于单测；由 panel 在 bash 工具守卫/结算时调用。
 */

export interface TeamTestLockEntry {
  readonly teamId: string;
  readonly agentId: string;
  readonly ownerName: string;
  readonly command: string;
  readonly acquiredAt: number;
}

export type TeamTestLockAcquireResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly owner: string; readonly command: string; readonly heldMs: number };

const DEFAULT_TTL_MS = 20 * 60_000;

/** 保守识别“会占用大量资源”的测试命令；避免把 git commit -m "test" 误判。 */
export function isHeavyTestCommand(command: string): boolean {
  const cmd = String(command ?? '').trim();
  if (!cmd) return false;
  // vitest / jest / mocha 直接调用（含 npx / node_modules/.bin）
  if (/(^|[;&|]\s*|\s)(npx\s+|node_modules\/\.bin\/)?(vitest|jest|mocha)\b/i.test(cmd)) {
    return true;
  }
  // 包管理器 test 脚本
  if (/(^|[;&|]\s*|\s)(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/i.test(cmd)) {
    return true;
  }
  return false;
}

export class TeamTestLock {
  private readonly held = new Map<string, TeamTestLockEntry>();

  /**
   * 尝试为团队获取测试锁。
   *
   * 同一 agent 重入视为成功；锁超过 ttl 视为过期（防止异常退出后永久卡死）。
   */
  acquire(
    teamId: string,
    agentId: string,
    ownerName: string,
    command: string,
    now = Date.now(),
    ttlMs = DEFAULT_TTL_MS,
  ): TeamTestLockAcquireResult {
    if (!teamId || !agentId) return { ok: true };
    const existing = this.held.get(teamId);
    if (existing) {
      const heldMs = Math.max(0, now - existing.acquiredAt);
      if (existing.agentId !== agentId && heldMs <= ttlMs) {
        return {
          ok: false,
          owner: existing.ownerName,
          command: existing.command,
          heldMs,
        };
      }
      if (existing.agentId === agentId) return { ok: true };
    }
    this.held.set(teamId, {
      teamId,
      agentId,
      ownerName,
      command: String(command ?? '').slice(0, 300),
      acquiredAt: now,
    });
    return { ok: true };
  }

  release(teamId: string, agentId: string): void {
    const existing = this.held.get(teamId);
    if (existing && existing.agentId === agentId) this.held.delete(teamId);
  }

  releaseAgent(teamId: string, agentId: string): void {
    this.release(teamId, agentId);
  }

  get(teamId: string): TeamTestLockEntry | undefined {
    return this.held.get(teamId);
  }

  /** 测试/排障用：当前持有的团队数。 */
  size(): number {
    return this.held.size;
  }
}
