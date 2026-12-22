/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M8-3 · 污点（source→sink）规则引擎（taint-rules）
 *
 * 对 static-hints 的升级：从「可疑模式提示」推进到 **semgrep 风格的数据驱动规则集**，
 * 覆盖方案 M8-3 五类注入/越权漏洞，并统一结果分级（critical/high/medium/low），
 * 并入交接前置门禁的总体严重度。
 *
 * 设计约束（与 secret-scan / static-hints 一致）：
 * - 纯逻辑、零依赖、零网络、可白盒测试；实际文件遍历在 security_scan 工具层。
 * - **行内 source↔sink 共现**近似数据流：sink 调用的实参里出现动态输入
 *   （模板插值 / 字符串拼接 / req·params·query 等外-source）才判定，宁可漏报不误报。
 * - 每条规则带稳定 `id`（可被 .devseekerignore 之外的告警抑制引用）与修复建议。
 *
 * 规则集是数据（TAINT_RULES 数组），新增漏洞类别 = 追加一条规则，不改引擎。
 */

import { isIgnoredPath, type IgnoreMatcher } from './ignore-rules.js';

/** 漏洞类别（方案 M8-3 五类）。 */
export type VulnClass =
  | 'sql-injection'
  | 'command-injection'
  | 'xss'
  | 'deserialization'
  | 'path-traversal';

/** 统一分级（对齐 Critical/High/Med/Low）。 */
export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface TaintFinding {
  id: string;
  class: VulnClass;
  severity: FindingSeverity;
  file: string;
  line: number;
  message: string;
}

