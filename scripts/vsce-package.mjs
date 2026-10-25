#!/usr/bin/env node
/**
 * vsce-package.mjs —— 多平台打包（最终版）
 * 
 * 使用 --no-dependencies 绕过 npm list 检查
 * 手动注入依赖（包含所有间接依赖）
 */

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, rmSync, statSync, readFileSync, writeFileSync, mkdirSync, cpSync, renameSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNativeDependencies } from './assert-native-deps.mjs';

const require_ = createRequire(import.meta.url);

const __filename = fileURLToPath(import.meta.url);
const ROOT = dirname(dirname(__filename));
const STAGING = join(ROOT, 'tmp', 'vsce-staging');

const TARGETS = [
  { name: 'linux-x64', arg: 'linux-x64' },
  { name: 'win32-x64', arg: 'win32-x64' },
  { name: 'darwin-x64', arg: 'darwin-x64' },
  { name: 'darwin-arm64', arg: 'darwin-arm64' },
];

const ALL_ONNX = ['darwin/arm64','darwin/x64','linux/arm64','linux/x64','win32/arm64','win32/x64'];

/** 每个 target 保留哪一份原生二进制 */
const KEEP_MAP = {
  'linux-x64': ['linux/x64'], 'win32-x64': ['win32/x64'],
  'darwin-x64': ['darwin/x64'], 'darwin-arm64': ['darwin/arm64'],
};

