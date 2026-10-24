/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 本地 ONNX 能力探测（M5-O2）
 *
 * 背景：`onnxruntime-node` 的 npm 包**不再是全平台齐全**——1.26.0 只带
 * `darwin/arm64`、`linux/{x64,arm64}`、`win32/{x64,arm64}`，**没有 `darwin/x64`**。
 * 于是 macOS Intel（`darwin-x64`）用户装上扩展后，默认的 local-bert 会在
 * worker 里 `require` 原生绑定时失败 → 索引初始化抛错 → `search_codebase`
 * 与检索提示全线失效（0.9.4–0.9.8 的 darwin-x64 包都是这个状态）。
 *
 * 这里做的是「按事实说话」：在解析 embed provider 前先看目标平台的
 * `onnxruntime_binding.node` 到底在不在，不在就把 local-bert 自动降级为
 * bm25（零原生依赖的 lexical 索引）。这样包能装、能跑、检索可用，
 * 而不是抛个看不懂的错。
 *
 * 只做文件存在性判断（同步、微秒级），缓存一次结果。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** onnxruntime-node 在 VSIX / 开发仓库里的两处可能位置（transformers 可能带嵌套副本） */
const ONNX_PACKAGE_CANDIDATES = [
  'onnxruntime-node',
  join('@huggingface', 'transformers', 'node_modules', 'onnxruntime-node'),
];

export interface LocalOnnxProbe {
  /** 当前平台是否存在可加载的原生绑定 */
  available: boolean;
  /** 不可用原因（用于日志与用户提示） */
  reason?: 'native-binding-missing';
  /** 实际检查过的绑定文件路径（诊断用） */
  checked: string[];
}

/** 平台目录名（node 的 process.platform 与 onnxruntime 的目录名一致） */
export function onnxBindingPath(
  extensionPath: string,
  packageDir: string,
  platform: string,
  arch: string,
): string {
  return join(
    extensionPath,
    'node_modules',
    packageDir,
    'bin',
    'napi-v6',
    platform,
    arch,
    'onnxruntime_binding.node',
  );
}

const cache = new Map<string, LocalOnnxProbe>();

/**
 * 探测本机/本包是否具备本地 ONNX 推理能力。
 *
 * @param extensionPath 扩展根目录（VSIX 里就是 `extension/`）；
 *   为 undefined 时无法探测 → 返回 undefined，调用方应维持原行为
 *   （生产中 extensionPath 必存在；测试替身可能不提供）。
 * @param opts 仅供测试注入平台/架构
 */
export function probeLocalOnnx(
  extensionPath: string | undefined,
  opts: { platform?: string; arch?: string } = {},
): LocalOnnxProbe | undefined {
  if (!extensionPath) return undefined;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const cacheKey = `${extensionPath}|${platform}|${arch}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;

  const checked: string[] = [];
  for (const pkgDir of ONNX_PACKAGE_CANDIDATES) {
    const binding = onnxBindingPath(extensionPath, pkgDir, platform, arch);
    checked.push(binding);
    if (existsSync(binding)) {
      const ok: LocalOnnxProbe = { available: true, checked };
      cache.set(cacheKey, ok);
      return ok;
    }
  }

  const missing: LocalOnnxProbe = {
    available: false,
    reason: 'native-binding-missing',
    checked,
  };
  cache.set(cacheKey, missing);
  return missing;
}

/** 清空探测缓存（测试 / 运行期安装完原生依赖后复用） */
export function resetLocalOnnxProbeCache(): void {
  cache.clear();
}

/**
 * 降级说明文案（面向用户，一次性提示）。
 * 说清「为什么」和「还能不能干活」，避免用户以为扩展坏了。
 */
export function describeLocalOnnxFallback(
  platform = process.platform,
  arch = process.arch,
): string {
  const isMacIntel = platform === 'darwin' && arch === 'x64';
  const hint = isMacIntel
    ? '上游 onnxruntime-node 自 1.26 起不再提供 macOS Intel 原生库'
    : `上游 onnxruntime-node 未提供 ${platform}/${arch} 原生库`;
  return `${hint}，已自动改用 BM25 词法索引（检索/代码导航仍可用；如需向量检索，可在设置里把 devSeeker.codebaseIndex.embedProvider 改为 dashscope / ollama / openai-compatible）。`;
}
