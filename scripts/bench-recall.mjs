#!/usr/bin/env node
// M7-6 · 检索召回回归 runner（治 C7）
// ----------------------------------------------------------------
// 读 bench/recall/queries.json（30 条中文查询 + 期望路径）与一份「检索结果 dump」，
// 计算 hit@k / MRR，追加写入 docs/BENCH.md 的召回小节。
//
// 检索结果 dump 的形状（JSON 数组）：
//   [{ "id": "q01-secret-scan", "rankedPaths": ["src/core/security/secret-scan.ts", ...] }, ...]
// dump 由「对某工作区建索引后逐查询检索」产出。CI / 本机有对应本地模型时产出真实 dump；
// 无 dump 时本脚本**不伪造指标**，只打印产出 dump 的指引并以 0 退出。
//
// 用法：
//   node scripts/bench-recall.mjs --retrieval <path-to-dump.json> [--label e5-small] [--out docs/BENCH.md]
//   node scripts/bench-recall.mjs --selftest        # 用内置词法 BM25-lite 对夹具自测（离线、确定性）
//
// 打分口径与 src/core/index/recall-metrics.ts 一致（tests/core/recall-metrics.test.ts 交叉断言二者不漂移）。
// ----------------------------------------------------------------

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const QUERIES_PATH = join(ROOT, 'bench', 'recall', 'queries.json');

// ── 匹配/打分（与 recall-metrics.ts 同语义） ──
export function normalizePath(p) {
  return String(p).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
}
export function pathMatches(retrieved, relevant) {
  const a = normalizePath(retrieved);
  const b = normalizePath(relevant);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith('/' + b) || b.endsWith('/' + a);
}
function firstRelevantRank(ranked, relevant, limit) {
  const bound = limit === undefined ? ranked.length : Math.min(limit, ranked.length);
  for (let i = 0; i < bound; i++) {
    if (relevant.some((r) => pathMatches(ranked[i], r))) return i + 1;
  }
  return null;
}
export function evaluateRecallMjs(queries, retrievals, k = 10) {
  const byId = new Map(retrievals.map((r) => [r.id, r]));
  const perQuery = queries.map((q) => {
    const ranked = byId.get(q.id)?.rankedPaths ?? [];
    const hitRank = firstRelevantRank(ranked, q.relevantPaths, k);
    const firstRank = firstRelevantRank(ranked, q.relevantPaths);
    return { id: q.id, hit: hitRank !== null ? 1 : 0, firstRank, reciprocalRank: firstRank === null ? 0 : 1 / firstRank };
  });
  const n = perQuery.length;
  const round4 = (x) => Math.round(x * 10_000) / 10_000;
  return {
    k,
    n,
    hitAtK: n === 0 ? 0 : round4(perQuery.reduce((s, p) => s + p.hit, 0) / n),
    mrr: n === 0 ? 0 : round4(perQuery.reduce((s, p) => s + p.reciprocalRank, 0) / n),
    perQuery,
  };
}

// ── M8-4 · 基线 vs 候选召回增益对比（口径与 recall-metrics.ts compareRecall 一致）──
function rankBetter(candidate, baseline) {
  if (candidate === baseline) return false;
  if (candidate === null) return false;
  if (baseline === null) return true;
  return candidate < baseline;
}
export function compareRecallMjs(baseline, candidate) {
  const baseById = new Map(baseline.perQuery.map((p) => [p.id, p]));
  const candById = new Map(candidate.perQuery.map((p) => [p.id, p]));
  const ids = candidate.perQuery.map((p) => p.id);
  const round4 = (x) => Math.round(x * 10_000) / 10_000;
  let improved = 0;
  let regressed = 0;
  let unchanged = 0;
  const newlyHit = [];
  const newlyMissed = [];
  const perQuery = [];
  for (const id of ids) {
    const b = baseById.get(id);
    const c = candById.get(id);
    const bRank = b?.firstRank ?? null;
    const cRank = c?.firstRank ?? null;
    perQuery.push({ id, baseline: bRank, candidate: cRank });
    if (bRank === cRank) unchanged++;
    else if (rankBetter(cRank, bRank)) improved++;
    else regressed++;
    const bHit = b?.hit ?? 0;
    const cHit = c?.hit ?? 0;
    if (bHit === 0 && cHit === 1) newlyHit.push(id);
    else if (bHit === 1 && cHit === 0) newlyMissed.push(id);
  }
  return {
    k: candidate.k,
    n: ids.length,
    hitAtK: round4(candidate.hitAtK - baseline.hitAtK),
    mrr: round4(candidate.mrr - baseline.mrr),
    improved,
    regressed,
    unchanged,
    newlyHit,
    newlyMissed,
    perQuery,
  };
}
export function evaluateRecallComparisonMjs(queries, baselineRetrievals, candidateRetrievals, k = 10) {
  const baseline = evaluateRecallMjs(queries, baselineRetrievals, k);
  const candidate = evaluateRecallMjs(queries, candidateRetrievals, k);
  return { baseline, candidate, delta: compareRecallMjs(baseline, candidate) };
}

