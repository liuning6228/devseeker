/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * W11.7 · Reranker —— 基于路径/关键词的重排 fallback
 *
 * 设计目标：
 * - 不依赖外部重排模型，纯本地、0 网络、O(n*k) 成本可控。
 * - 用于对 `CodebaseIndex.search` 输出做二次打分：拉高与查询关键词
 *   在路径/正文中重合度高的候选，抑制纯向量命中但实际无关的噪声。
 *
 * 评分公式：
 *   finalScore = baseScore * (1 + pathBoost + textBoost) * penaltyFactor
 * 其中：
 *   pathBoost = 0.30 * 每个命中关键词（上限 0.60）
 *   textBoost = min(0.50, 0.05 * 关键词在文本中出现次数)
 *   penaltyFactor：路径含 "test"/"spec" 时 ×0.90（除非查询本身带这些词）
 *
 * 约束：
 * - 关键词最小长度 2；停用词剔除。
 * - 英文/标识符按空白、标点、下划线与驼峰切分（`getUserById` → `get/user/by/id`）。
 * - 中文/日文/韩文连续文字**不再整句当一个 token**（M5-U1：整句永远匹配不上任何
 *   路径或正文 → 中文查询的重排强度恒为 0），改为保留短整词 + 全部 bigram。
 * - 关键词按 IDF 加权：候选集里普遍出现的词（如「代码」）自动降权，
 *   少见但区分度高的词（如「鉴权」「Reranker」）提权。
 * - 输入顺序无关，返回按 finalScore 降序。
 */

export interface Rankable {
  filePath: string;
  text: string;
  score: number;
  /** 可选结构化元数据：命中 chunk 所属符号 */
  symbol?: string;
}

export interface RerankOptions {
  /** 关键词最小长度，默认 2 */
  minKeywordLen?: number;
  /** 最终返回 top-N；默认保留全部 */
  topK?: number;
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'is', 'are',
  'was', 'were', 'be', 'been', 'at', 'by', 'with', 'from', 'that', 'this',
  'it', 'as', 'how', 'what', 'where', 'why', 'when', 'do', 'does', 'did',
  '的', '是', '在', '和', '与', '了', '吗', '呢', '一个', '怎么', '如何',
]);

/** CJK（中日韩）字符检测：这些语言没有空格分词，必须走 bigram */
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
/** 连续 CJK 整段保留的最大长度（超过这个长度说明是自然语句，整段作关键词无效） */
const MAX_WHOLE_CJK_LEN = 6;
/** 关键词总数上限：防止长需求文档把重排成本推高 */
const MAX_KEYWORDS = 24;

/** 内部：按规则去重后写入关键词表 */
function pushKeyword(out: string[], seen: Set<string>, word: string, minLen: number): void {
  if (word.length < minLen) return;
  if (STOPWORDS.has(word)) return;
  if (seen.has(word)) return;
  seen.add(word);
  out.push(word);
}

/** 从查询字符串中抽取关键词（小写化，去停用词，去重）
 *
 * M5-U1：中文按 bigram 切分，标识符按驼峰/下划线拆分。
 */
export function extractKeywords(query: string, minLen = 2): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  // 先按非字母/数字/下划线切分（保留原大小写，供驼峰拆分使用）
  const raw = query.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);

  for (const token of raw) {
    if (CJK_RE.test(token)) {
      const chars = Array.from(token);
      // 短整词（如「用户登录」）保留：路径里可能就是这四个字
      if (chars.length <= MAX_WHOLE_CJK_LEN) pushKeyword(out, seen, token.toLowerCase(), minLen);
      // bigram：中文没有空格，二字组合是可检索的最小语义单元
      for (let i = 0; i + 1 < chars.length; i++) {
        pushKeyword(out, seen, (chars[i] + chars[i + 1]).toLowerCase(), minLen);
      }
      if (out.length >= MAX_KEYWORDS) break;
      continue;
    }

    // 拉丁/标识符：整词 + 下划线段 + 驼峰段
    const whole = token.toLowerCase();
    pushKeyword(out, seen, whole, minLen);
    for (const part of token.split('_')) {
      if (!part) continue;
      pushKeyword(out, seen, part.toLowerCase(), minLen);
      for (const seg of part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) {
        if (seg) pushKeyword(out, seen, seg.toLowerCase(), minLen);
      }
    }
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out.slice(0, MAX_KEYWORDS);
}

