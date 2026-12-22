/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-O2 白盒 · 本地 ONNX 能力探测与 provider 降级
 *
 * 缺陷复现（修复前必失败）：
 * `onnxruntime-node@1.26` 只发 darwin/arm64、linux/{x64,arm64}、win32/{x64,arm64}，
 * 没有 darwin/x64。darwin-x64 包里因此没有原生绑定，而默认 provider 仍是
 * local-bert → worker 启动即失败 → `initCodebaseIndex` 抛错 → search_codebase
 * 与代码检索提示全线失效（用户侧表现为「装了但搜不到代码」）。
 *
 * 守的行为：
 * - 探测按平台/架构查两处 onnxruntime-node（顶层 + transformers 嵌套副本）；
 * - 缺原生库时 local-bert 自动降级 bm25，且标记 fallbackFrom（便于提示用户）；
 * - 云端优先（显式 embedApiKey）与显式选择其它 provider 都不被降级覆盖；
 * - 不传探测结果时行为与旧版完全一致（纯函数，向后兼容）。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  probeLocalOnnx,
  resetLocalOnnxProbeCache,
  describeLocalOnnxFallback,
  onnxBindingPath,
  type LocalOnnxProbe,
} from '../../src/core/index/embed-capability.js';
import { resolveEffectiveEmbedProvider } from '../../src/core/index/auto-indexer.js';

const tmpDirs: string[] = [];

function makeTmpExtension(): string {
  const dir = mkdtempSync(join(tmpdir(), 'devseeker-onnx-'));
  tmpDirs.push(dir);
  return dir;
}

/** 最小 WorkspaceConfiguration 替身 */
function fakeConfig(values: Record<string, unknown>): { get<T>(k: string, def?: T): T | undefined } {
  return {
    get<T>(k: string, def?: T): T | undefined {
      return (k in values ? values[k] : def) as T | undefined;
    },
  };
}

/** 造一个绑定文件（内容无关，探测只看存在性） */
function writeBindingFile(extensionPath: string, packageDir: string, platform: string, arch: string): void {
  const file = onnxBindingPath(extensionPath, packageDir, platform, arch);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '');
}

/** 探测包装：有 extensionPath 时必然有结果，断言用 */
function probe(ext: string, platform: string, arch: string): LocalOnnxProbe {
  const r = probeLocalOnnx(ext, { platform, arch });
  if (!r) throw new Error('extensionPath 已提供，probeLocalOnnx 不应返回 undefined');
  return r;
}

afterEach(() => {
  resetLocalOnnxProbeCache();
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('probeLocalOnnx · 按平台探测原生绑定', () => {
  it('完全缺失 → 不可用，并给出检查过的路径（诊断用）', () => {
    const ext = makeTmpExtension();
    const r = probe(ext, 'darwin', 'x64');
    expect(r.available).toBe(false);
    expect(r.reason).toBe('native-binding-missing');
    expect(r.checked).toHaveLength(2);
    expect(r.checked[0]).toContain(join('bin', 'napi-v6', 'darwin', 'x64', 'onnxruntime_binding.node'));
  });

  it('顶层 onnxruntime-node 有绑定 → 可用', () => {
    const ext = makeTmpExtension();
    writeBindingFile(ext, 'onnxruntime-node', 'darwin', 'arm64');
    expect(probe(ext, 'darwin', 'arm64').available).toBe(true);
  });

  it('只有 transformers 嵌套副本 → 也算可用（真实加载走的就是它）', () => {
    const ext = makeTmpExtension();
    writeBindingFile(
      ext,
      join('@huggingface', 'transformers', 'node_modules', 'onnxruntime-node'),
      'linux',
      'x64',
    );
    const r = probe(ext, 'linux', 'x64');
    expect(r.available).toBe(true);
  });

  it('同平台不同架构互不冒充（darwin/arm64 的包不能证明 darwin/x64 可用）', () => {
    const ext = makeTmpExtension();
    writeBindingFile(ext, 'onnxruntime-node', 'darwin', 'arm64');
    expect(probe(ext, 'darwin', 'x64').available).toBe(false);
  });

  it('结果缓存：重复探测返回同一对象；reset 后重新探测（补装原生库后可恢复）', () => {
    const ext = makeTmpExtension();
    const first = probe(ext, 'win32', 'x64');
    expect(first.available).toBe(false);
    writeBindingFile(ext, 'onnxruntime-node', 'win32', 'x64');
    // 缓存命中：仍然是旧结论
    expect(probe(ext, 'win32', 'x64')).toBe(first);
    resetLocalOnnxProbeCache();
    expect(probe(ext, 'win32', 'x64').available).toBe(true);
  });
});

const MISSING: LocalOnnxProbe = { available: false, reason: 'native-binding-missing', checked: [] };
const PRESENT: LocalOnnxProbe = { available: true, checked: [] };

describe('resolveEffectiveEmbedProvider · 平台能力降级（M5-O2）', () => {
  it('缺原生库 + 默认 provider → 降级 bm25，并标记 fallbackFrom', () => {
    const r = resolveEffectiveEmbedProvider(fakeConfig({}) as never, { localOnnx: MISSING });
    expect(r.provider).toBe('bm25');
    expect(r.promotedByApiKey).toBe(false);
    expect(r.fallbackFrom).toBe('local-bert');
  });

  it('缺原生库但显式填了 embedApiKey → 仍走云端（云端优先不被降级覆盖）', () => {
    const r = resolveEffectiveEmbedProvider(
      fakeConfig({ 'codebaseIndex.embedApiKey': 'sk-cloud' }) as never,
      { localOnnx: MISSING },
    );
    expect(r.provider).toBe('dashscope');
    expect(r.promotedByApiKey).toBe(true);
    expect(r.fallbackFrom).toBeUndefined();
  });

  it('原生库可用 → 保持 local-bert，不打降级标记', () => {
    const r = resolveEffectiveEmbedProvider(fakeConfig({}) as never, { localOnnx: PRESENT });
    expect(r.provider).toBe('local-bert');
    expect(r.fallbackFrom).toBeUndefined();
  });

  it('用户显式选 bm25 / ollama → 原样透传，不产生 fallbackFrom', () => {
    const bm = resolveEffectiveEmbedProvider(
      fakeConfig({ 'codebaseIndex.embedProvider': 'bm25' }) as never,
      { localOnnx: MISSING },
    );
    expect(bm.provider).toBe('bm25');
    expect(bm.fallbackFrom).toBeUndefined();

    const ol = resolveEffectiveEmbedProvider(
      fakeConfig({ 'codebaseIndex.embedProvider': 'ollama' }) as never,
      { localOnnx: MISSING },
    );
    expect(ol.provider).toBe('ollama');
    expect(ol.fallbackFrom).toBeUndefined();
  });

  it('不传探测结果 → 与旧版一致（纯函数，向后兼容）', () => {
    const r = resolveEffectiveEmbedProvider(fakeConfig({}) as never);
    expect(r.provider).toBe('local-bert');
    expect(r.fallbackFrom).toBeUndefined();
  });
});

describe('describeLocalOnnxFallback · 用户可读的降级说明', () => {
  it('macOS Intel 说清根因与替代方案', () => {
    const msg = describeLocalOnnxFallback('darwin', 'x64');
    expect(msg).toContain('macOS Intel');
    expect(msg).toContain('BM25');
    expect(msg).toContain('devSeeker.codebaseIndex.embedProvider');
  });

  it('其它平台给出通用说明（含平台/架构）', () => {
    const msg = describeLocalOnnxFallback('linux', 'arm64');
    expect(msg).toContain('linux/arm64');
  });
});