// ── 内置离线词法检索（自测用，确定性、零模型） ──
// 简单 bag-of-chars 重合打分：对中文按 2-gram、对 ASCII 按小写词，与查询 token 集合求交叠。
function lexicalScore(query, doc) {
  const norm = (s) => s.toLowerCase();
  const grams = new Set();
  const q = norm(query);
  for (let i = 0; i < q.length - 1; i++) grams.add(q.slice(i, i + 2));
  const d = norm(doc);
  let score = 0;
  for (const g of grams) if (d.includes(g)) score += 1;
  return score;
}
function selftestRetrieval(queries) {
  // 语料 = 每条查询的期望路径 + 若干干扰路径，验证「排序把对的排进前 k」
  const DISTRACTORS = [
    'README.md', 'package.json', 'src/index.ts', 'docs/notes.md', 'test/fixture.txt',
    'src/legacy/old-code.ts', 'scripts/util.mjs', 'assets/logo.svg', 'node_modules/x/index.js',
    'src/vendor/third-party.ts', 'tmp/scratch.txt', 'config/settings.json',
  ];
  return queries.queries.map((q) => {
    const pool = [...q.relevantPaths, ...DISTRACTORS];
    pool.sort((a, b) => lexicalScore(q.query, b) - lexicalScore(q.query, a));
    return { id: q.id, rankedPaths: pool };
  });
}

function parseArgs(argv) {
  const args = {
    label: 'unknown',
    out: join(ROOT, 'docs', 'BENCH.md'),
    retrieval: undefined,
    selftest: false,
    compare: undefined, // { baseline, candidate, baselineLabel, candidateLabel }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--retrieval') args.retrieval = argv[++i];
    else if (a === '--label') args.label = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--selftest') args.selftest = true;
    else if (a === '--compare') {
      const baseline = argv[++i];
      const candidate = argv[++i];
      args.compare = { baseline, candidate, baselineLabel: 'baseline', candidateLabel: 'candidate' };
    } else if (a === '--baseline-label' && args.compare) args.compare.baselineLabel = argv[++i];
    else if (a === '--candidate-label' && args.compare) args.compare.candidateLabel = argv[++i];
  }
  return args;
}

function formatMd(label, s) {
  const lines = [
    `### 检索召回 · ${label}`,
    '',
    `- 查询数：${s.n}（截断位次 k=${s.k}）`,
    `- **hit@${s.k}**：${(s.hitAtK * 100).toFixed(1)}%`,
    `- **MRR**：${s.mrr.toFixed(4)}`,
  ];
  const misses = s.perQuery.filter((p) => p.hit === 0);
  if (misses.length > 0) lines.push('', `未命中（${misses.length}）：${misses.map((m) => m.id).join(', ')}`);
  return lines.join('\n');
}

function formatCompareMd(baseLabel, candLabel, d) {
  const signed = (x, digits) => {
    const s = x.toFixed(digits);
    return x > 0 ? `+${s}` : s;
  };
  const lines = [
    `### 检索召回增益 · 基线「${baseLabel}」→ 候选「${candLabel}」`,
    '',
    `- 查询数：${d.n}（截断位次 k=${d.k}）`,
    `- **Δhit@${d.k}**：${signed(d.hitAtK * 100, 1)}pp`,
    `- **ΔMRR**：${signed(d.mrr, 4)}`,
    `- 逐查询首个命中名次：改善 ${d.improved} / 退化 ${d.regressed} / 不变 ${d.unchanged}`,
  ];
  if (d.newlyHit.length > 0) lines.push('', `新进入前 k（miss→hit，${d.newlyHit.length}）：${d.newlyHit.join(', ')}`);
  if (d.newlyMissed.length > 0) lines.push('', `跌出前 k（hit→miss，${d.newlyMissed.length}）：${d.newlyMissed.join(', ')}`);
  return lines.join('\n');
}