/** 关键词类型权重：中文 bigram 区分度低于完整英文标识符 */
function keywordWeight(kw: string): number {
  if (CJK_RE.test(kw)) return kw.length <= 2 ? 0.55 : 0.7;
  if (kw.length <= 3) return 0.85;
  return 1;
}

/** 统计 needle 在 hay 中出现次数（简单 indexOf 滑动，无正则）。 */
function countOccurrences(hay: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  while (from <= hay.length - needle.length) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) break;
    count++;
    from = idx + needle.length;
  }
  return count;
}

/**
 * 对候选列表做关键词/路径重排。
 * 不修改入参；返回新数组。
 */
export function keywordRerank<T extends Rankable>(
  query: string,
  candidates: readonly T[],
  opts: RerankOptions = {},
): T[] {
  const keywords = extractKeywords(query, opts.minKeywordLen ?? 2);
  if (keywords.length === 0 || candidates.length === 0) {
    return candidates.slice().sort((a, b) => b.score - a.score);
  }

  const queryHasTestWord = keywords.some((k) => k === 'test' || k === 'spec');

  // M5-U1 · IDF：在候选集里普遍出现的词对“谁更相关”没有信息量，必须降权。
  const haystacks = candidates.map((c) =>
    `${c.filePath}\n${c.symbol ?? ''}\n${c.text}`.toLowerCase());
  const weights = new Map<string, number>();
  for (const kw of keywords) {
    let df = 0;
    for (const hay of haystacks) {
      if (hay.includes(kw)) df++;
    }
    const idf = Math.log(1 + candidates.length / (1 + df)) / Math.log(1 + candidates.length);
    weights.set(kw, keywordWeight(kw) * (0.5 + 0.5 * idf));
  }

  const scored = candidates.map((c) => {
    const pathLower = `${c.filePath} ${c.symbol ?? ''}`.toLowerCase();
    // 正文单独计频：haystacks 只用于算 df（路径 + 正文），不能拿它算正文词频
    const textLower = c.text.toLowerCase();

    // path boost：每个关键词命中一次路径，记 +0.30（封顶 0.60）
    let pathScore = 0;
    for (const kw of keywords) {
      if (pathLower.includes(kw)) pathScore += 0.3 * (weights.get(kw) ?? 1);
    }
    const pathBoost = Math.min(0.6, pathScore);

    // text boost：按权重累计关键词在正文的出现次数
    let textScore = 0;
    for (const kw of keywords) {
      textScore += countOccurrences(textLower, kw) * (weights.get(kw) ?? 1);
    }
    const textBoost = Math.min(0.5, 0.05 * textScore);

    // test 目录略降权，除非用户明确问 test
    const isTest =
      !queryHasTestWord &&
      /(^|[\\/])(tests?|specs?|__tests__)([\\/]|$)|\.test\.|\.spec\./.test(pathLower);
    const penalty = isTest ? 0.9 : 1.0;

    // 余弦分数可以为负：乘法 boost 会让负分更负（关键词命中反而降排名）。
    // 正分按比例放大，负分改为小幅加性加分。
    const adjusted = c.score >= 0
      ? c.score * (1 + pathBoost + textBoost)
      : c.score + (pathBoost + textBoost) * 0.1;
    const finalScore = adjusted * penalty;
    return { cand: c, finalScore };
  });

  scored.sort((a, b) => b.finalScore - a.finalScore);
  const topN = opts.topK !== undefined ? scored.slice(0, opts.topK) : scored;
  return topN.map((s) => ({ ...s.cand, score: s.finalScore }));
}
