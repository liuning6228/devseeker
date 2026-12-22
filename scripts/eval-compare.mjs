#!/usr/bin/env node
/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 *
 * 对比两次真实模型评测结果（evals/out/*.json），输出逐任务与聚合差异。
 * 不替用户判定“能力升降”结论：只在 ok / 轮次 / token / 工具失败 / 耗时等
 * 可量化字段上给出事实差异，供版本 A/B 使用。
 *
 * 用法：
 *   node scripts/eval-compare.mjs <baseline.json> <candidate.json> [--out docs/EVAL-COMPARE.md] [--json]
 */

import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function totalTokens(task) {
  const prompt = numOrNull(task.promptTokens);
  const completion = numOrNull(task.completionTokens);
  if (prompt === null || completion === null) return null;
  return prompt + completion;
}

function sumKnown(values) {
  const known = values.filter((v) => v !== null);
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0);
}

function metric(task, key) {
  if (key === 'totalTokens') return totalTokens(task);
  return numOrNull(task[key]);
}

function delta(before, after) {
  if (before === null || after === null) return null;
  return after - before;
}

/**
 * 纯函数对比：输入是 evals/runner 输出 summary（含 tasks[]）。
 */
export function compareEvalRuns(baseline, candidate) {
  const beforeTasks = new Map((baseline?.tasks ?? []).map((t) => [t.id, t]));
  const afterTasks = new Map((candidate?.tasks ?? []).map((t) => [t.id, t]));
  const ids = [...new Set([...beforeTasks.keys(), ...afterTasks.keys()])];
  const tasks = ids.map((id) => {
    const before = beforeTasks.get(id);
    const after = afterTasks.get(id);
    const fields = ['turns', 'toolCalls', 'toolExecutions', 'toolFailures', 'durationMs', 'totalTokens'];
    return {
      id,
      title: after?.title ?? before?.title ?? id,
      beforeOk: before?.ok ?? null,
      afterOk: after?.ok ?? null,
      changed: before?.ok !== undefined && after?.ok !== undefined && before.ok !== after.ok,
      metrics: Object.fromEntries(fields.map((f) => [
        f,
        {
          before: before ? metric(before, f) : null,
          after: after ? metric(after, f) : null,
        },
      ])),
    };
  });

  const common = ids.filter((id) => beforeTasks.has(id) && afterTasks.has(id));
  const aggregate = {};
  for (const field of ['turns', 'toolCalls', 'toolExecutions', 'toolFailures', 'durationMs', 'totalTokens']) {
    const beforeValues = common.map((id) => metric(beforeTasks.get(id), field));
    const afterValues = common.map((id) => metric(afterTasks.get(id), field));
    const beforeSum = sumKnown(beforeValues);
    const afterSum = sumKnown(afterValues);
    aggregate[field] = {
      before: beforeSum,
      after: afterSum,
      delta: delta(beforeSum, afterSum),
      samplesBefore: beforeValues.filter((v) => v !== null).length,
      samplesAfter: afterValues.filter((v) => v !== null).length,
    };
  }
  const beforePassed = (baseline?.tasks ?? []).filter((t) => t.ok).length;
  const afterPassed = (candidate?.tasks ?? []).filter((t) => t.ok).length;
  return {
    baseline: {
      provider: baseline?.provider ?? null,
      model: baseline?.model ?? null,
      generatedAt: baseline?.generatedAt ?? null,
      total: baseline?.tasks?.length ?? 0,
      passed: beforePassed,
    },
    candidate: {
      provider: candidate?.provider ?? null,
      model: candidate?.model ?? null,
      generatedAt: candidate?.generatedAt ?? null,
      total: candidate?.tasks?.length ?? 0,
      passed: afterPassed,
    },
    passedDelta: afterPassed - beforePassed,
    commonTasks: common.length,
    improved: tasks.filter((t) => t.beforeOk === false && t.afterOk === true).map((t) => t.id),
    regressed: tasks.filter((t) => t.beforeOk === true && t.afterOk === false).map((t) => t.id),
    missingInCandidate: ids.filter((id) => beforeTasks.has(id) && !afterTasks.has(id)),
    missingInBaseline: ids.filter((id) => afterTasks.has(id) && !beforeTasks.has(id)),
    aggregate,
    tasks,
  };
}

