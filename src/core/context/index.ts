/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Context 模块 barrel（W8）
 */

export {
  ContextManager,
  estimateTokens,
  estimateTextTokens,
  groupTurns,
  decideCompression,
  buildMechanicalSummary,
  type ContextManagerOptions,
  type CompressionLevel,
  type CompressResult,
  type MessageTurn,
} from './manager.js';
