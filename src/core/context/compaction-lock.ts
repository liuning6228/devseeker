/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 单 history 压缩互斥锁。
 *
 * 自动压缩、字节压力摘要和后续手动压缩共享同一把锁：
 * 任何时刻只允许一个压缩事务改写 history。
 */
export class CompactionLock {
  private owner: string | undefined;

  tryAcquire(owner: string): boolean {
    if (this.owner !== undefined) return false;
    this.owner = owner;
    return true;
  }

  release(owner: string): void {
    if (this.owner === owner) this.owner = undefined;
  }

  currentOwner(): string | undefined {
    return this.owner;
  }

  isActive(): boolean {
    return this.owner !== undefined;
  }
}