function fmt(v) {
  if (v === null || v === undefined) return '—';
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
}

export function formatEvalComparison(result) {
  const lines = [];
  lines.push('# 真实模型评测对比');
  lines.push('');
  lines.push(`- 基线：${result.baseline.provider ?? '?'} / ${result.baseline.model ?? '?'} @ ${result.baseline.generatedAt ?? '?'}（${result.baseline.passed}/${result.baseline.total} 通过）`);
  lines.push(`- 候选：${result.candidate.provider ?? '?'} / ${result.candidate.model ?? '?'} @ ${result.candidate.generatedAt ?? '?'}（${result.candidate.passed}/${result.candidate.total} 通过）`);
  lines.push(`- 通过数变化：${result.passedDelta >= 0 ? '+' : ''}${result.passedDelta}`);
  lines.push(`- 共同任务数：${result.commonTasks}；改善：${result.improved.length}；回归：${result.regressed.length}`);
  if (result.missingInCandidate.length) lines.push(`- 候选缺少任务：${result.missingInCandidate.join(', ')}`);
  if (result.missingInBaseline.length) lines.push(`- 基线缺少任务：${result.missingInBaseline.join(', ')}`);
  lines.push('');
  lines.push('## 聚合指标（仅共同任务，token 仅统计两边均提供 usage 的任务）');
  lines.push('');
  lines.push('| 指标 | 基线 | 候选 | 变化 |');
  lines.push('|---|---:|---:|---:|');
  const labels = {
    turns: '助手轮次',
    toolCalls: '工具调用',
    toolExecutions: '已结算工具执行',
    toolFailures: '工具失败',
    durationMs: '总耗时 ms',
    totalTokens: 'token（prompt+completion）',
  };
  for (const [key, label] of Object.entries(labels)) {
    const a = result.aggregate[key];
    lines.push(`| ${label} | ${fmt(a.before)} | ${fmt(a.after)} | ${fmt(a.delta)} |`);
  }
  lines.push('');
  lines.push('## 逐任务');
  lines.push('');
  lines.push('| 任务 | 基线 | 候选 | 变化 | 轮次 | token（基线→候选） |');
  lines.push('|---|---|---|---|---|---|');
  for (const t of result.tasks) {
    const m = t.metrics;
    lines.push(
      `| ${t.id} | ${t.beforeOk === null ? '—' : t.beforeOk ? 'PASS' : 'FAIL'} | ${t.afterOk === null ? '—' : t.afterOk ? 'PASS' : 'FAIL'} | ${t.changed ? (t.afterOk ? '改善' : '回归') : '—'} | ${fmt(m.turns.before)}→${fmt(m.turns.after)} | ${fmt(m.totalTokens.before)}→${fmt(m.totalTokens.after)} |`,
    );
  }
  lines.push('');
  lines.push('> 口径：ok 由验证命令、测试完整性、回答内容断言、TaskLoop 异常与超时共同决定；token 缺失时显示 —，不做估算。');
  return lines.join('\n') + '\n';
}

function parseArgs(argv) {
  const args = { baseline: undefined, candidate: undefined, out: undefined, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') { args.out = argv[++i]; continue; }
    if (a === '--json') { args.json = true; continue; }
    if (a === '-h' || a === '--help') { args.help = true; continue; }
    if (a.startsWith('-')) throw new Error(`未知参数：${a}`);
    if (!args.baseline) args.baseline = a;
    else if (!args.candidate) args.candidate = a;
    else throw new Error(`多余参数：${a}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.baseline || !args.candidate) {
    console.log('用法：node scripts/eval-compare.mjs <baseline.json> <candidate.json> [--out file.md] [--json]');
    process.exitCode = args.help ? 0 : 2;
    return;
  }
  const baseline = JSON.parse(await fs.readFile(args.baseline, 'utf-8'));
  const candidate = JSON.parse(await fs.readFile(args.candidate, 'utf-8'));
  const result = compareEvalRuns(baseline, candidate);
  if (args.out) {
    await fs.mkdir(dirname(args.out), { recursive: true });
    await fs.writeFile(args.out, formatEvalComparison(result), 'utf-8');
  }
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatEvalComparison(result));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`[eval-compare] ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
