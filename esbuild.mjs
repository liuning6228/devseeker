// esbuild 打包配置
// - VSCode 扩展入口打 CommonJS bundle 到 out/extension.js
// - 外部化 `vscode` 和所有原生依赖，避免 esbuild 试图打包它们
import { build, context } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * v2.3.4 · 把 web-tree-sitter 的运行时 wasm 拷到 out/。
 *
 * 为什么必需：`Parser.init()` 默认按 `__dirname + '/tree-sitter.wasm'` 解析，
 * 而 bundle 后的 `__dirname` 是 `out/`。不拷的话每次启动都会抛
 * `ENOENT .../out/tree-sitter.wasm` → unhandledRejection + AST 切分降级。
 * wasm 不能 bundle（Emscripten 产物），只能拷贝。
 */
function copyRuntimeWasm() {
  const pairs = [
    ['node_modules/web-tree-sitter/tree-sitter.wasm', 'out/tree-sitter.wasm'],
  ];
  for (const [from, to] of pairs) {
    try {
      if (!existsSync(from)) continue;
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    } catch (e) {
      console.warn(`[esbuild] copy ${from} → ${to} failed:`, e?.message ?? e);
    }
  }
}

const isWatch = process.argv.includes('--watch');
const isProd = process.env.NODE_ENV === 'production';

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  sourcemap: !isProd,
  minify: isProd,
  logLevel: 'info',
  // vscode 必须 external（由宿主提供）
  // pino-pretty 只在开发模式使用，生产模式不捆绑
  // @huggingface/transformers：含动态 import + WASM + ONNX .node 二进制，无法 bundle
  // onnxruntime-node/web：含原生 .node 二进制和 WASM
  //
  // pdfjs-dist / @napi-rs/canvas / @llamaindex/liteparse 必须 external：
  // 这三个包被内联进 CJS bundle 后，其内部 `import.meta.url` 被 esbuild 置空，
  // 导致 createRequire(undefined)/fileURLToPath(undefined) 抛错 → pdfjs 的
  // DOMMatrix polyfill 失败（模块级 `new DOMMatrix()` 直接抛 ReferenceError）、
  // liteparse 的 native 绑定加载失败。external 后保留原生 import()，
  // 运行时由 Node 从 node_modules 加载真实文件（VSIX 已随包携带）。
  external: [
    'vscode',
    'pino-pretty',
    '@huggingface/transformers',
    'onnxruntime-web',
    'onnxruntime-node',
    'sharp',
    '@img/*',
    'pdfjs-dist',
    'pdfjs-dist/*',
    '@napi-rs/canvas',
    '@llamaindex/liteparse',
    // PDF 翻译：纯 JS，但随 pdfjs 先例保持 external（bundle 更精简，VSIX 随包携带）
    '@cantoo/pdf-lib',
    '@cantoo/fontkit',
  ],
};

const extensionConfig = {
  ...common,
  entryPoints: ['src/extension.ts'],
  outfile: 'out/extension.js',
};

const workerConfig = {
  ...common,
  entryPoints: ['src/core/index/embedding-worker.ts'],
  outfile: 'out/embedding-worker.js',
};

const cliConfig = {
  ...common,
  entryPoints: ['src/cli.ts'],
  outfile: 'out/cli.js',
  banner: { js: '#!/usr/bin/env node' },
};

async function run() {
  if (isWatch) {
    const ctx = await context(extensionConfig);
    await ctx.watch();
    console.log('[esbuild] watching src/...');
  } else {
    await Promise.all([
      build(extensionConfig),
      build(workerConfig),
      build(cliConfig),
    ]);
    copyRuntimeWasm();
    console.log('[esbuild] build complete');
  }
}

run().catch((err) => {
  console.error('[esbuild] build failed:', err);
  process.exit(1);
});