function appendToBench(outPath, md, header = '## 检索召回（M7-6 · hit@k / MRR）') {
  let text = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '# Bench 报告\n';
  const idx = text.indexOf(header);
  if (idx === -1) {
    // 无该小节 → 追加到文件末尾
    text = text.replace(/\s*$/, '') + '\n\n' + header + '\n\n' + md + '\n';
  } else {
    // 已有该小节 → 替换其内容（到下一个二级标题或文件末尾），保留每个档位的最新快照
    const afterHeader = idx + header.length;
    const bodyStart = text.indexOf('\n', afterHeader) + 1;
    const nextH2 = text.indexOf('\n## ', bodyStart);
    const bodyEnd = nextH2 === -1 ? text.length : nextH2;
    text = text.slice(0, bodyStart) + md + '\n\n' + text.slice(bodyEnd).replace(/^\s+/, '');
  }
  writeFileSync(outPath, text.trimEnd() + '\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(QUERIES_PATH)) {
    console.error('[recall] FAILED: 缺少夹具', QUERIES_PATH);
    process.exit(1);
  }
  const queries = JSON.parse(readFileSync(QUERIES_PATH, 'utf8'));
  const k = queries.k ?? 10;

  // ── M8-4 · 基线 vs 候选增益对比 ──
  if (args.compare) {
    const { baseline: bPath, candidate: cPath, baselineLabel, candidateLabel } = args.compare;
    for (const p of [bPath, cPath]) {
      if (!existsSync(p)) {
        console.error('[recall] FAILED: 检索 dump 不存在:', p);
        process.exit(1);
      }
    }
    const baseRet = JSON.parse(readFileSync(resolve(bPath), 'utf8'));
    const candRet = JSON.parse(readFileSync(resolve(cPath), 'utf8'));
    const { baseline, candidate, delta } = evaluateRecallComparisonMjs(queries.queries, baseRet, candRet, k);
    const md = [
      formatMd(`${baselineLabel}（基线）`, baseline),
      '',
      formatMd(`${candidateLabel}（候选）`, candidate),
      '',
      formatCompareMd(baselineLabel, candidateLabel, delta),
    ].join('\n');
    console.log(md);
    appendToBench(args.out, md, '## 检索召回增益（M8-4 · 基线 vs 候选）');
    console.log(`\n[recall] 已写入 ${args.out}（对比 ${baselineLabel} → ${candidateLabel}）`);
    return;
  }

  let retrievals;
  if (args.selftest) {
    retrievals = selftestRetrieval(queries);
    console.log('[recall] selftest 模式：使用内置离线词法检索（确定性、零模型，仅验证度量管线）');
  } else if (args.retrieval) {
    if (!existsSync(args.retrieval)) {
      console.error('[recall] FAILED: 检索 dump 不存在:', args.retrieval);
      process.exit(1);
    }
    retrievals = JSON.parse(readFileSync(resolve(args.retrieval), 'utf8'));
  } else {
    console.log(
      '[recall] 未提供检索结果 dump —— 不伪造指标。\n' +
        '  产出 dump：对目标工作区建索引后逐查询检索，写出 [{id, rankedPaths}] 到 JSON，\n' +
        '  再运行：node scripts/bench-recall.mjs --retrieval <dump.json> --label <档位>\n' +
        '  A/B 增益：node scripts/bench-recall.mjs --compare <基线dump.json> <候选dump.json> \\\n' +
        '            --baseline-label vector --candidate-label bm25+vector\n' +
        '  离线自检度量管线可加 --selftest。',
    );
    return;
  }

  const summary = evaluateRecallMjs(queries.queries, retrievals, k);
  const md = formatMd(args.label, summary);
  console.log(md);
  appendToBench(args.out, md);
  console.log(`\n[recall] 已写入 ${args.out}（label=${args.label}）`);
}

// 仅在直接执行时跑 main（被 import 时只暴露函数给测试）
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
