/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 *
 * 本地 embedding 模型的输入前缀必须跟训练口径一致：
 * - E5：query/passage 分别加 `query: ` / `passage: `
 * - BGE：passage 不加前缀；query 用对应检索 instruction
 */

export type EmbedInputKind = 'passage' | 'query';

export function embedInputPrefix(modelId: string, kind: EmbedInputKind): string {
  const model = String(modelId ?? '').toLowerCase();
  if (model.includes('bge')) {
    if (kind !== 'query') return '';
    return model.includes('zh')
      ? '为这个句子生成表示以用于检索相关文章：'
      : 'Represent this sentence for searching relevant passages: ';
  }
  return kind === 'query' ? 'query: ' : 'passage: ';
}
