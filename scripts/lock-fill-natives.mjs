#!/usr/bin/env node
/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * lock-fill-natives（M7-9 · 由 tmp/lock-fill.cjs 正式化）
 *
 * 纯增量补齐 package-lock.json 中缺失的平台原生可选依赖条目
 * （典型是 0.9.9 那次：optionalDependencies 声明了但 lock 里没有对应 win32/darwin/linux 平台包，
 *  导致 `npm ci` 在别的平台装不上原生库 → 打包出废包。M7-3 的 assert-native-deps 是运行期门，
 *  本脚本是修 lock 的生产侧工具）。
 *
 * 原则：不改动任何已有条目、不引入版本漂移；新条目版本 = 宿主 optionalDependencies 声明的确切版本；
 * 字段集镜像 lock 中已有的同类条目。
 *
 * 用法：
 *   npm run lock:fill-natives                 # 对 package-lock.json 试运行（不写盘，仅列将新增）
 *   npm run lock:fill-natives -- --write      # 真正写盘
 *   npm run lock:fill-natives -- --lock path/to/package-lock.json --write
 *
 * 需要网络（查 registry manifest 补元数据）。--selftest 离线自检纯函数，不联网。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const REGISTRY = 'https://registry.npmjs.org/';

/** 平台原生包名特征（与 lock-fill.cjs 保持一致）。 */
export const PLATFORM_RE =
  /(win32|darwin|linux|android|freebsd|openbsd|sunos|netbsd|musl|gnueabihf|msvc|arm64|arm|x64|ia32|ppc64|riscv64|s390x|loong64|wasm32)/;

/** host key → 其 node_modules/ 前缀（用于把补齐条目 hoist 到同级目录）。 */
export function nmPrefix(hostKey) {
  const i = hostKey.lastIndexOf('node_modules/');
  return i === -1 ? 'node_modules/' : hostKey.slice(0, i + 'node_modules/'.length);
}

/** 依 registry manifest 构造 lock 条目（只带非空字段，optional 恒真）。 */
export function buildEntry(m, dev) {
  const out = { version: m.version };
  if (Array.isArray(m.cpu) && m.cpu.length) out.cpu = m.cpu;
  if (dev) out.dev = true;
  if (m.license) out.license = m.license;
  out.optional = true;
  if (Array.isArray(m.os) && m.os.length) out.os = m.os;
  if (Array.isArray(m.libc) && m.libc.length) out.libc = m.libc;
  if (m.engines && Object.keys(m.engines).length) out.engines = m.engines;
  if (m.funding) out.funding = typeof m.funding === 'string' ? { url: m.funding } : m.funding;
  if (m.dependencies && Object.keys(m.dependencies).length) out.dependencies = m.dependencies;
  if (m.optionalDependencies && Object.keys(m.optionalDependencies).length) out.optionalDependencies = m.optionalDependencies;
  return out;
}

/** 从 lock.packages 计算首轮待补齐队列（缺条目且平台原生、且版本为确切 x.y.z）。 */
export function planQueue(pkgs) {
  const queue = [];
  for (const [key, entry] of Object.entries(pkgs)) {
    const od = entry.optionalDependencies || {};
    const prefix = nmPrefix(key);
    for (const [depName, range] of Object.entries(od)) {
      if (!PLATFORM_RE.test(depName)) continue;
      if (!(prefix + depName in pkgs)) queue.push({ depName, range, hostKey: key, prefix, dev: !!entry.dev });
    }
  }
  return queue;
}

const manifestCache = new Map();
async function manifest(name, ver) {
  const ck = name + '@' + ver;
  if (manifestCache.has(ck)) return manifestCache.get(ck);
  const res = await fetch(REGISTRY + encodeURIComponent(name) + '/' + ver);
  if (!res.ok) throw new Error('registry ' + res.status + ' for ' + ck);
  const doc = await res.json();
  manifestCache.set(ck, doc);
  return doc;
}

