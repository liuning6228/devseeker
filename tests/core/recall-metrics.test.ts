/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-6 · 检索召回度量白盒测试
 *
 * 覆盖：
 * - hit@k / MRR 手算 fixture（含边界：命中在第 k 位、全 miss、MRR 不截断到 k）
 * - 路径匹配归一（分隔符 / 大小写 / 后缀）
 * - TS 与 download 侧 mjs 打分口径一致（防两处实现漂移）
 * - queries.json 夹具契约：30 条、id 唯一、期望路径均指向仓库真实文件
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  evaluateRecall,
  firstRelevantRank,
  pathMatches,
  normalizePath,
  formatRecallMarkdown,
  type RecallQuery,
  type QueryRetrieval,
} from '../../src/core/index/recall-metrics';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BENCH_RECALL_SCRIPT = join(REPO_ROOT, 'scripts', 'bench-recall.mjs');

/** spawn 干净 node import 被 guard 的 mjs，跑其 evaluateRecallMjs（避免 vitest 直接 import 带 shebang 的 .mjs） */
function mjsEvaluate(queries: unknown, retrievals: unknown, k: number) {
  const code =
    `import(${JSON.stringify(pathToFileURL(BENCH_RECALL_SCRIPT).href)}).then(m=>` +
    `process.stdout.write(JSON.stringify(m.evaluateRecallMjs(` +
    `${JSON.stringify(queries)}, ${JSON.stringify(retrievals)}, ${k}))))`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  return JSON.parse(out) as { hitAtK: number; mrr: number; perQuery: Array<{ firstRank: number | null }> };
}

describe('recall-metrics · hit@k / MRR 手算', () => {
  const queries: RecallQuery[] = [
    { id: 'a', query: '甲', relevantPaths: ['src/a.ts'] },
    { id: 'b', query: '乙', relevantPaths: ['src/b.ts', 'src/b2.ts'] },
    { id: 'c', query: '丙', relevantPaths: ['src/c.ts'] },
    { id: 'd', query: '丁', relevantPaths: ['src/d.ts'] },
  ];
  const retrievals: QueryRetrieval[] = [
    // a：第 1 位命中 → hit, RR=1
    { id: 'a', rankedPaths: ['src/a.ts', 'x', 'y'] },
    // b：期望 b2 在第 3 位（b 未出现）→ hit@10, RR=1/3
    { id: 'b', rankedPaths: ['z', 'w', 'src/b2.ts', 'v'] },
    // c：命中在第 12 位 → 前 10 不 hit，但 MRR 记 1/12（不截断）
    { id: 'c', rankedPaths: Array.from({ length: 11 }, (_, i) => `n${i}`).concat('src/c.ts') },
    // d：从不命中
    { id: 'd', rankedPaths: ['p', 'q'] },
  ];

  it('hit@10 与 MRR 组合正确', () => {
    const s = evaluateRecall(queries, retrievals, 10);
    expect(s.n).toBe(4);
    // 命中（前10）：a、b = 2；c 在第12位不算、d 无 → hit@10 = 0.5
    expect(s.hitAtK).toBeCloseTo(0.5, 6);
    // RR：1 + 1/3 + 1/12 + 0 = 1.4166… /4 = 0.3541…
    expect(s.mrr).toBeCloseTo(0.3542, 4);
  });

  it('空查询集 → 0/0 不炸', () => {
    const s = evaluateRecall([], [], 10);
    expect(s.n).toBe(0);
    expect(s.hitAtK).toBe(0);
    expect(s.mrr).toBe(0);
  });

  it('缺失 retrieval 的查询记 0 命中', () => {
    const s = evaluateRecall([{ id: 'x', query: 'x', relevantPaths: ['a'] }], [], 10);
    expect(s.hitAtK).toBe(0);
    expect(s.perQuery[0].firstRank).toBeNull();
  });

  it('firstRelevantRank：limit 截断 vs 全量', () => {
    const ranked = ['n1', 'src/target.ts', 'n3'];
    expect(firstRelevantRank(ranked, ['src/target.ts'])).toBe(2);
    expect(firstRelevantRank(ranked, ['src/target.ts'], 1)).toBeNull(); // 只看第 1 位
  });
});

describe('recall-metrics · 路径归一与匹配', () => {
  it('分隔符 / 大小写 / 前后缀归一后命中', () => {
    expect(normalizePath('.\\src\\A.ts')).toBe('src/a.ts');
    expect(pathMatches('src\\Core\\App.ts', 'src/core/app.ts')).toBe(true);
    // 后缀兼容：检索给全路径、期望写子路径
    expect(pathMatches('/abs/root/src/core/app.ts', 'src/core/app.ts')).toBe(true);
    expect(pathMatches('core', 'src/core/app.ts')).toBe(false); // 非整段边界不误判
  });
});

describe('recall-metrics · TS 与 mjs 打分口径一致（防漂移）', () => {
  it('同一输入两实现结果相同', () => {
    const queries: RecallQuery[] = [
      { id: 'a', query: '甲', relevantPaths: ['src/a.ts'] },
      { id: 'b', query: '乙', relevantPaths: ['src/b.ts'] },
    ];
    const retrievals: QueryRetrieval[] = [
      { id: 'a', rankedPaths: ['src/a.ts', 'no'] },
      { id: 'b', rankedPaths: ['no1', 'no2', 'src/b.ts'] },
    ];
    const ts = evaluateRecall(queries, retrievals, 10);
    const mjs = mjsEvaluate(queries, retrievals, 10);
    expect(mjs.hitAtK).toBe(ts.hitAtK);
    expect(mjs.mrr).toBe(ts.mrr);
    expect(mjs.perQuery.map((p) => p.firstRank)).toEqual(ts.perQuery.map((p) => p.firstRank));
  });
});

describe('queries.json 夹具契约', () => {
  const fixture = JSON.parse(readFileSync(join(REPO_ROOT, 'bench', 'recall', 'queries.json'), 'utf8')) as {
    k: number;
    queries: RecallQuery[];
  };

  it('k=10，恰好 30 条查询', () => {
    expect(fixture.k).toBe(10);
    expect(fixture.queries).toHaveLength(30);
  });

  it('id 唯一、query 含中文、relevantPaths 非空', () => {
    const ids = new Set(fixture.queries.map((q) => q.id));
    expect(ids.size).toBe(fixture.queries.length);
    const cjk = /[\u4e00-\u9fff]/;
    for (const q of fixture.queries) {
      expect(cjk.test(q.query)).toBe(true);
      expect(q.relevantPaths.length).toBeGreaterThan(0);
    }
  });

  it('每条期望路径都指向仓库真实文件（ground truth 不掺假）', () => {
    const missing: string[] = [];
    for (const q of fixture.queries) {
      for (const p of q.relevantPaths) {
        if (!existsSync(join(REPO_ROOT, p))) missing.push(`${q.id} → ${p}`);
      }
    }
    expect(missing, `不存在的期望路径：\n${missing.join('\n')}`).toEqual([]);
  });

  it('formatRecallMarkdown 输出含 hit@k / MRR 行', () => {
    const md = formatRecallMarkdown('e5-small', evaluateRecall(fixture.queries, [], 10));
    expect(md).toContain('hit@10');
    expect(md).toContain('MRR');
  });
});
