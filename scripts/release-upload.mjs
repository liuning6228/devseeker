#!/usr/bin/env node
/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * release-upload（M7-9 · 由 tmp/upload-release-099.mjs 正式化、去硬编码版本）
 *
 * 把某 tag 的 VSIX 上传到 GitCode Release。GitCode v5 上传两段式：
 *   1) GET /releases/:tag/upload_url?file_name=NAME → { url, headers }（OBS 预签名 + 需原样回传的 x-obs-* 头）
 *   2) PUT 文件二进制到 url 并回传 headers，OBS 回调完成附件登记
 * Release 不存在时先按 CHANGELOG.md 对应版本段创建；同名同 size 的附件跳过（断点续传幂等）；
 * 元数据类请求带退避重试；上传后回读校验大小一致。
 *
 * 令牌安全：只从环境变量 GITCODE_TOKEN 取，脚本任何路径都不打印令牌值。
 * （Windows 本机亦可先在凭据管理器存好、再用一行 PowerShell 注入到进程环境变量，脚本不主动读凭据库。）
 *
 * 用法：
 *   npm run release:upload -- v0.9.10
 *   npm run release:upload -- --tag v0.9.10 --commitish <sha> --dir .
 *   npm run release:upload -- --tag v0.9.10 --dry-run     # 只打印计划，不联网、不需要令牌
 */

