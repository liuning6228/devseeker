#!/usr/bin/env node
/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-A · 基准报告渲染器
 *
 * 输入：bench/out/history.json（每次跑批追加一条）
 * 输出：docs/BENCH.md
 *
 * 报告必须自带口径声明：本表全部是 Harness 侧指标（脚本化 Provider，不调真实模型），
 * Qoder 对照列由人工在同一任务集、同一模型下跑一遍填写，机器不覆盖。
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const HISTORY = join(HERE, 'out', 'history.json');
const OUT_MD = join(ROOT, 'docs', 'BENCH.md');

const fmt = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : String(n ?? '-'));
const pct = (n) => (typeof n === 'number' ? `${(n * 100).toFixed(1)}%` : '-');

function taskTable(run) {
  const head =
    '| 任务 | 类别 | 轮次 | 工具调用 | 工具往返 | 上行字节 | system 抖动/轮 | 前缀可复用率 | `<edit_context>` 落位(S/T/U) | steering(入队/生效) |\n';
  const sep = '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n';
  const rows = run.tasks
    .map(
      (t) =>
        `| ${t.id} ${t.label} | ${t.category} | ${t.turns} | ${t.toolCalls} | ${t.toolRounds} | ` +
        `${fmt(t.promptBytesTotal)} | ${fmt(t.systemByteChurnPerTurn)} | ${pct(t.cacheablePrefixRatio)} | ` +
        `${t.editContextInSystem}/${t.editContextInToolTail}/${t.editContextInUser} | ` +
        `${t.steeringQueued ?? 0}/${t.steeringApplied ?? 0} |`,
    )
    .join('\n');
  return head + sep + rows + '\n';
}

/** M7-1 · 兼容尚未产出该字段的旧基线记录 */
const sumSteering = (key) => (r) =>
  r.tasks.reduce((a, t) => a + (typeof t[key] === 'number' ? t[key] : 0), 0);

function diffTable(base, cur) {
  const cols = [
    ['turns', '轮次', (r) => r.summary.turns, (v) => fmt(v)],
    ['promptBytesTotal', '上行字节', (r) => r.summary.promptBytesTotal, (v) => fmt(v)],
    ['systemByteChurnPerTurn', 'system 抖动/轮', (r) => r.summary.systemByteChurnPerTurn, (v) => fmt(v)],
    ['cacheablePrefixRatio', '前缀可复用率', (r) => r.summary.cacheablePrefixRatio, (v) => pct(v)],
    ['editContextInSystem', '`<edit_context>` 进 system 次数', (r) =>
      r.tasks.reduce((a, t) => a + t.editContextInSystem, 0), (v) => fmt(v)],
    ['editContextInToolTail', '`<edit_context>` 进 tool 尾部次数', (r) =>
      r.tasks.reduce((a, t) => a + t.editContextInToolTail, 0), (v) => fmt(v)],
    ['steeringQueued', '追加指令入队条数（M7-1）', sumSteering('steeringQueued'), (v) => fmt(v)],
    ['steeringApplied', '追加指令生效条数（M7-1）', sumSteering('steeringApplied'), (v) => fmt(v)],
  ];
  const head = '| 指标 | 基准 | 当前 | 差值 |\n| --- | --- | --- | --- |\n';
  const rows = cols
    .map(([, label, pick, show]) => {
      const b = pick(base);
      const c = pick(cur);
      const delta = typeof b === 'number' && typeof c === 'number' ? c - b : NaN;
      const sign = Number.isFinite(delta) && delta > 0 ? '+' : '';
      return `| ${label} | ${show(b)} | ${show(c)} | ${Number.isFinite(delta) ? sign + show(Number(delta.toFixed(4))) : '-'} |`;
    })
    .join('\n');
  return head + rows + '\n';
}

