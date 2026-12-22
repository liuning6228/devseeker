#!/usr/bin/env node
/**
 * M7-3 · 打包不变量机器门：校验原生可选依赖能否真正加载。
 *
 * 背景（0.9.9 发布陷阱，见 ROADMAP 附录与 scripts/lock-fill 教训）：
 * lockfile 若缺某个平台的**原生可选依赖**（optionalDependencies 里按
 * os/cpu 分发的二进制变体），`npm ci` 会静默不装该二进制，vsce 打包"看似成功"
 * 却产出运行即崩的废包。这个脚本把该坑升级为机器门：任一无原生变体可加载
 * 即**非零退出**，让 CI/发布前置拦下，而不是靠人肉记得。
 *
 * 用法：
 *   node scripts/assert-native-deps.mjs            # 校验默认三个原生依赖
 *   node scripts/assert-native-deps.mjs foo bar     # 追加额外模块（自测用：传不存在的包以验证失败路径）
 * 也可作为库被 vsce-package.mjs 复用（assertNativeDependencies）。
 */

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require_ = createRequire(import.meta.url);

/** 0.9.9 踩过坑的三个原生可选依赖：任一缺平台变体都会产出废包 */
export const REQUIRED_NATIVE_MODULES = ['lightningcss', '@tailwindcss/oxide', 'sharp'];

/**
 * 逐个真正 require（非仅 resolve）——原生绑定缺失时 require 会抛，正是我们要抓的信号。
 * @param {string[]} modules
 * @param {NodeRequire} req
 * @returns {{ ok: boolean; missing: { module: string; reason: string }[] }}
 */
export function assertNativeDependencies(modules = REQUIRED_NATIVE_MODULES, req = require_) {
  /** @type {{ module: string; reason: string }[]} */
  const missing = [];
  for (const m of modules) {
    try {
      req(m);
    } catch (e) {
      missing.push({ module: m, reason: e && e.message ? e.message : String(e) });
    }
  }
  return { ok: missing.length === 0, missing };
}

function main() {
  const extra = process.argv.slice(2).filter((a) => a && !a.startsWith('-'));
  const modules = [...REQUIRED_NATIVE_MODULES, ...extra];
  const { ok, missing } = assertNativeDependencies(modules);
  if (!ok) {
    console.error('[native-dep-assert] ✗ 原生依赖缺失或无法加载，拒绝打包（避免产出废包）：');
    for (const { module, reason } of missing) console.error(`  · ${module}: ${reason}`);
    console.error('  → 先跑 `npm ci` 复原 lockfile 中的平台原生可选依赖（见 scripts/lock-fill 教训 / ROADMAP 附录）。');
    process.exit(1);
  }
  console.log(`[native-dep-assert] ✓ 原生依赖齐备：${modules.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
