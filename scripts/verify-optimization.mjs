#!/usr/bin/env node
/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 优化验收聚合脚本（WP-01～WP-12 确定性门槛）
 *
 * 运行：`npm run verify:optimization`
 * 产出：
 * - docs/OPTIMIZATION-VERIFICATION.md  人类可读验收报告 + WP 矩阵
 * - docs/OPTIMIZATION-VERIFICATION.json 机器可读结果（CI / 后续对比）
 *
 * 口径边界：
 * - 本脚本只验证“可离线、确定性”的实现与目标指标（回归、工具面、编辑上下文 Hook、
 *   测试完整性门禁、Prompt variant、apply_patch、召回夹具、任务台账、记忆治理、沙箱/MCP、
 *   Headless Runtime、build/CLI）；
 * - 真实模型成功率、首次定位/首轮编辑正确率、token/轮次降幅需要 API Key 做 A/B 评测
 *   （见 docs/EVAL.md），在报告中标为“需真实评测”，不计入本脚本退出码。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DOCS_DIR = join(ROOT, 'docs');
const REPORT_MD = join(DOCS_DIR, 'OPTIMIZATION-VERIFICATION.md');
const REPORT_JSON = join(DOCS_DIR, 'OPTIMIZATION-VERIFICATION.json');
const NODE_MODULES = join(ROOT, 'node_modules');
const VITEST_BIN = join(NODE_MODULES, 'vitest', 'vitest.mjs');
const TSC_BIN = join(NODE_MODULES, 'typescript', 'bin', 'tsc');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const WP_META = [
  ['WP-01', '真实模型评测基线入口'],
  ['WP-02', '工具面治理（core ≤28 / 团队与 plan 工具隔离）'],
  ['WP-03', '编辑上下文生产 Hook（图/LSP 检索 + <edit_context>）'],
  ['WP-04', '测试完整性门禁（防删测试/跳过/弱化断言）'],
  ['WP-05', 'Prompt 精简与模型 Variant 适配'],
  ['WP-06', '多文件 apply_patch 与编辑目标统一'],
  ['WP-07', '检索查询扩展与 100+ 召回夹具'],
  ['WP-08', '结构化任务台账 + 自动 Review'],
  ['WP-09', '记忆治理（去重/命中/衰减/被取代过滤）'],
  ['WP-10', 'OS 沙箱 + MCP SSE/HTTP transport'],
  ['WP-11', 'Headless Runtime / 工具面'],
  ['WP-12', 'panel.ts / loop.ts 拆分兼容性'],
];

const ANSI_RE = /\u001b\[[0-9;]*m/g;
function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

function tail(text, max = 4000) {
  const t = stripAnsi(text);
  return t.length <= max ? t : `…(前文省略)\n${t.slice(-max)}`;
}

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

function runStep(id, title, cmd, args, opts = {}) {
  const started = Date.now();
  log(`[verify] ${id}: ${title} ...`);
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 300_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const durationMs = Date.now() - started;
  const ok = !res.error && res.status === 0;
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  const displayCommand =
    opts.displayCommand ??
    [cmd === process.execPath ? 'node' : cmd, ...args]
      .map((s) => {
        const text = s.startsWith(`${ROOT}/`) ? s.slice(ROOT.length + 1) : s;
        return /\s/.test(text) ? JSON.stringify(text) : text;
      })
      .join(' ');
  const step = {
    id,
    title,
    command: displayCommand,
    ok,
    exitCode: typeof res.status === 'number' ? res.status : null,
    durationMs,
    error: res.error ? String(res.error.message ?? res.error) : null,
    outputTail: tail(combined),
  };
  log(
    `[verify] ${id}: ${ok ? 'PASS' : 'FAIL'} (${(durationMs / 1000).toFixed(1)}s)` +
      (res.error ? ` — ${res.error.message}` : res.status ? ` — exit=${res.status}` : ''),
  );
  if (!ok) {
    const preview = tail(combined, 1500);
    if (preview) process.stderr.write(`${preview}\n`);
  }
  return { step, stdout: stripAnsi(res.stdout ?? ''), stderr: stripAnsi(res.stderr ?? '') };
}

function parseAcceptance(filePath) {
  const empty = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    items: [],
    parseError: null,
  };
  if (!existsSync(filePath)) {
    return { ...empty, parseError: 'acceptance JSON 未生成' };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const items = [];
    for (const suite of raw.testResults ?? []) {
      for (const a of suite.assertionResults ?? []) {
        items.push({
          title: a.title ?? a.fullName ?? '(untitled)',
          status: a.status ?? 'unknown',
          durationMs: typeof a.duration === 'number' ? a.duration : 0,
          failureMessages: a.failureMessages ?? [],
        });
      }
    }
    return {
      total: items.length,
      passed: items.filter((i) => i.status === 'passed').length,
      failed: items.filter((i) => i.status === 'failed').length,
      skipped: items.filter((i) => i.status !== 'passed' && i.status !== 'failed').length,
      items,
      parseError: null,
    };
  } catch (e) {
    return { ...empty, parseError: e instanceof Error ? e.message : String(e) };
  }
}

