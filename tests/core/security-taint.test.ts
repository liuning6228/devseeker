/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M8-3 · 污点规则引擎白盒测试（security-taint）
 *
 * 覆盖：五类漏洞各命中 + 受信写法不误报 + diff 只扫新增行 +
 * 统一分级/取最坏 + 表格输出（含严重度降序）。
 * 注：本文件里的"漏洞样本串"是**故意的检测 fixture**，非可执行代码路径。
 */

import { describe, it, expect } from 'vitest';
import {
  scanTaint,
  scanTaintDiff,
  scanFileTaint,
  formatTaintTable,
  maxSeverityOf,
  severityRank,
  TAINT_RULES,
  type VulnClass,
} from '../../src/core/security/taint-rules';
import { createIgnoreMatcher } from '../../src/core/security/ignore-rules';

// ─────────── 五类命中（含分级）───────────

describe('taint-rules · 五类漏洞命中', () => {
  const cases: Array<{ class: VulnClass; severity: string; line: string }> = [
    { class: 'command-injection', severity: 'critical', line: 'exec("rm -rf " + userInput)' },
    { class: 'command-injection', severity: 'critical', line: 'execSync(`ls ${dir}`)' },
    { class: 'sql-injection', severity: 'high', line: 'db.query(`SELECT * FROM u WHERE id=${id}`)' },
    { class: 'sql-injection', severity: 'high', line: 'db.query("SELECT * FROM t WHERE id=" + id)' },
    { class: 'xss', severity: 'medium', line: 'el.innerHTML = userInput;' },
    { class: 'xss', severity: 'medium', line: 'document.write(userInput)' },
    { class: 'deserialization', severity: 'high', line: 'const o = yaml.load(req.body.cfg)' },
    { class: 'deserialization', severity: 'high', line: 'vm.runInNewContext(payload)' },
    { class: 'path-traversal', severity: 'medium', line: 'fs.readFileSync(path.join(root, req.params.file))' },
  ];
  for (const c of cases) {
    it(`命中 ${c.class} (${c.severity})`, () => {
      const findings = scanTaint(c.line, 'sample.ts');
      const hit = findings.find((f) => f.class === c.class);
      expect(hit, `未命中：${c.line}`).toBeDefined();
      expect(hit!.severity).toBe(c.severity);
      expect(hit!.file).toBe('sample.ts');
    });
  }
});

// ─────────── 受信写法不误报 ───────────

describe('taint-rules · 受信/安全写法 0 findings', () => {
  const clean = [
    'execFile("ls", ["-la"])',
    "db.query('SELECT * FROM u WHERE id = ?', [id])",
    'el.textContent = userInput;',
    'const o = JSON.parse(str);',
    'const cfg = yaml.safe_load(text);',
    'fs.readFileSync(path.join(root, "config.json"), "utf8")',
    'export const VERSION = "1.0.0";',
  ];
  for (const line of clean) {
    it(`不误报：${line}`, () => {
      expect(scanTaint(line, 'clean.ts')).toHaveLength(0);
    });
  }
});

// ─────────── 行号与文件标注 ───────────

it('taint · 逐行行号正确', () => {
  const text = 'const a = 1;\nconst b = 2;\nel.innerHTML = userInput;\n';
  const findings = scanTaint(text, 'x.ts');
  expect(findings).toHaveLength(1);
  expect(findings[0].line).toBe(3);
});

// ─────────── scanTaintDiff：只扫新增行 ───────────

describe('taint · diff 只检查新增行', () => {
  it('召回 + 行，忽略 - 行与上下文', () => {
    const diff = [
      'diff --git a/s.js b/s.js',
      '--- a/s.js',
      '+++ b/s.js',
      '@@ -1,2 +1,3 @@',
      ' const keep = 1;',
      '-exec("safe " + oldVar);',
      '+exec("rm -rf " + userInput);',
    ].join('\n');
    const findings = scanTaintDiff(diff);
    const cmdInj = findings.filter((f) => f.class === 'command-injection');
    expect(cmdInj).toHaveLength(1);
    expect(cmdInj[0].file).toBe('s.js'); // +++ b/s.js → 去 b/ 前缀，口径同 secret-scan
    expect(cmdInj[0].line).toBe(2); // 上下文 const keep=新增行1；+exec=新增行2
  });

  it('删除危险行不报（只 + 行负责）', () => {
    const diff = ['+++ b/s.js', '@@ -1 +0,0 @@', '-exec("rm -rf " + userInput);'].join('\n');
    expect(scanTaintDiff(diff)).toHaveLength(0);
  });
});

// ─────────── scanFileTaint：忽略路径 ───────────

it('taint · scanFileTaint 命中忽略清单返回空', () => {
  // 默认 matcher 会排除 node_modules 等，走该路径应被跳过
  const matcher = createIgnoreMatcher('');
  const findings = scanFileTaint('exec("rm " + x)', 'node_modules/foo/index.js', matcher);
  expect(findings).toHaveLength(0);
});

// ─────────── 分级工具 ───────────

describe('taint · 分级与取最坏', () => {
  it('severityRank 单调', () => {
    expect(severityRank('critical')).toBeGreaterThan(severityRank('high'));
    expect(severityRank('high')).toBeGreaterThan(severityRank('medium'));
    expect(severityRank('medium')).toBeGreaterThan(severityRank('low'));
  });

  it('maxSeverityOf 取最高，空集 undefined', () => {
    expect(maxSeverityOf([{ severity: 'low' }, { severity: 'critical' }, { severity: 'medium' }])).toBe('critical');
    expect(maxSeverityOf([{ severity: 'medium' }, { severity: 'high' }])).toBe('high');
    expect(maxSeverityOf([])).toBeUndefined();
  });
});

// ─────────── 表格输出 ───────────

describe('taint · formatTaintTable', () => {
  it('空集明确 0 findings', () => {
    expect(formatTaintTable([])).toContain('0 findings');
  });

  it('按严重度降序，critical 在最上', () => {
    const findings = scanTaint(
      ['el.innerHTML = userInput;', 'exec("rm " + x);'].join('\n'),
      'a.ts',
    );
    const table = formatTaintTable(findings);
    const critIdx = table.indexOf('critical');
    const medIdx = table.indexOf('medium');
    expect(critIdx).toBeGreaterThan(-1);
    expect(critIdx).toBeLessThan(medIdx);
  });
});

// ─────────── 规则集完整性 ───────────

it('taint · 规则集覆盖方案五类且 id 唯一', () => {
  const classes = new Set(TAINT_RULES.map((r) => r.class));
  for (const c of ['sql-injection', 'command-injection', 'xss', 'deserialization', 'path-traversal']) {
    expect(classes.has(c as VulnClass)).toBe(true);
  }
  const ids = TAINT_RULES.map((r) => r.id);
  expect(new Set(ids).size).toBe(ids.length);
});