/** 顶层 onnxruntime-node 的原生库根目录（stash/restore 共用，避免局部变量引用） */
const ONNX_BASE = join(ROOT, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');

/** transformers 可能自带嵌套副本，两处都要看 */
function onnxPackageRoots() {
  return [
    join(ROOT, 'node_modules', 'onnxruntime-node'),
    join(ROOT, 'node_modules', '@huggingface', 'transformers', 'node_modules', 'onnxruntime-node'),
  ];
}

/**
 * 目标平台到底有没有可加载的 ONNX 原生绑定。
 *
 * 这是“包能不能用”的判据：`onnxruntime-node@1.26` 只发 darwin/arm64、
 * linux/{x64,arm64}、win32/{x64,arm64}，**没有 darwin/x64**（macOS Intel）。
 * 没有原生库就不必随包塞 118MB 离线模型——反正运行时也会自动降级 BM25。
 */
function hasNativeOnnx(targetArg) {
  const keep = KEEP_MAP[targetArg] || ALL_ONNX;
  for (const root of onnxPackageRoots()) {
    for (const platform of keep) {
      const binding = join(root, 'bin', 'napi-v6', ...platform.split('/'), 'onnxruntime_binding.node');
      if (existsSync(binding)) return true;
    }
  }
  return false;
}

function stashFiles(target) {
  if (existsSync(STAGING)) rmSync(STAGING, { recursive: true, force: true });
  mkdirSync(STAGING, { recursive: true });
  
  // 移走浏览器 WASM
  const wasmFiles = [
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jspi.wasm',
    'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jspi.mjs',
  ];
  
  for (const rel of wasmFiles) {
    const src = join(ROOT, rel);
    if (existsSync(src)) {
      renameSync(src, join(STAGING, rel.replace(/\//g, '__')));
    }
  }
  
  // 移走非目标平台二进制
  const keep = KEEP_MAP[target] || ALL_ONNX;
  const onnxBase = ONNX_BASE;
  
  for (const platform of ALL_ONNX) {
    if (!keep.includes(platform)) {
      const src = join(onnxBase, platform);
      if (existsSync(src)) {
        renameSync(src, join(STAGING, `onnx-${platform.replace(/\//g, '__')}`));
      }
    }
  }
}

function restoreFiles() {
  if (!existsSync(STAGING)) return;
  
  for (const entry of readdirSync(STAGING)) {
    const staged = join(STAGING, entry);
    if (entry.startsWith('onnx-')) {
      const platform = entry.replace('onnx-', '').replace(/__/g, '/');
      const dest = join(ONNX_BASE, platform);
      mkdirSync(dirname(dest), { recursive: true });
      renameSync(staged, dest);
    } else {
      const rel = entry.replace(/__/g, '/');
      const dest = join(ROOT, rel);
      mkdirSync(dirname(dest), { recursive: true });
      renameSync(staged, dest);
    }
  }
  
  rmSync(STAGING, { recursive: true, force: true });
}

/**
 * 把目录追加进已生成的 vsix（zip）。
 *
 * 原实现直接 spawn `zip -rq`——那是 macOS/Linux 才有的命令，Windows 上
 * spawnSync 静默失败（status=null），产出“看似成功但缺 node_modules/models”
 * 的废包。这里优先用 adm-zip 直接改写 zip，不可用时再回退外部 zip。
 */
function appendToZip(zipPath, entries) {
  try {
    const AdmZip = require_('adm-zip');
    const zip = new AdmZip(zipPath);
    for (const { dir, prefix } of entries) {
      if (existsSync(dir)) zip.addLocalFolder(dir, prefix);
    }
    zip.writeZip(zipPath);
    return true;
  } catch (e) {
    console.warn(`[vsce] adm-zip 追加失败，回退外部 zip：${e.message}`);
    return false;
  }
}

/**
 * 去掉 transformers 对 sharp 的硬依赖（sharp 不随包）。
 *
 * M6-4 · D-13：只改写**暂存目录里的拷贝**，绝不碰仓库根 `node_modules`——
 * 旧实现原地永久改写根依赖，开发态从此拿不到真正的 sharp，且与 lockfile 状态不一致。
 */
function patchSharp(nodeModulesDir) {
  const files = [
    join(nodeModulesDir, '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'),
    join(nodeModulesDir, '@huggingface', 'transformers', 'dist', 'transformers.node.cjs'),
  ];
  
  for (const file of files) {
    if (!existsSync(file)) continue;
    let content = readFileSync(file, 'utf8');
    let patched = content
      .replace('import sharp from "sharp";', 'var sharp = {};')
      .replace(/require\(["']sharp["']\)/g, '({})');
    if (patched !== content) writeFileSync(file, patched);
  }
}

function getAllDependencies(pkgName, visited = new Set()) {
  if (visited.has(pkgName)) return [];
  visited.add(pkgName);
  
  const pkgPath = join(ROOT, 'node_modules', pkgName, 'package.json');
  if (!existsSync(pkgPath)) return [];
  
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const deps = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
  ];
  
  let allDeps = [...deps];
  for (const dep of deps) {
    if (dep !== 'sharp') { // 排除 sharp
      allDeps = allDeps.concat(getAllDependencies(dep, visited));
    }
  }
  
  return [...new Set(allDeps)];
}

function main() {
  // M7-3 · 打包不变量硬断言：先确认本机 `npm ci` 装齐了平台原生可选依赖，
  // 否则直接非零退出——绝不产出"看似成功但运行即崩"的废包（0.9.9 陷阱的机器门）。
  const native = assertNativeDependencies();
  if (!native.ok) {
    console.error('[vsce] ✗ 原生依赖缺失/无法加载，拒绝打包：');
    for (const { module, reason } of native.missing) console.error(`  · ${module}: ${reason}`);
    console.error('  → 跑 `npm ci` 复原平台原生可选依赖后重试（见 scripts/lock-fill 教训）。');
    process.exit(1);
  }

  const args = process.argv.slice(2);
  let targets = TARGETS;
  
  if (args.length > 0) {
    const requested = args[0].split(',').map(a => a.trim());
    targets = TARGETS.filter(t => requested.includes(t.name));
  }
  
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  const generated = [];
  const failed = [];
  
  // 保留 transformers 的嵌套 node_modules（包含 onnxruntime-node）
  // const hfNested = join(ROOT, 'node_modules', '@huggingface', 'transformers', 'node_modules');
  // if (existsSync(hfNested)) rmSync(hfNested, { recursive: true, force: true });
  
  for (const target of targets) {
    const vsixName = `devseeker-${version}-${target.name}.vsix`;
    const vsixPath = join(ROOT, vsixName);
    if (existsSync(vsixPath)) rmSync(vsixPath);
    
    console.log(`\n━━━ ${target.name} ━━━`);
    
    // 创建临时工作目录
    const workDir = join(ROOT, 'tmp', `vsix-${target.name}`);
    if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true });
    
    // 复制项目文件
    // 注意：fonts/ 是 PDF 翻译内置中文字体（下载产物），必须随包携带
    // 注意：models/ 是 118MB 离线 e5-small；本平台没有 ONNX 原生库时不携带（运行时必降级 BM25）
    const nativeOnnx = hasNativeOnnx(target.arg);
    console.log(
      nativeOnnx
        ? '  · 原生 ONNX: 可用 → 随包携带离线模型'
        : '  · 原生 ONNX: 缺失（上游未提供该平台）→ 跳过 118MB 离线模型，运行时自动使用 BM25 索引',
    );
    const items = ['out', 'models', 'fonts', 'media', '.github', 'package.json', '.vscodeignore',
                   'CHANGELOG.md', 'README.md', 'LICENSE.txt', 'logo.png', 'logo.svg']
      .filter((item) => nativeOnnx || item !== 'models');
    for (const item of items) {
      const src = join(ROOT, item);
      const dest = join(workDir, item);
      if (existsSync(src)) cpSync(src, dest, { recursive: true, dereference: true });
    }
    
    // webview-ui 只保留 dist
    mkdirSync(join(workDir, 'webview-ui'), { recursive: true });
    const wvuDist = join(ROOT, 'webview-ui', 'dist');
    if (existsSync(wvuDist)) cpSync(wvuDist, join(workDir, 'webview-ui', 'dist'), { recursive: true });
    
    // 收集所有依赖并复制
    // 注意：根 optionalDependencies 也必须遍历（@llamaindex/liteparse 在 npm 去重后
    // 仅保留在 optionalDependencies，漏掉会导致发行版 Office 文档读取失效）
    console.log('[1/3] Collecting dependencies...');
    const allDeps = new Set();
    const rootDeps = [
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.optionalDependencies || {}),
    ];
    for (const dep of rootDeps) {
      allDeps.add(dep);
      getAllDependencies(dep).forEach(d => allDeps.add(d));
    }
    
    console.log('[2/3] Copying dependencies...');
    mkdirSync(join(workDir, 'node_modules'), { recursive: true });
    for (const dep of allDeps) {
      if (dep === 'sharp') continue;
      const src = join(ROOT, 'node_modules', dep);
      const dest = join(workDir, 'node_modules', dep);
      if (existsSync(src)) cpSync(src, dest, { recursive: true, dereference: true });
    }
    
    // 复制 transformers 的嵌套 node_modules（包含 onnxruntime-node）
    const hfNestedSrc = join(ROOT, 'node_modules', '@huggingface', 'transformers', 'node_modules');
    const hfNestedDest = join(workDir, 'node_modules', '@huggingface', 'transformers', 'node_modules');
    if (existsSync(hfNestedSrc)) {
      cpSync(hfNestedSrc, hfNestedDest, { recursive: true, dereference: true });
    }

    // 只在暂存拷贝上打 sharp 补丁（D-13）
    patchSharp(join(workDir, 'node_modules'));
    
    // 裁剪非目标平台
    console.log('[3/3] Trimming and packaging...');
    const keep = KEEP_MAP[target.arg] || ALL_ONNX;
    
    // 裁剪顶层 onnxruntime-node
    const onnxBase = join(workDir, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');
    for (const platform of ALL_ONNX) {
      if (!keep.includes(platform)) {
        const p = join(onnxBase, platform);
        if (existsSync(p)) rmSync(p, { recursive: true, force: true });
      }
    }
    
    // 裁剪 transformers 嵌套的 onnxruntime-node
    const hfOnnxBase = join(workDir, 'node_modules', '@huggingface', 'transformers', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');
    if (existsSync(hfOnnxBase)) {
      for (const platform of ALL_ONNX) {
        if (!keep.includes(platform)) {
          const p = join(hfOnnxBase, platform);
          if (existsSync(p)) rmSync(p, { recursive: true, force: true });
        }
      }
    }
    
    // vsce package
    const result = spawnSync(
      'node', [join(ROOT, 'node_modules', '@vscode', 'vsce', 'vsce'), 'package', '--target', target.arg, '-o', vsixPath, '--no-dependencies'],
      { cwd: workDir, stdio: 'inherit' }
    );
    
    if (result.status === 0 && existsSync(vsixPath)) {
      // 注入 node_modules 和 models 到 extension/ 目录下
      // 先创建临时 extension 目录结构
      const extDir = join(workDir, 'extension');
      mkdirSync(extDir, { recursive: true });
      renameSync(join(workDir, 'node_modules'), join(extDir, 'node_modules'));
      const zipEntries = [{ dir: join(extDir, 'node_modules'), prefix: 'extension/node_modules' }];
      if (existsSync(join(workDir, 'models'))) {
        renameSync(join(workDir, 'models'), join(extDir, 'models'));
        zipEntries.push({ dir: join(extDir, 'models'), prefix: 'extension/models' });
      }

      let appended = appendToZip(vsixPath, zipEntries);
      if (!appended) {
        // M6-4 · D-14：外部 zip 在 Windows 上通常不存在（status=null），必须校验退出码，
        // 否则会产出缺 node_modules/models 的废包却报成功
        const zipArgs = ['-rq', vsixPath, ...zipEntries.map((e) => `${e.prefix}/`)];
        const z = spawnSync('zip', zipArgs, { cwd: workDir, stdio: 'inherit' });
        appended = z.status === 0 && existsSync(vsixPath);
        if (!appended) {
          console.error(`[vsce] 外部 zip 追加失败（status=${z.status}${z.error ? `, ${z.error.message}` : ''}）`);
        }
      }

      if (appended) {
        const sizeMB = (statSync(vsixPath).size / (1024 * 1024)).toFixed(1);
        console.log(`✓ ${vsixName} (${sizeMB} MB)`);
        generated.push(vsixName);
      } else {
        // 半成品不得留在仓库根，避免被误传
        rmSync(vsixPath, { force: true });
        console.error(`✗ ${vsixName}: 依赖注入失败，已删除半成品`);
        failed.push(vsixName);
      }
    } else {
      console.error(`✗ Failed`);
      failed.push(vsixName);
    }
    
    rmSync(workDir, { recursive: true, force: true });
  }
  
  if (generated.length > 0) {
    console.log(`\nDone! ${generated.join(', ')}`);
  }
  if (failed.length > 0) {
    console.error(`\nFailed: ${failed.join(', ')}`);
    process.exitCode = 1;
  }
}

main();