function buildWpMatrix(acceptanceItems) {
  const matrix = [];
  for (const [id, name] of WP_META) {
    const prefix = `[${id}]`;
    const tests = acceptanceItems
      .filter((i) => i.title.startsWith(prefix))
      .map((i) => ({
        title: i.title,
        status: i.status,
        durationMs: i.durationMs,
        failureMessages: i.failureMessages,
      }));
    let status = 'missing';
    if (tests.length > 0) {
      status = tests.every((t) => t.status === 'passed') ? 'passed' : 'failed';
    }
    matrix.push({
      id,
      name,
      status,
      tests,
      durationMs: tests.reduce((s, t) => s + t.durationMs, 0),
    });
  }
  return matrix;
}

function countCoreTools() {
  try {
    const src = readFileSync(join(ROOT, 'src/core/modes/index.ts'), 'utf8');
    const m = src.match(/export const CORE_TOOLS:[\s\S]*?new Set<string>\(\[([\s\S]*?)\]\)/);
    if (!m) return null;
    return [...m[1].matchAll(/'([^']+)'/g)].length;
  } catch {
    return null;
  }
}

function readRecallFixture() {
  try {
    const fixture = JSON.parse(readFileSync(join(ROOT, 'bench/recall/queries.json'), 'utf8'));
    return {
      count: Array.isArray(fixture.queries) ? fixture.queries.length : 0,
      k: fixture.k ?? null,
    };
  } catch {
    return { count: 0, k: null };
  }
}

function countEvalTasks() {
  try {
    const src = readFileSync(join(ROOT, 'evals/tasks.ts'), 'utf8');
    return [...src.matchAll(/\bid:\s*'/g)].length;
  } catch {
    return 0;
  }
}

function readBenchMetrics(benchOk) {
  if (!benchOk) return null;
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, 'bench/out/metrics.json'), 'utf8'));
    const s = raw.summary ?? {};
    return {
      label: raw.label ?? null,
      generatedAt: raw.generatedAt ?? null,
      tasks: Array.isArray(raw.tasks) ? raw.tasks.length : 0,
      turns: s.turns ?? null,
      toolCalls: s.toolCalls ?? null,
      promptBytesTotal: s.promptBytesTotal ?? null,
      cacheablePrefixRatio: s.cacheablePrefixRatio ?? null,
      editContextInSystem: s.editContextInSystem ?? null,
      editContextInToolTail: s.editContextInToolTail ?? null,
    };
  } catch {
    return null;
  }
}

function parseRecallSelftest(stdout) {
  const text = stripAnsi(stdout);
  const hit = text.match(/\*\*hit@(\d+)\*\*：([\d.]+)%/);
  const mrr = text.match(/\*\*MRR\*\*：([\d.]+)/);
  return {
    k: hit ? Number(hit[1]) : null,
    hitAtK: hit ? Number(hit[2]) / 100 : null,
    mrr: mrr ? Number(mrr[1]) : null,
    note: '离线词法 selftest，仅验证召回度量管线，不代表真实索引召回质量',
  };
}

