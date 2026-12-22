/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 用 provider 返回的真实 promptTokens 校准本地字符估算。
 *
 * 单个样本容易受缓存/工具 schema 影响，因此使用 EWMA；
 * ratio=1 表示本地估算与 provider 一致。
 */
export interface TokenUsageCalibratorSnapshot {
  readonly ratio: number;
  readonly samples: number;
}

export interface TokenUsageCalibratorOptions {
  ratio?: number;
  samples?: number;
  onChange?: (snapshot: TokenUsageCalibratorSnapshot) => void;
}

export class TokenUsageCalibrator {
  private ratioValue = 1;
  private samples = 0;
  private readonly onChange?: (snapshot: TokenUsageCalibratorSnapshot) => void;

  constructor(options: TokenUsageCalibratorOptions = {}) {
    if (typeof options.ratio === 'number' && Number.isFinite(options.ratio) && options.ratio > 0) {
      this.ratioValue = Math.max(0.25, Math.min(4, options.ratio));
    }
    if (typeof options.samples === 'number' && Number.isFinite(options.samples) && options.samples > 0) {
      this.samples = Math.floor(options.samples);
    }
    this.onChange = options.onChange;
  }

  record(estimatedTokens: number, actualPromptTokens: number): void {
    if (!(estimatedTokens > 0) || !(actualPromptTokens > 0)) return;
    const observed = actualPromptTokens / estimatedTokens;
    if (!Number.isFinite(observed) || observed <= 0) return;
    // 限制极端离群值，避免一次异常 usage 让压缩阈值失真。
    const clamped = Math.max(0.25, Math.min(4, observed));
    this.ratioValue = this.samples === 0
      ? clamped
      : this.ratioValue * 0.8 + clamped * 0.2;
    this.samples++;
    this.onChange?.(this.snapshot());
  }

  ratio(): number {
    return this.ratioValue;
  }

  scale(tokens: number): number {
    if (!Number.isFinite(tokens) || tokens <= 0) return 0;
    return Math.max(1, Math.round(tokens * this.ratioValue));
  }

  samplesCount(): number {
    return this.samples;
  }

  snapshot(): TokenUsageCalibratorSnapshot {
    return { ratio: this.ratioValue, samples: this.samples };
  }

  reset(): void {
    this.ratioValue = 1;
    this.samples = 0;
    this.onChange?.(this.snapshot());
  }
}