async function main() {
  let history = [];
  try {
    history = JSON.parse(await readFile(HISTORY, 'utf-8'));
  } catch {
    console.error('[bench] 缺少 bench/out/history.json，请先运行 vitest -c vitest.bench.config.ts');
    process.exit(1);
  }
  const cur = history[history.length - 1];
  const base = history.length > 1 ? history[0] : null;

  const lines = [];
  lines.push('# 基准报告（M7-A · Harness Bench）');
  lines.push('');
  lines.push(`> 自动生成，请勿手改。生成时间：${cur.generatedAt} · label：\`${cur.label}\``);
  lines.push('>');
  lines.push(`> **口径**：${cur.note}`);
  lines.push('> 系统抖动/前缀可复用率是 **C1（前缀缓存纪律）** 的直接度量；');
  lines.push('> 真实模型质量与成本回收需另行用真 key 手工验证，结果写在文末人工表。');
  lines.push('');
  lines.push('## 一、整体汇总');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| 任务数 | ${cur.tasks.length} |`);
  lines.push(`| LLM 轮次合计 | ${fmt(cur.summary.turns)} |`);
  lines.push(`| 工具调用合计 | ${fmt(cur.summary.toolCalls)} |`);
  lines.push(`| 上行字节合计 | ${fmt(cur.summary.promptBytesTotal)} |`);
  lines.push(`| system 抖动/轮 | ${fmt(cur.summary.systemByteChurnPerTurn)} |`);
  lines.push(`| 前缀可复用率（均值） | ${pct(cur.summary.cacheablePrefixRatio)} |`);
  lines.push(`| \`<edit_context>\` 进 system | ${fmt(cur.summary.editContextInSystem)} |`);
  lines.push(`| \`<edit_context>\` 进 tool 尾部 | ${fmt(cur.summary.editContextInToolTail)} |`);
  lines.push(`| 追加指令入队（M7-1） | ${fmt(sumSteering('steeringQueued')(cur))} |`);
  lines.push(`| 追加指令生效（M7-1） | ${fmt(sumSteering('steeringApplied')(cur))} |`);
  lines.push('');
  lines.push('## 二、逐任务');
  lines.push('');
  lines.push(taskTable(cur));

  if (base) {
    lines.push('## 三、与基准的差值');
    lines.push('');
    lines.push(`基准 label：\`${base.label}\`（${base.generatedAt}）`);
    lines.push('');
    lines.push(diffTable(base, cur));
  }

  lines.push('## 四、Qoder 人工对照（同任务集、同模型，人工填写）');
  lines.push('');
  lines.push('| 任务 | DevSeeker 轮次 | Qoder 轮次 | DevSeeker 返工 | Qoder 返工 | 备注 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const t of cur.tasks) {
    lines.push(`| ${t.id} | ${t.turns} |  |  |  |  |`);
  }
  lines.push('');
  lines.push('## 五、指标定义');
  lines.push('');
  lines.push('- **system 抖动/轮**：相邻两轮首条 system 消息的字节变化量之和 / (轮次-1)。追加式污染按增量计，整体重写按全量计。理想值 0。');
  lines.push('- **前缀可复用率**：相邻两轮"逐条消息对齐"的最长公共前缀字节占比均值。必须逐条比较——整体字符串比较会把 system 尾部追加误判为可复用前缀。');
  lines.push('- **`<edit_context>` 落位 (S/T/U)**：该上下文块出现在 system / tool 结果尾部 / user 消息中的次数。M7-0 的验收口径是 S→0、T 保持同等覆盖。');
  lines.push('- **工具往返**：含 ≥1 次工具调用的轮次数，衡量串行往返开销。');
  lines.push('- **steering(入队/生效)**：M7-1 运行中追加指令的条数。入队 = 用户输入被塞进队列的次数；生效 = `steering_applied` 事件次数（按批次计，一批可含多条）。baseline 无 `steerUser()` 时恒为 0。');
  lines.push('');

  await mkdir(dirname(OUT_MD), { recursive: true });
  await writeFile(OUT_MD, lines.join('\n'), 'utf-8');
  console.log(`[bench] 已写入 docs/BENCH.md（label=${cur.label}，任务=${cur.tasks.length} 条）`);
}

main().catch((e) => {
  console.error('[bench] 报告生成失败：', e);
  process.exit(1);
});