function parseUnitCounts(text) {
  const t = stripAnsi(text);
  const files = t.match(/Test Files\s+(\d+) passed/);
  const tests = t.match(/Tests\s+(\d+) passed/);
  const skipped = t.match(/Tests\s+\d+\s+passed\s+\|\s+(\d+)\s+skipped/);
  return {
    filesPassed: files ? Number(files[1]) : null,
    testsPassed: tests ? Number(tests[1]) : null,
    testsSkipped: skipped ? Number(skipped[1]) : null,
  };
}

const STATUS_CN = {
  passed: '通过',
  failed: '未通过',
  missing: '缺失',
  pass: '通过',
  fail: '未通过',
  external: '需真实评测',
};

function statusForWp(matrix, id) {
  const wp = matrix.find((w) => w.id === id);
  if (!wp || wp.status === 'missing') return 'fail';
  return wp.status === 'passed' ? 'pass' : 'fail';
}

function buildGoals(metrics, wpMatrix, steps) {
  const stepOk = (id) => Boolean(steps.find((s) => s.id === id)?.ok);
  const wp3 = statusForWp(wpMatrix, 'WP-03');
  const wp4 = statusForWp(wpMatrix, 'WP-04');
  const wp7 = statusForWp(wpMatrix, 'WP-07');
  const coreOk = metrics.coreTools !== null && metrics.coreTools <= 28;
  const recallOk = metrics.recallFixture.count >= 100 && wp7 === 'pass';

  return [
    {
      metric: '真实模型端到端任务成功率',
      target: '建立基线并逐版本提升',
      observed: '未运行（需要 EVAL_API_KEY）',
      status: 'external',
      note: '真实模型评测入口与任务夹具契约已通过确定性验收；实际成功率需先扩到 20–30 条并跑 A/B。',
    },
    {
      metric: '首次定位正确率 / 首轮编辑成功率',
      target: '≥70% / ≥65%',
      observed: '未采集',
      status: 'external',
      note: '需在 evals 中记录首次命中/首次编辑轮次并做基线对比。',
    },
    {
      metric: '验证通过且测试未被削弱',
      target: '≥95%',
      observed: '完整性门禁已通过确定性验收（比例未采集）',
      status: wp4 === 'pass' ? 'pass' : 'fail',
      note: 'WP-04 验收测试 + tests/core/test-integrity.test.ts；实际比例需真实评测统计。',
    },
    {
      metric: '单任务轮次 / token',
      target: '下降 20%+',
      observed: metrics.bench
        ? `harness 基线：${metrics.bench.tasks} 任务 / ${metrics.bench.turns} 轮 / ${metrics.bench.promptBytesTotal} 上行字节`
        : 'bench 未产出',
      status: stepOk('bench') ? 'external' : 'fail',
      note: 'harness 轮次/字节可回归；真实模型 token 降幅需 A/B 评测。',
    },
    {
      metric: '默认 core 工具 schema 数',
      target: '≤28',
      observed: metrics.coreTools === null ? '无法读取' : String(metrics.coreTools),
      status: coreOk ? 'pass' : 'fail',
      note: 'WP-02 验收测试 + 团队/plan 专属工具隔离断言。',
    },
    {
      metric: '编辑上下文生产注入率',
      target: '≥90% 编辑轮次',
      observed: '生产 Hook 产出与注入链路已通过确定性验收（比例未采集）',
      status: wp3 === 'pass' ? 'pass' : 'fail',
      note: 'WP-03 验收测试验证 buildEditContextForTurn 可产出 <edit_context>；真实注入率需在评测中统计。',
    },
    {
      metric: '检索召回夹具与度量管线（非真实质量）',
      target: '夹具 ≥100 条，WP-07 通过，度量脚本可运行',
      observed: `夹具 ${metrics.recallFixture.count} 条 / k=${metrics.recallFixture.k ?? '-'}；selftest hit@${
        metrics.recallSelftest.k ?? '-'
      }=${metrics.recallSelftest.hitAtK === null ? '-' : (metrics.recallSelftest.hitAtK * 100).toFixed(1) + '%'} / MRR=${
        metrics.recallSelftest.mrr === null ? '-' : metrics.recallSelftest.mrr.toFixed(4)
      }`,
      status: recallOk ? 'pass' : 'fail',
      note: 'selftest 是合成语料上的管线自测，不代表真实索引召回；真实 recall@10/MRR 需提供 retrieval dump 运行 bench:recall。',
    },
  ];
}

function escapeMdCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function renderMarkdown(report) {
  const { overall, goals, wpMatrix, steps, metrics, acceptance } = report;
  const lines = [];
  lines.push('# DevSeeker 优化验收报告（确定性）');
  lines.push('');
  lines.push('> 自动生成，请勿手改。');
  lines.push(`> 生成时间：${report.generatedAt} · 命令：\`npm run verify:optimization\` · 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push('>');
  lines.push('> **口径**：本报告覆盖可离线、确定性验证的实现与目标指标，退出码只取决于这些门槛；');
  lines.push('> 真实模型成功率、首次定位/首轮编辑正确率、token/轮次降幅需要 API Key 做 A/B 评测（见 `docs/EVAL.md`），');
  lines.push('> 在下表中标记为“需真实评测”，不伪装为已达成。');
  lines.push('');
  lines.push('## 一、总结论');
  lines.push('');
  lines.push(`- 确定性验收：**${overall.deterministicPassed ? '通过' : '未通过'}**`);
  lines.push(`- 验收用例：${acceptance.passed}/${acceptance.total} 通过${acceptance.failed ? `，${acceptance.failed} 失败` : ''}`);
  const failedSteps = steps.filter((s) => !s.ok);
  lines.push(
    `- 执行步骤：${steps.length - failedSteps.length}/${steps.length} 通过` +
      (failedSteps.length ? `（失败：${failedSteps.map((s) => s.id).join(', ')}）` : ''),
  );
  lines.push('');
  lines.push('## 二、优化目标对照');
  lines.push('');
  lines.push('| 指标 | 目标 | 当前观测 | 状态 | 说明 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const g of goals) {
    lines.push(
      `| ${escapeMdCell(g.metric)} | ${escapeMdCell(g.target)} | ${escapeMdCell(g.observed)} | ` +
        `${STATUS_CN[g.status] ?? g.status} | ${escapeMdCell(g.note)} |`,
    );
  }
  lines.push('');
  lines.push('## 三、WP 验收矩阵');
  lines.push('');
  lines.push('| WP | 主题 | 状态 | 用例数 | 耗时(ms) | 验收测试 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const wp of wpMatrix) {
    const tests = wp.tests.map((t) => `${t.status === 'passed' ? '✅' : '❌'} ${t.title}`).join('<br>');
    lines.push(
      `| ${wp.id} | ${escapeMdCell(wp.name)} | ${STATUS_CN[wp.status] ?? wp.status} | ${wp.tests.length} | ` +
        `${wp.durationMs} | ${escapeMdCell(tests || '-')} |`,
    );
  }
  lines.push('');
  lines.push('## 四、执行步骤');
  lines.push('');
  lines.push('| 步骤 | 说明 | 状态 | 耗时(ms) | 命令 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const s of steps) {
    lines.push(
      `| ${s.id} | ${escapeMdCell(s.title)} | ${s.ok ? '通过' : '未通过'} | ${s.durationMs} | ` +
        `\`${escapeMdCell(s.command)}\` |`,
    );
  }
  lines.push('');
  lines.push('## 五、关键指标快照');
  lines.push('');
  lines.push(`- 默认 core 工具数：${metrics.coreTools ?? '-'}（目标 ≤28）`);
  lines.push(`- 召回夹具：${metrics.recallFixture.count} 条，k=${metrics.recallFixture.k ?? '-'}`);
  lines.push(`- 真实模型评测任务夹具：${metrics.evalTasks} 条`);
  if (metrics.unitTests) {
    lines.push(
      `- 单测回归：${metrics.unitTests.filesPassed ?? '-'} 文件 / ${metrics.unitTests.testsPassed ?? '-'} 用例通过` +
        (metrics.unitTests.testsSkipped !== null ? `（${metrics.unitTests.testsSkipped} skipped）` : ''),
    );
  } else {
    lines.push('- 单测回归：未采集到计数');
  }
  if (metrics.bench) {
    lines.push(
      `- Harness bench（脚本化 Provider）：${metrics.bench.tasks} 任务 / ${metrics.bench.turns} 轮 / ` +
        `${metrics.bench.toolCalls} 工具调用 / 前缀可复用率 ${
          metrics.bench.cacheablePrefixRatio === null
            ? '-'
            : (metrics.bench.cacheablePrefixRatio * 100).toFixed(1) + '%'
        }`,
    );
  } else {
    lines.push('- Harness bench：未产出');
  }
  lines.push(
    `- 召回 selftest：hit@${metrics.recallSelftest.k ?? '-'}=${
      metrics.recallSelftest.hitAtK === null
        ? '-'
        : (metrics.recallSelftest.hitAtK * 100).toFixed(1) + '%'
    } / MRR=${metrics.recallSelftest.mrr === null ? '-' : metrics.recallSelftest.mrr.toFixed(4)}（${metrics.recallSelftest.note}）`,
  );
  lines.push('');
  lines.push('## 六、真实模型评测（未纳入确定性退出码）');
  lines.push('');
  lines.push('```bash');
  lines.push('EVAL_API_KEY=sk-xxx EVAL_MODEL=deepseek-v4-flash npm run eval:real');
  lines.push('```');
  lines.push('');
  lines.push('- 当前 `evals/` 仅 5 条骨架任务，尚无逐版本基线与 A/B 对比；');
  lines.push('- 待补：扩至 20–30 条、补充只读理解题的内容校验、记录 token/首次编辑成功率，再做优化版 vs 基线对比。');
  lines.push('');

  const failures = steps.filter((s) => !s.ok);
  const failedTests = acceptance.items.filter((i) => i.status === 'failed');
  if (failures.length || failedTests.length) {
    lines.push('## 七、失败详情');
    lines.push('');
    for (const f of failures) {
      lines.push(`### 步骤 ${f.id} 失败`);
      lines.push('');
      lines.push('```text');
      lines.push(f.outputTail || '(无输出)');
      lines.push('```');
      lines.push('');
    }
    for (const t of failedTests) {
      lines.push(`### 验收用例失败：${t.title}`);
      lines.push('');
      lines.push('```text');
      lines.push((t.failureMessages ?? []).join('\n') || '(无失败信息)');
      lines.push('```');
      lines.push('');
    }
  }
  return lines.join('\n');
}

