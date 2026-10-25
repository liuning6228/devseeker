/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-6 · 本地 ONNX 嵌入模型档位（治 C7 检索底座）
 *
 * 背景：0.9.9 之前 local-bert 只有单一硬编码模型 `multilingual-e5-small`（384 维），
 * 中文代码库/中文注释的召回明显弱于中文优化模型（C7）。这里把「用哪个本地模型」
 * 从散落的字符串常量收敛成**单一事实源**的档位表：worker-embedder / auto-indexer /
 * panel / download 脚本都从这里取 hfId 与维度，避免「配置一个档位、另一处仍写死」。
 *
 * 三档（方案 §M7-6）：
 *   - `e5-small`（默认，现状）：Xenova/multilingual-e5-small，384 维，q8 ~60MB，冷启动最快。
 *   - `bge-small-zh-v1.5`（中文召回更优，体积相近）：Xenova/bge-small-zh-v1.5，512 维。
 *   - `e5-base`（更强更慢）：Xenova/multilingual-e5-base，768 维，体积/延迟翻倍。
 *
 * 边界：全部是**本地离线** ONNX 模型，零网络（维持 M5 定的本地零网络原则）；
 * 不引入外部 rerank 模型或云端索引。模型缺失 / ONNX 原生库不可用时的向量→BM25+graph
 * 降级由 `embed-capability.ts` + `resolveEffectiveEmbedProvider` 负责，不在本表内。
 *
 * 校验和：`checksumSha256` 为「已知正确值」时才在 download 脚本里强校验；
 * 未核实（离线无法取得权威值）时留空，脚本按 minBytes 做合理性校验而非假装校验通过。
 */

/** 支持的本地嵌入模型档位 id（package.json 的 enum 与此一一对应） */
export type LocalEmbeddingModelTier = 'e5-small' | 'bge-small-zh-v1.5' | 'e5-base';

/** 单个档位的完整规格 */
export interface LocalModelTierSpec {
  /** 档位 id（配置项取值） */
  tier: LocalEmbeddingModelTier;
  /** HuggingFace 仓库 id，交给 @huggingface/transformers 的 pipeline() */
  hfId: string;
  /** 输出向量维度（切换维度会失效旧索引并重建） */
  dimension: number;
  /** 相对 `models/` 的子目录（transformers.js localModelPath 拼接用） */
  subdir: string;
  /** q8 量化 ONNX 权重相对路径 */
  onnxRelPath: string;
  /** onnx 权重最小字节数（下载合理性下限） */
  onnxMinBytes: number;
  /**
   * 权威 SHA-256（已知才填）。download 脚本仅在该值存在时强校验；
   * 为空表示「离线未核实」——不做假校验，仅按 minBytes 兜底。
   */
  checksumSha256?: string;
  /** 面向用户的一句话说明（设置项悬浮 / 索引面板） */
  note: string;
}

/** 默认档：与 0.9.9 现状一致，未配置时行为不变 */
export const DEFAULT_LOCAL_MODEL_TIER: LocalEmbeddingModelTier = 'e5-small';

/** tokenizer / config 等元数据文件（三档共用同一套 transformers.js 布局） */
const COMMON_META_FILES = [
  'tokenizer.json',
  'tokenizer_config.json',
  'config.json',
  'special_tokens_map.json',
];

/** 档位表（单一事实源） */
export const LOCAL_MODEL_TIERS: Record<LocalEmbeddingModelTier, LocalModelTierSpec> = {
  'e5-small': {
    tier: 'e5-small',
    hfId: 'Xenova/multilingual-e5-small',
    dimension: 384,
    subdir: 'Xenova/multilingual-e5-small',
    onnxRelPath: 'onnx/model_quantized.onnx',
    onnxMinBytes: 50_000_000, // ~60MB q8
    // 现状默认模型，仓库已带该权重；离线未重算权威 sha256 → 留空不假校验
    note: '默认档，multilingual-e5-small，384 维，冷启动最快、体积最小',
  },
  'bge-small-zh-v1.5': {
    tier: 'bge-small-zh-v1.5',
    hfId: 'Xenova/bge-small-zh-v1.5',
    dimension: 512,
    subdir: 'Xenova/bge-small-zh-v1.5',
    onnxRelPath: 'onnx/model_quantized.onnx',
    onnxMinBytes: 50_000_000, // ~60MB q8，与 e5-small 体积相近
    note: '中文优化档，bge-small-zh-v1.5，512 维，中文召回更优、体积相近',
  },
  'e5-base': {
    tier: 'e5-base',
    hfId: 'Xenova/multilingual-e5-base',
    dimension: 768,
    subdir: 'Xenova/multilingual-e5-base',
    onnxRelPath: 'onnx/model_quantized.onnx',
    onnxMinBytes: 100_000_000, // ~120MB q8
    note: '增强档，multilingual-e5-base，768 维，更强但更慢、体积约翻倍',
  },
};

/** 全部档位 id（顺序即 UI 展示顺序：默认档在前） */
export const LOCAL_MODEL_TIER_IDS: readonly LocalEmbeddingModelTier[] = [
  DEFAULT_LOCAL_MODEL_TIER,
  'bge-small-zh-v1.5',
  'e5-base',
];

/** 是否是合法档位 id */
export function isLocalModelTierId(value: unknown): value is LocalEmbeddingModelTier {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LOCAL_MODEL_TIERS, value);
}

/**
 * 解析配置字符串到档位规格。
 * 未知/空值 → 回退默认档（不因脏配置炸掉索引初始化）。
 */
export function resolveLocalModelTier(value: string | undefined | null): LocalModelTierSpec {
  const trimmed = (value ?? '').trim();
  return isLocalModelTierId(trimmed) ? LOCAL_MODEL_TIERS[trimmed] : LOCAL_MODEL_TIERS[DEFAULT_LOCAL_MODEL_TIER];
}

/** 供 WorkerEmbedder.create 直接展开的 { hfId, dimension } */
export function localModelEmbedderParams(
  value: string | undefined | null,
): { hfId: string; dimension: number } {
  const spec = resolveLocalModelTier(value);
  return { hfId: spec.hfId, dimension: spec.dimension };
}

/** 下载脚本可复用的文件清单（onnx + 元数据）；mjs 侧有独立镜像表 */
export function localModelDownloadFiles(spec: LocalModelTierSpec): Array<{ relPath: string; minBytes: number }> {
  const meta = COMMON_META_FILES.map((relPath) => ({ relPath, minBytes: 50 }));
  return [{ relPath: spec.onnxRelPath, minBytes: spec.onnxMinBytes }, ...meta];
}

/** 供 package.json / UI 用的 enum 列表 */
export function localModelTierEnum(): LocalEmbeddingModelTier[] {
  return [...LOCAL_MODEL_TIER_IDS];
}