import { openAsBlob, statSync, openSync, readSync, closeSync, readFileSync, existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_OWNER = 'a6228';
const DEFAULT_REPO = 'devseeker';
const DEFAULT_TARGETS = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64'];

/** 去掉前导 v/V 得版本号。 */
export function deriveVersion(tag) {
  return tag.replace(/^v/i, '');
}

/** 依版本与目标平台列 VSIX 文件名。 */
export function vsixFileNames(version, targets = DEFAULT_TARGETS) {
  return targets.map((t) => `devseeker-${version}-${t}.vsix`);
}

/** 从 CHANGELOG.md 文本抽指定版本段（纯函数，供创建 Release body）。 */
export function extractChangelogSection(md, version) {
  const normalized = md.replace(/\r\n/g, '\n');
  const start = normalized.indexOf(`## [${version}]`);
  if (start === -1) throw new Error('CHANGELOG.md 找不到版本段 ' + version);
  const next = normalized.indexOf('\n## [', start + 5);
  const seg = normalized.slice(start, next === -1 ? normalized.length : next).trim();
  return seg.replace(/^## \[([\d.]+)\] - \d{4}-\d{2}-\d{2}/, '## $1 发布');
}

export function parseArgs(argv) {
  const opts = {
    tag: '',
    owner: process.env.GITCODE_OWNER || DEFAULT_OWNER,
    repo: process.env.GITCODE_REPO || DEFAULT_REPO,
    dir: '.',
    commitish: '',
    targets: DEFAULT_TARGETS,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tag') opts.tag = argv[++i];
    else if (a === '--owner') opts.owner = argv[++i];
    else if (a === '--repo') opts.repo = argv[++i];
    else if (a === '--dir') opts.dir = argv[++i];
    else if (a === '--commitish') opts.commitish = argv[++i];
    else if (a === '--targets') opts.targets = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (!a.startsWith('--') && !opts.tag) opts.tag = a; // 位置参数当 tag
  }
  return opts;
}

function assertZip(file) {
  const fd = openSync(file, 'r');
  const buf = Buffer.alloc(4);
  readSync(fd, buf, 0, 4, 0);
  closeSync(fd);
  if (!(buf[0] === 0x50 && buf[1] === 0x4b)) throw new Error(`${file} 不是 zip/vsix`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法: npm run release:upload -- [--tag] <vX.Y.Z> [--owner O] [--repo R] [--dir D] [--commitish SHA] [--targets a,b] [--dry-run]');
    return 0;
  }
  if (!opts.tag) {
    console.error('缺少 tag（示例：npm run release:upload -- v0.9.10）');
    return 1;
  }
  const TAG = opts.tag;
  const VERSION = deriveVersion(TAG);
  const FILES = vsixFileNames(VERSION, opts.targets).map((f) => join(opts.dir, f));

  if (opts.dryRun) {
    console.log(`[dry-run] tag=${TAG} version=${VERSION} repo=${opts.owner}/${opts.repo}`);
    console.log(`[dry-run] 将上传 ${FILES.length} 个文件：`);
    for (const f of FILES) console.log(`  - ${basename(f)} ${existsSync(f) ? '(存在)' : '(缺失，实跑会跳过)'}`);
    return 0;
  }

  const TOKEN = process.env.GITCODE_TOKEN || '';
  if (!TOKEN) {
    console.error('缺少 GITCODE_TOKEN 环境变量（令牌只从环境取，脚本不打印）');
    return 1;
  }
  const API = `https://gitcode.com/api/v5/repos/${opts.owner}/${opts.repo}`;
  const AUTH = { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' };

  async function apiOnce(path, init = {}) {
    const res = await fetch(API + path, { ...init, headers: { ...AUTH, ...(init.headers || {}) } });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text.slice(0, 300) };
    }
    return { status: res.status, ok: res.ok, json };
  }

  /** GitCode 侧偶发 ConnectTimeout，元数据类请求统一带退避重试 */
  async function api(path, init = {}, attempts = 4) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        const r = await apiOnce(path, init);
        if (r.ok || r.status < 500) return r;
        lastErr = new Error(`HTTP ${r.status}`);
      } catch (e) {
        lastErr = e;
      }
      if (i < attempts - 1) {
        const wait = 5000 * (i + 1);
        console.log(`  … 请求失败（${lastErr.message}），${wait / 1000}s 后重试 ${i + 1}/${attempts - 1}`);
        await sleep(wait);
      }
    }
    throw lastErr;
  }

  async function releaseInfo() {
    const r = await api(`/releases/tags/${TAG}`);
    return r.ok ? r.json : null;
  }

  async function ensureRelease() {
    const existing = await releaseInfo();
    if (existing) {
      console.log(`Release ${TAG} 已存在（target=${existing.target_commitish || '-'}，附件 ${(existing.assets || []).length} 个）`);
      return existing;
    }
    const payload = { tag_name: TAG, name: TAG, body: '', prerelease: false };
    try {
      payload.body = extractChangelogSection(readFileSync(join(opts.dir, 'CHANGELOG.md'), 'utf8'), VERSION);
    } catch (e) {
      console.log(`  … CHANGELOG 取段失败（${e.message}），body 留空`);
    }
    if (opts.commitish) payload.target_commitish = opts.commitish;
    const r = await api('/releases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error(`创建 Release 失败 HTTP ${r.status}: ${JSON.stringify(r.json).slice(0, 400)}`);
    console.log(`Release ${TAG} 已创建（body ${payload.body.length} 字，target=${r.json.target_commitish || opts.commitish || '-'}）`);
    return r.json;
  }

  async function currentAssets() {
    const r = await releaseInfo();
    if (!r) throw new Error('Release 读取失败');
    return (r.assets || []).filter((a) => a.type !== 'source');
  }

  async function uploadOne(file) {
    assertZip(file);
    const name = basename(file);
    const size = statSync(file).size;
    const mb = (size / 1048576).toFixed(1);
    const ticket = await api(`/releases/${TAG}/upload_url?file_name=${encodeURIComponent(name)}`);
    if (!ticket.ok || !ticket.json?.url) {
      throw new Error(`取上传地址失败 HTTP ${ticket.status}: ${JSON.stringify(ticket.json).slice(0, 300)}`);
    }
    const { url, headers = {} } = ticket.json;
    const blob = await openAsBlob(file, { type: 'application/octet-stream' });
    const t0 = Date.now();
    const res = await fetch(url, { method: 'PUT', headers: { ...headers, 'Content-Length': String(size) }, body: blob });
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    const speed = (size / 1048576 / Math.max(0.1, Number(sec))).toFixed(1);
    if (!res.ok) throw new Error(`PUT 失败 HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    console.log(`  ✓ ${name} (${mb} MB) 用时 ${sec}s ≈ ${speed} MB/s`);
  }

  await ensureRelease();

  const failed = [];
  for (const f of FILES) {
    if (!existsSync(f)) {
      console.log(`- ${basename(f)} 本地缺失，跳过`);
      continue;
    }
    const name = basename(f);
    const local = statSync(f).size;
    // 存在性预检只是断点续传的优化；读不到就当作不存在，直接尝试上传
    let hit = null;
    try {
      hit = (await currentAssets()).find((a) => a.name === name);
    } catch (e) {
      console.log(`  … 附件预检失败（${e.message}），直接上传 ${name}`);
    }
    if (hit && hit.size === local) {
      console.log(`= ${name} 已存在且大小一致，跳过`);
      continue;
    }
    console.log(`\n↑ ${name} 上传中 ...`);
    try {
      await uploadOne(f);
    } catch (e) {
      console.error(`  ✗ ${e.message}`);
      failed.push(f);
    }
  }

  console.log('\n=== 回读校验 ===');
  const after = await currentAssets();
  let mismatch = 0;
  let present = 0;
  for (const f of FILES) {
    if (!existsSync(f)) continue;
    present++;
    const name = basename(f);
    const local = statSync(f).size;
    const hit = after.find((a) => a.name === name);
    if (!hit) {
      console.log(`✗ ${name} 远端缺失`);
      mismatch++;
    } else if (hit.size !== local) {
      console.log(`✗ ${name} 大小不一致 远端=${hit.size} 本地=${local}`);
      mismatch++;
    } else {
      console.log(`✓ ${name} ${hit.size} bytes  ${hit.browser_download_url}`);
    }
  }
  console.log(`\n结果：${present - mismatch} / ${present} 一致${failed.length ? `，失败 ${failed.length}` : ''}`);
  return mismatch === 0 ? 0 : 2;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => process.exit(code ?? 0)).catch((e) => {
    console.error('FAILED:', e.message);
    process.exit(1);
  });
}