function main() {
  const startedAt = Date.now();
  mkdirSync(DOCS_DIR, { recursive: true });
  const tmpDir = mkdtempSync(join(tmpdir(), 'devseeker-verify-'));
  const acceptanceJson = join(tmpDir, 'acceptance.json');
  const recallOut = join(tmpDir, 'recall-selftest.md');
  const steps = [];

  try {
    const acceptanceRun = runStep(
      'acceptance',
      '优化目标验收测试（WP-01～WP-12 确定性目标）',
      process.execPath,
      [
        VITEST_BIN,
        'run',
        'tests/core/optimization-acceptance.test.ts',
        '--reporter=json',
        `--outputFile=${acceptanceJson}`,
      ],
      {
        timeoutMs: 180_000,
        displayCommand:
          'node node_modules/vitest/vitest.mjs run tests/core/optimization-acceptance.test.ts --reporter=json',
      },
    );
    steps.push(acceptanceRun.step);

    const acceptance = parseAcceptance(acceptanceJson);
    const wpMatrix = buildWpMatrix(acceptance.items);

    steps.push(
      runStep('type-check', 'TypeScript 类型检查（扩展 + webview）', NPM, ['run', 'type-check'], {
        timeoutMs: 300_000,
      }).step,
    );

    steps.push(
      runStep(
        'eval-type-check',
        'evals/ 独立 TypeScript 类型检查',
        process.execPath,
        [TSC_BIN, '-p', 'evals/tsconfig.json', '--noEmit'],
        { timeoutMs: 180_000 },
      ).step,
    );

    const unit = runStep('unit-tests', '全量单测回归（Vitest）', NPM, ['test'], {
      timeoutMs: 600_000,
    });
    steps.push(unit.step);
    const unitCounts = parseUnitCounts(`${unit.stdout}\n${unit.stderr}`);

    const bench = runStep('bench', 'Harness Bench（脚本化 Provider）', NPM, ['run', 'bench'], {
      timeoutMs: 300_000,
      env: { BENCH_LABEL: 'verify-optimization' },
    });
    steps.push(bench.step);

    const recall = runStep(
      'recall-selftest',
      '检索召回度量管线 selftest（100 条夹具）',
      process.execPath,
      [
        'scripts/bench-recall.mjs',
        '--selftest',
        '--label',
        'verify-selftest',
        '--out',
        recallOut,
      ],
      {
        timeoutMs: 120_000,
        displayCommand: 'node scripts/bench-recall.mjs --selftest --label verify-selftest',
      },
    );
    steps.push(recall.step);

    steps.push(
      runStep('build', '构建扩展与 Headless CLI bundle', process.execPath, ['esbuild.mjs'], {
        timeoutMs: 180_000,
      }).step,
    );

    steps.push(
      runStep('cli-smoke', 'Headless CLI --help 冒烟', process.execPath, ['out/cli.js', '--help'], {
        timeoutMs: 60_000,
      }).step,
    );

    const metrics = {
      coreTools: countCoreTools(),
      recallFixture: readRecallFixture(),
      evalTasks: countEvalTasks(),
      unitTests: unitCounts,
      bench: readBenchMetrics(bench.step.ok),
      recallSelftest: recall.step.ok
        ? parseRecallSelftest(recall.stdout)
        : { k: null, hitAtK: null, mrr: null, note: 'selftest 未运行或失败' },
    };

    const goals = buildGoals(metrics, wpMatrix, steps);
    const deterministicGoals = goals.filter((g) => g.status !== 'external');
    const overallByTests =
      acceptance.total > 0 &&
      acceptance.failed === 0 &&
      acceptance.parseError === null &&
      wpMatrix.every((w) => w.status === 'passed');
    const deterministicPassed =
      steps.every((s) => s.ok) &&
      overallByTests &&
      deterministicGoals.every((g) => g.status !== 'fail');

    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
      overall: {
        deterministicPassed,
        stepsPassed: steps.filter((s) => s.ok).length,
        stepsTotal: steps.length,
        acceptancePassed: acceptance.passed,
        acceptanceTotal: acceptance.total,
        realModelEvalIncluded: false,
      },
      acceptance,
      wpMatrix,
      goals,
      metrics,
      steps,
    };

    writeFileSync(REPORT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8');
    writeFileSync(REPORT_MD, renderMarkdown(report) + '\n', 'utf8');

    log('');
    log(`[verify] 验收用例：${acceptance.passed}/${acceptance.total} 通过`);
    log(`[verify] 步骤：${steps.filter((s) => s.ok).length}/${steps.length} 通过`);
    log(`[verify] 确定性验收：${deterministicPassed ? 'PASS' : 'FAIL'}`);
    log(`[verify] 报告：${REPORT_MD}`);
    log(`[verify] JSON：${REPORT_JSON}`);
    process.exitCode = deterministicPassed ? 0 : 1;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
