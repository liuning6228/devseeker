/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-6 · 本地嵌入模型档位白盒测试
 *
 * 覆盖：
 * - 默认档 = e5-small，三档维度 384/512/768
 * - resolveLocalModelTier 脏值回退默认
 * - localModelEmbedderParams 展开 { hfId, dimension }
 * - 单一事实源同步：package.json 的 enum、download 脚本 TIERS、运行时档位表三者键集合一致
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  LOCAL_MODEL_TIERS,
  LOCAL_MODEL_TIER_IDS,
  DEFAULT_LOCAL_MODEL_TIER,
  isLocalModelTierId,
  resolveLocalModelTier,
  localModelEmbedderParams,
  localModelDownloadFiles,
  localModelTierEnum,
} from '../../src/core/index/model-tiers';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOWNLOAD_SCRIPT = join(REPO_ROOT, 'scripts', 'download-model.mjs');

/** spawn 干净 node 进程 import 被 guard 的 mjs，取回档位元数据（避免 vitest 直接 import 带 shebang 的 .mjs） */
function importScriptTiers(): { TIERS: Record<string, { hfId: string }>; DEFAULT_TIER: string } {
  const code =
    `import(${JSON.stringify(pathToFileURL(DOWNLOAD_SCRIPT).href)}).then(m=>` +
    `process.stdout.write(JSON.stringify({ TIERS: m.TIERS, DEFAULT_TIER: m.DEFAULT_TIER })));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  return JSON.parse(out);
}

describe('model-tiers · 档位规格', () => {
  it('默认档是 e5-small，维度 384（与 0.9.9 现状一致）', () => {
    expect(DEFAULT_LOCAL_MODEL_TIER).toBe('e5-small');
    expect(LOCAL_MODEL_TIERS['e5-small'].dimension).toBe(384);
    expect(LOCAL_MODEL_TIERS['e5-small'].hfId).toBe('Xenova/multilingual-e5-small');
  });

  it('三档维度递增：e5-small=384 / bge-small-zh-v1.5=512 / e5-base=768', () => {
    expect(LOCAL_MODEL_TIERS['bge-small-zh-v1.5'].dimension).toBe(512);
    expect(LOCAL_MODEL_TIERS['e5-base'].dimension).toBe(768);
    expect(LOCAL_MODEL_TIERS['bge-small-zh-v1.5'].hfId).toContain('bge-small-zh-v1.5');
  });

  it('isLocalModelTierId 只对合法档位为真', () => {
    expect(isLocalModelTierId('e5-base')).toBe(true);
    expect(isLocalModelTierId('gpt-4')).toBe(false);
    expect(isLocalModelTierId(undefined)).toBe(false);
    expect(isLocalModelTierId(null)).toBe(false);
  });

  it('resolveLocalModelTier：脏值 / 空 / 大小写空格 → 回退或规范化', () => {
    expect(resolveLocalModelTier('bge-small-zh-v1.5').tier).toBe('bge-small-zh-v1.5');
    expect(resolveLocalModelTier('  e5-base  ').tier).toBe('e5-base');
    expect(resolveLocalModelTier('不存在的档').tier).toBe(DEFAULT_LOCAL_MODEL_TIER);
    expect(resolveLocalModelTier(undefined).tier).toBe(DEFAULT_LOCAL_MODEL_TIER);
    expect(resolveLocalModelTier('').tier).toBe(DEFAULT_LOCAL_MODEL_TIER);
  });

  it('localModelEmbedderParams 给出可直接展开的 { hfId, dimension }', () => {
    expect(localModelEmbedderParams('e5-base')).toEqual({
      hfId: 'Xenova/multilingual-e5-base',
      dimension: 768,
    });
    // 未知 → 默认档参数
    expect(localModelEmbedderParams('???').dimension).toBe(384);
  });

  it('localModelDownloadFiles 首项是 onnx 权重、含元数据', () => {
    const files = localModelDownloadFiles(LOCAL_MODEL_TIERS['e5-small']);
    expect(files[0].relPath).toBe('onnx/model_quantized.onnx');
    expect(files.some((f) => f.relPath === 'tokenizer.json')).toBe(true);
  });

  it('每个档位都有正维度、onnx 下限、非空说明', () => {
    for (const id of LOCAL_MODEL_TIER_IDS) {
      const spec = LOCAL_MODEL_TIERS[id];
      expect(spec.dimension).toBeGreaterThan(0);
      expect(spec.onnxMinBytes).toBeGreaterThan(1_000_000);
      expect(spec.note.length).toBeGreaterThan(0);
      expect(spec.subdir).toBe(spec.hfId.replace(/^Xenova\//, 'Xenova/'));
    }
  });
});

describe('model-tiers · 单一事实源同步（防漂移）', () => {
  const tierIds = localModelTierEnum().sort();

  it('package.json 的 localEmbeddingModel enum == 运行时档位集合', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    // `contributes.configuration` 自 v1.3 起是**数组**（每个元素 = 设置页一个分组，
    // 见方案 §6.2）；旧版是单个对象。两种形态都要能读到，否则开关一分组这个
    // “防漂移”用例就会假红。
    const sections = Array.isArray(pkg.contributes.configuration)
      ? pkg.contributes.configuration
      : [pkg.contributes.configuration];
    const properties = sections.reduce(
      (all: Record<string, unknown>, s: { properties?: Record<string, unknown> }) => ({
        ...all,
        ...(s.properties ?? {}),
      }),
      {},
    ) as Record<string, { enum?: unknown[]; default?: unknown }>;
    const cfg = properties['devSeeker.codebaseIndex.localEmbeddingModel'];
    expect(cfg).toBeTruthy();
    expect([...(cfg.enum ?? [])].sort()).toEqual(tierIds);
    expect(cfg.default).toBe(DEFAULT_LOCAL_MODEL_TIER);
  });

  it('download-model.mjs 的 TIERS 键集合 == 运行时档位集合，默认档一致', () => {
    const { TIERS: SCRIPT_TIERS, DEFAULT_TIER: SCRIPT_DEFAULT } = importScriptTiers();
    expect(Object.keys(SCRIPT_TIERS).sort()).toEqual(tierIds);
    expect(SCRIPT_DEFAULT).toBe(DEFAULT_LOCAL_MODEL_TIER);
    // 每档 hfId 与运行时一致（换档下载要落到同一目录）
    for (const id of tierIds) {
      expect(SCRIPT_TIERS[id].hfId).toBe(LOCAL_MODEL_TIERS[id].hfId);
    }
  });
});