/** 数据驱动的污点规则：sink 与 source 在同一行共现即命中。 */
export interface TaintRule {
  id: string;
  class: VulnClass;
  severity: FindingSeverity;
  /** sink 调用与其实参里的动态 source 共现正则 */
  regex: RegExp;
  message: string;
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { critical: 3, high: 2, medium: 1, low: 0 };

/** 严重度排序（供工具与门禁取最坏）。 */
export function severityRank(s: FindingSeverity): number {
  return SEVERITY_RANK[s];
}

/** 取一组发现里的最高严重度；空集返回 undefined（无风险语义由调用方按 findings 数量判断）。 */
export function maxSeverityOf(findings: readonly { severity: FindingSeverity }[]): FindingSeverity | undefined {
  let top: FindingSeverity | undefined;
  for (const f of findings) {
    if (top === undefined || SEVERITY_RANK[f.severity] > SEVERITY_RANK[top]) top = f.severity;
  }
  return top;
}

/**
 * 规则集（M8-3）。正则只覆盖常见动态-web/CLI 代码写法，保守命中：
 * - command-injection 判 critical（可达 RCE）
 * - sql-injection / deserialization 判 high
 * - xss / path-traversal 判 medium
 */
export const TAINT_RULES: readonly TaintRule[] = [
  {
    id: 'tsql-template-interp',
    class: 'sql-injection',
    severity: 'high',
    regex: /\b(?:query|execute|raw|rawQuery|sequelize\.query|knex\.raw)\s*\(\s*[^)]*\$\{[^}]+\}/i,
    message: 'SQL 语句用模板插值拼接外部输入：改用参数化查询（? / $1 占位 + bind params）。',
  },
  {
    id: 'tsql-string-concat',
    class: 'sql-injection',
    severity: 'high',
    regex: /\b(?:query|execute|raw|rawQuery)\s*\(\s*(['"`])[^'"`]*\1\s*(?:\s*\+\s*\w|\w+\s*\+\s*['"])/i,
    message: 'SQL 语句字符串拼接变量：改用参数化查询，杜绝注入。',
  },
  {
    id: 'tcmd-concat',
    class: 'command-injection',
    severity: 'critical',
    regex: /\b(?:exec|execSync|spawn|spawnSync|execFile)\s*\(\s*[^)]*(?:\$\{[^}]+\}|(['"`])[^'"`]*\1\s*\+)/,
    message: '命令字符串拼接外部输入（可 RCE）：用 execFile + 参数数组，并对输入做白名单校验。',
  },
  {
    id: 'txss-innerhtml',
    class: 'xss',
    severity: 'medium',
    regex: /\.(?:innerHTML|outerHTML)\s*=\s*[^;]*(?:\$\{|req\.|params\.|query\.|user|input|payload)/i,
    message: '把疑似外部输入写入 innerHTML/outerHTML（DOM XSS）：改用 textContent，或输出前做 HTML 转义/净化。',
  },
  {
    id: 'txss-document-write',
    class: 'xss',
    severity: 'medium',
    regex: /\bdocument\s*\.\s*write(?:ln)?\s*\(\s*[^)]*(?:\$\{|req\.|params\.|user|input)/i,
    message: '向文档流写出动态内容（DOM XSS 汇）：改用 DOM API 赋值 textContent 或转义。',
  },
  {
    id: 'txss-react-dangerous',
    class: 'xss',
    severity: 'low',
    regex: /\bdangerouslySet\s*InnerHTML\s*[=:]\s*\{[^}]*(?:\$\{|req\.|props\.|__html\s*:\s*\w)/i,
    message: '把原始 HTML 直注 React 属性且绑定动态值：确认已净化（DOMPurify），否则有 XSS 风险。',
  },
  {
    id: 'tdeser-unsafe-load',
    class: 'deserialization',
    severity: 'high',
    regex: /\b(?:yaml\.load|pickle\.loads|node-serialize|serialize\.unserialize|vm\.runIn(?:NewContext|ThisContext|Context)|unserialize)\s*\(/i,
    message: '反序列化/动态执行不受信数据（可 RCE）：用安全加载器（yaml.safe_load / JSON.parse）并禁用对象/代码反序列化。',
  },
  {
    id: 'tpath-traversal',
    class: 'path-traversal',
    severity: 'medium',
    regex: /\b(?:path\.(?:join|resolve)|fs\.(?:promises\.)?(?:readFile|readFileSync|createReadStream|writeFile|appendFile))\s*\([^)]*(?:req\.|params\.|query\.|userInput|fileName|filename)/i,
    message: '路径拼接含疑似外部输入：resolve 后校验目标在允许的根目录内（normalize + 前缀判定），防 ../ 穿越。',
  },
];

/** 逐行扫描文本产出 taint findings。 */
export function scanTaint(text: string, file = '<text>'): TaintFinding[] {
  const findings: TaintFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of TAINT_RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(line)) {
        findings.push({ id: rule.id, class: rule.class, severity: rule.severity, file, line: i + 1, message: rule.message });
      }
    }
  }
  return findings;
}

/** 文件级封装：忽略路径直接返回空。 */
export function scanFileTaint(content: string, relPath: string, matcher?: IgnoreMatcher): TaintFinding[] {
  if (matcher && isIgnoredPath(matcher, relPath)) return [];
  return scanTaint(content, relPath);
}

/**
 * 扫描 unified diff：只检查新增行（`+` 前缀，排除 `+++` 文件头）。口径同 secret-scan。
 */
export function scanTaintDiff(diffText: string, fileLabel = '<diff>'): TaintFinding[] {
  const findings: TaintFinding[] = [];
  let currentFile = fileLabel;
  let newLineNo = 0;
  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith('+++ ')) {
      currentFile = raw.slice(4).split('\t')[0].replace(/^b\//, '') || fileLabel;
      newLineNo = 0;
      continue;
    }
    if (raw.startsWith('@@')) {
      const m = /@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(?:\s|$)/.exec(raw);
      newLineNo = m ? parseInt(m[1], 10) - 1 : newLineNo;
      continue;
    }
    if (raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('--- ')) continue;
    if (raw.startsWith('-') || raw.startsWith('\\')) continue;
    if (raw.startsWith('+')) {
      newLineNo++;
      for (const f of scanTaint(raw.slice(1), currentFile)) findings.push({ ...f, line: newLineNo });
      continue;
    }
    newLineNo++;
  }
  return findings;
}

/** findings → markdown 表格（空集明确返回 0 findings）。 */
export function formatTaintTable(findings: readonly TaintFinding[]): string {
  if (findings.length === 0) return 'Taint analysis: 0 findings.';
  const rows = findings
    .slice()
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])
    .map((f) => `| ${f.severity} | ${f.class} | ${f.file}#L${f.line} | ${f.id} | ${f.message} |`);
  return ['| severity | class | location | rule | advice |', '| --- | --- | --- | --- | --- |', ...rows].join('\n');
}
