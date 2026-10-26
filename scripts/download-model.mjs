#!/usr/bin/env node
// 离线 BERT 模型下载脚本（M7-6 · v1.3.0：多档位 + --model + 校验和）
// ----------------------------------------------------------------
// 从 HuggingFace CDN（或镜像）拉所选本地嵌入模型到 models/ 目录。
// 模型不入 Git（.gitignore 已排除 models/），VSIX 打包前自动拉默认档位。
// 幂等：已存在且大小合理（且校验和已知并匹配）则跳过。
//
// 用法：
//   node scripts/download-model.mjs                      # 默认 e5-small
//   node scripts/download-model.mjs --model bge-small-zh-v1.5
//   node scripts/download-model.mjs --all                # 拉全部三档
//   node scripts/download-model.mjs --model e5-base --verify   # 有权威校验和时强制校验
//
// 档位表与 src/core/index/model-tiers.ts 一一对应（tests/core/model-tiers.test.ts
// 断言二者的 tier 键集合一致，防止「脚本档位」与「运行时档位」漂移）。
//
// 引用文件布局（@huggingface/transformers v4 要求）：
//   models/<hfOrg>/<repo>/
//     ├── onnx/model_quantized.onnx
//     ├── tokenizer.json
//     ├── tokenizer_config.json
//     ├── config.json
//     └── special_tokens_map.json
// ----------------------------------------------------------------

