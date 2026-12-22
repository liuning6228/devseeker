/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * codeHints 检索冷却器（Phase 2）
 *
 * 融合检索底层 embedding 超时/故障时，连续每轮都等 2–3s 只会拖慢 buildSystemPrompt；
 * 失败后冻结一段时间，期间直接跳过 codeHints，避免热路径反复超时。
 */

export interface HintsCooldownOptions {
  /** 超时后的冷却时间（ms），默认 120000 */
  timeoutCooldownMs?: number;
  /** 其它错误后的冷却时间（ms），默认 60000 */
  errorCooldownMs?: number;
}

export class HintsCooldown {
  private readonly timeoutCooldownMs: number;
  private readonly errorCooldownMs: number;
  private until = 0;
  private failures = 0;

  constructor(opts: HintsCooldownOptions = {}) {
    this.timeoutCooldownMs = Math.max(0, opts.timeoutCooldownMs ?? 120_000);
    this.errorCooldownMs = Math.max(0, opts.errorCooldownMs ?? 60_000);
  }

  isCoolingDown(now = Date.now()): boolean {
    return now < this.until;
  }

  recordFailure(isTimeout: boolean, now = Date.now()): number {
    this.failures += 1;
    const base = isTimeout ? this.timeoutCooldownMs : this.errorCooldownMs;
    // 连续失败适度加倍冷却，避免故障期间每 1-2 分钟仍反复阻塞一轮
    const multiplier = Math.min(4, this.failures);
    const cooldown = base * multiplier;
    this.until = now + cooldown;
    return cooldown;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.until = 0;
  }

  getFailureCount(): number {
    return this.failures;
  }
}