function parseArgs(argv) {
  const opts = { lock: 'package-lock.json', write: false, selftest: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lock') opts.lock = argv[++i];
    else if (a === '--write') opts.write = true;
    else if (a === '--selftest') opts.selftest = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

function selftest() {
  const checks = [
    [nmPrefix('node_modules/foo') === 'node_modules/', 'nmPrefix 顶层'],
    [nmPrefix('node_modules/a/node_modules/b') === 'node_modules/a/node_modules/', 'nmPrefix 嵌套'],
    [PLATFORM_RE.test('lightningcss-win32-x64-msvc'), 'PLATFORM_RE 命中'],
    [!PLATFORM_RE.test('left-pad'), 'PLATFORM_RE 不误报'],
    [buildEntry({ version: '1.2.3', os: ['win32'], cpu: ['x64'] }).optional === true, 'buildEntry optional 恒真'],
    [Object.keys(buildEntry({ version: '1.2.3' })).join(',') === 'version,optional', 'buildEntry 只带非空字段'],
  ];
  let ok = true;
  for (const [pass, name] of checks) {
    if (!pass) ok = false;
    console.log(`[selftest] ${pass ? 'PASS' : 'FAIL'} ${name}`);
  }
  return ok ? 0 : 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selftest) process.exit(selftest());
  if (opts.help) {
    console.log('用法: npm run lock:fill-natives -- [--lock <path>] [--write] [--selftest]');
    return 0;
  }

  const lockPath = resolve(opts.lock);
  const raw = readFileSync(lockPath, 'utf8');
  // 仓库内 blob 是 LF；一律按 LF 写，避免整文件假 diff
  const EOL = '\n';
  const INDENT = raw.includes('\n  "name"') ? 2 : raw.includes('\n    "name"') ? 4 : 2;
  const lock = JSON.parse(raw);
  const pkgs = lock.packages;

  const added = new Map();
  const queue = planQueue(pkgs);

  let guard = 0;
  while (queue.length) {
    if (guard++ > 3000) throw new Error('queue not converging');
    const job = queue.shift();
    const targetKey = job.prefix + job.depName;
    if (targetKey in pkgs || added.has(targetKey)) continue;
    if (!/^\d+\.\d+\.\d+$/.test(job.range)) {
      console.warn('!! 跳过非确切版本声明：' + job.depName + ' ' + job.range + '（宿主 ' + job.hostKey + '）');
      continue;
    }
    const m = await manifest(job.depName, job.range);
    added.set(targetKey, buildEntry(m, job.dev));
    for (const [childName, childRange] of Object.entries({ ...(m.dependencies || {}), ...(m.optionalDependencies || {}) })) {
      if (job.prefix + childName in pkgs || added.has(job.prefix + childName)) continue;
      queue.push({ depName: childName, range: childRange, hostKey: targetKey, prefix: job.prefix, dev: job.dev });
    }
  }

  const sortedAdded = [...added].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  console.log('新增条目数 =', added.size);
  for (const [k, v] of sortedAdded) {
    console.log('  ' + k + ' ' + v.version + ' os=' + JSON.stringify(v.os || null) + ' cpu=' + JSON.stringify(v.cpu || null) + (v.dev ? ' dev' : '') + (v.optional ? ' optional' : ''));
  }

  if (!opts.write) {
    console.log('（试运行，未写盘；加 --write 生效）');
    return 0;
  }

  for (const [k, v] of added) pkgs[k] = v;
  const sorted = {};
  for (const k of Object.keys(pkgs).sort()) sorted[k] = pkgs[k];
  lock.packages = sorted;
  let body = JSON.stringify(lock, null, INDENT);
  if (raw.endsWith('\n')) body += EOL;
  writeFileSync(lockPath, body, 'utf8');
  console.log('已写入 ' + lockPath + '（EOL=LF, indent=' + INDENT + '）');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error('FAILED:', e.message);
    process.exit(1);
  });
}
