/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Context 模块 barrel（W8）
 */

export { CompactionLock } from './compaction-lock.js';
export { TokenUsageCalibrator } from './token-calibrator.js';
export {
  ContextManager,
  estimateTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  estimateRequestTokens,
  groupTurns,
  decideCompression,
  buildMechanicalSummary,
  summarizeMessagesWithProvider,
  type ContextManagerOptions,
  type CompressionLevel,
  type CompressResult,
  type MessageTurn,
} from './manager.js';