import { mkdir, stat, rename, rm } from 'node:fs/promises';
import { createWriteStream, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const MODELS_ROOT = join(ROOT, 'models');

// 档位表（须与 model-tiers.ts 同步；tier 键集合由测试锁死）
const TIERS = {
  'e5-small': {
    hfId: 'Xenova/multilingual-e5-small',
    onnx: { relPath: 'onnx/model_quantized.onnx', minBytes: 50_000_000 },
    // 现状默认模型；离线未重算权威 sha256 → checksum 留空表示不假校验
    checksumSha256: undefined,
  },
  'bge-small-zh-v1.5': {
    hfId: 'Xenova/bge-small-zh-v1.5',
    onnx: { relPath: 'onnx/model_quantized.onnx', minBytes: 50_000_000 },
    checksumSha256: undefined,
  },
  'e5-base': {
    hfId: 'Xenova/multilingual-e5-base',
    onnx: { relPath: 'onnx/model_quantized.onnx', minBytes: 100_000_000 },
    checksumSha256: undefined,
  },
};
const DEFAULT_TIER = 'e5-small';

// transformers.js 需要的元数据文件（各档同布局）
const META_FILES = [
  { relPath: 'tokenizer.json', minBytes: 1_000_000 },
  { relPath: 'tokenizer_config.json', minBytes: 100 },
  { relPath: 'config.json', minBytes: 100 },
  { relPath: 'special_tokens_map.json', minBytes: 50 },
];

function parseArgs(argv) {
  const args = { model: undefined, all: false, verify: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') args.all = true;
    else if (a === '--verify') args.verify = true;
    else if (a === '--model') args.model = argv[++i];
    else if (a.startsWith('--model=')) args.model = a.slice('--model='.length);
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function mirrorsFor(hfId) {
  if (process.env.HF_MIRROR) {
    return [process.env.HF_MIRROR.replace(/\/$/, '') + `/${hfId}/resolve/main`];
  }
  return [
    `https://huggingface.co/${hfId}/resolve/main`,
    `https://hf-mirror.com/${hfId}/resolve/main`,
  ];
}

async function exists(p) {
  try {
    return await stat(p);
  } catch {
    return null;
  }
}

async function sha256OfFile(p) {
  const h = createHash('sha256');
  await pipeline(createReadStream(p), h);
  return h.digest('hex');
}

/** 下载单档位的单文件；镜像兜底 + minBytes 合理性 + 可选校验和 */
async function downloadOne({ tierDir, mirrors, relPath, minBytes, checksumSha256, verifyOnly, force }) {
  const out = join(tierDir, relPath);
  const existing = await exists(out);

  // 校验和优先：已知权威值时以校验和为准（大小只是粗筛）
  if (existing && existing.size >= minBytes) {
    if (checksumSha256) {
      const got = await sha256OfFile(out);
      if (got === checksumSha256) {
        if (!force) {
          console.log(`[skip] ${relPath}  (校验和匹配)`);
          return;
        }
      } else if (verifyOnly) {
        throw new Error(`[verify] ${relPath} 校验和不匹配：got ${got} expect ${checksumSha256}`);
      } else {
        console.warn(`[warn] ${relPath} 校验和不匹配，重新下载…`);
      }
    } else {
      if (!force) {
        console.log(`[skip] ${relPath}  (${(existing.size / 1e6).toFixed(1)} MB，无权威校验和，仅按大小判定)`);
        return;
      }
    }
  }

  await mkdir(dirname(out), { recursive: true });

  let lastErr;
  for (const base of mirrors) {
    const url = `${base}/${relPath}`;
    console.log(`[pull] ${url}`);
    const started = Date.now();
    const tmp = out + '.part';
    try {
      const resp = await fetch(url, { redirect: 'follow' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      if (!resp.body) throw new Error('empty body');
      await pipeline(Readable.fromWeb(resp.body), createWriteStream(tmp));
      const s = await stat(tmp);
      if (s.size < minBytes) {
        throw new Error(`file too small: got ${s.size} bytes (expect ≥ ${minBytes})`);
      }
      if (checksumSha256) {
        const got = await sha256OfFile(tmp);
        if (got !== checksumSha256) {
          throw new Error(`checksum mismatch after download: got ${got} expect ${checksumSha256}`);
        }
      }
      await rename(tmp, out);
      const durSec = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`[done] ${relPath}  ${(s.size / 1e6).toFixed(1)} MB in ${durSec}s`);
      return;
    } catch (e) {
      lastErr = e;
      await rm(tmp, { force: true }).catch(() => {});
      if (verifyOnly) throw e; // 校验模式不静默换镜像
      console.warn(`[warn] mirror failed: ${e.message}; 尝试下一个...`);
    }
  }
  throw new Error(`all mirrors failed for ${relPath}: ${lastErr?.message}`);
}

async function downloadTier(tierId, { verifyOnly = false, force = false } = {}) {
  const tier = TIERS[tierId];
  if (!tier) throw new Error(`未知档位: ${tierId}（可选：${Object.keys(TIERS).join(', ')}）`);
  const tierDir = join(MODELS_ROOT, tier.hfId);
  const mirrors = mirrorsFor(tier.hfId);
  console.log(`\n[model] tier=${tierId} target=${tierDir}`);
  const files = [{ ...tier.onnx, checksumSha256: tier.checksumSha256 }, ...META_FILES.map((m) => ({ ...m }))];
  for (const f of files) {
    await downloadOne({ tierDir, mirrors, verifyOnly, force, ...f });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      `用法: node scripts/download-model.mjs [--model <${Object.keys(TIERS).join('|')}> | --all] [--verify]\n` +
        `默认档位: ${DEFAULT_TIER}`,
    );
    return;
  }
  // 参数校验：未知档位直接非零退出（不静默回退，CI 需明确失败）
  if (args.model && !TIERS[args.model]) {
    console.error(`[model] FAILED: 未知档位 --model ${args.model}（可选：${Object.keys(TIERS).join(', ')}）`);
    process.exit(1);
  }
  const tiers = args.all ? Object.keys(TIERS) : [args.model || DEFAULT_TIER];
  await mkdir(MODELS_ROOT, { recursive: true });
  for (const t of tiers) {
    await downloadTier(t, { verifyOnly: args.verify });
  }
  console.log(`\n[model] ready: ${tiers.join(', ')}. VSIX packaging includes the default tier.`);
}

// 导出档位表供白盒测试断言「脚本档位」与「运行时档位（model-tiers.ts）」不漂移
export { TIERS, DEFAULT_TIER, parseArgs };

// 仅在直接执行时跑 main（被 import 时不触发下载 / 不产生副作用）
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error('[model] FAILED:', err.message);
    process.exit(1);
  });
}
