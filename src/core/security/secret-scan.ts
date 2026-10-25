/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-5 · 密钥/凭证扫描（secret-scan）
 *
 * 职责：对「文本 / unified diff / 工作区文件」做模式化凭证检测，输出 findings 表格。
 * 纯逻辑、零依赖、可白盒测试 —— 实际文件遍历在 security_scan 工具层完成。
 *
 * 模式集（方案 §M7-5）：私钥块 / AWS AK / 阿里云 AK / GitCode·GitHub PAT / JWT /
 * 通用赋值型 secret / `.env*` 文件名提醒。
 *
 * 边界口径（对齐云端扫描话术）：本扫描**全程本地执行**，不上传任何内容；
 * findings 只输出「类型 + 位置 + 掩码摘录」，绝不回显完整密钥。
 */

import { isIgnoredPath, type IgnoreMatcher } from './ignore-rules.js';

/** 凭证类型 */
export type SecretKind =
  | 'private-key'
  | 'aws-access-key'
  | 'aliyun-access-key'
  | 'personal-access-token'
  | 'jwt'
  | 'generic-secret'
  | 'slack-token'
  | 'env-filename';

/** 单条密钥 finding */
export interface SecretFinding {
  kind: SecretKind;
  /** 相对路径（diff 扫描时可为 '<diff>' 占位） */
  file: string;
  /** 1-based 行号；无法定位时 0 */
  line: number;
  /** 掩码后的摘录（绝不含完整秘密） */
  excerpt: string;
  /** 严重级：credential 泄露 = high，文件名提醒 = info */
  severity: 'high' | 'medium' | 'info';
}

/** 一条已编译的检测规则 */
export interface SecretRule {
  kind: SecretKind;
  severity: 'high' | 'medium' | 'info';
  regex: RegExp;
}

/**
 * 检测模式集。逐行匹配；每条正则刻意写得保守（宁可漏报不误报），
 * generic-secret 要求引号 + 足够长度 + 非常见占位值。
 */
export const SECRET_RULES: readonly SecretRule[] = [
  { kind: 'private-key', severity: 'high', regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/ },
  { kind: 'aws-access-key', severity: 'high', regex: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'aws-access-key', severity: 'high', regex: /\baws_secret_access_key\b\s*[=:]\s*["']?[A-Za-z0-9/+=]{30,}["']?/i },
  { kind: 'aliyun-access-key', severity: 'high', regex: /\bLTAI[A-Za-z0-9]{12,20}\b/ },
  // GitCode/GitHub 类 PAT：ghp_/glpat_/gcpt_ 前缀 + 长尾；以及 classic token 40hex
  { kind: 'personal-access-token', severity: 'high', regex: /\b(?:ghp|gho|ghu|ghs|ghr|glpat|gcpt)_[A-Za-z0-9_-]{20,}\b/ },
  { kind: 'personal-access-token', severity: 'medium', regex: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  // JWT：三段 base64url，header 固定 eyJ 开头
  { kind: 'jwt', severity: 'medium', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { kind: 'slack-token', severity: 'high', regex: /\bxox[aprsbe]-[A-Za-z0-9-]{20,}\b/ },
  // 赋值型通用 secret：key 含 password/token/secret/apikey，值为引号内 ≥12 位非常见占位
  {
    kind: 'generic-secret',
    severity: 'medium',
    regex: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*"?\s*[=:]\s*["']?[^"'\s${}<>]{12,}["']?/i,
  },
];

/** 常见占位/示例值（命中则视为噪声，丢弃） */
const PLACEHOLDER_VALUES = /^(?:your[_-]?|xxx+|yyy+|changeme|placeholder|example|dummy|test[_-]?|<[^>]+>)/i;

/** 掩码摘录：保留前 4 后 2，中间打星，总长 ≤24 */
export function maskExcerpt(match: string): string {
  const flat = match.replace(/\s+/g, ' ').trim();
  if (flat.length <= 8) return '*'.repeat(flat.length);
  const head = flat.slice(0, 4);
  const tail = flat.slice(-2);
  const mid = '*'.repeat(Math.min(12, Math.max(3, flat.length - 6)));
  const out = `${head}${mid}${tail}`;
  return out.length > 24 ? `${out.slice(0, 24)}…` : out;
}

/** 扫描一段文本（按行）。file 用于给 finding 标注来源 */
export function scanText(text: string, file = '<text>'): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      const m = rule.regex.exec(line);
      if (!m) continue;
      // generic-secret 命中值若像占位样例 → 噪声，丢弃
      if (rule.kind === 'generic-secret') {
        const value = (m[0].split(/[=:]/).pop() ?? '').replace(/["']/g, '').trim();
        if (PLACEHOLDER_VALUES.test(value)) continue;
      }
      findings.push({
        kind: rule.kind,
        file,
        line: i + 1,
        excerpt: maskExcerpt(m[0]),
        severity: rule.severity,
      });
    }
  }
  return findings;
}

/**
 * 扫描 unified diff：**只检查新增行**（`+` 前缀，排除 `+++` 文件头）。
 * 上下文/删除行不应为"将要提交的内容"负责。
 */
export function scanDiff(diffText: string, fileLabel = '<diff>'): SecretFinding[] {
  const findings: SecretFinding[] = [];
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
    if (raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('--- ')) continue; // 文件头/元数据行：不参与行号计数
    if (raw.startsWith('-') || raw.startsWith('\\')) continue;
    if (raw.startsWith('+')) {
      newLineNo++;
      for (const f of scanText(raw.slice(1), currentFile)) {
        findings.push({ ...f, line: newLineNo });
      }
      continue;
    }
    newLineNo++;
  }
  return findings;
}

/** 对文件路径的便捷封装：忽略路径直接返回空 */
export function scanFileContent(content: string, relPath: string, matcher?: IgnoreMatcher): SecretFinding[] {
  if (matcher && isIgnoredPath(matcher, relPath)) return [];
  const findings = scanText(content, relPath);
  // `.env*` 文件名本身即提醒（无论内容是否命中模式）
  if (/(^|\/)\.env(?:\.[^/]+)?$/.test(relPath)) {
    findings.unshift({ kind: 'env-filename', file: relPath, line: 0, excerpt: relPath, severity: 'info' });
  }
  return findings;
}

/** findings → markdown 表格（工具输出用；空表返回明确"0 findings"） */
export function formatFindingsTable(findings: readonly SecretFinding[]): string {
  if (findings.length === 0) return 'Security scan: 0 findings.';
  const rows = findings.map(
    (f) => `| ${f.severity} | ${f.kind} | ${f.file}${f.line > 0 ? `#L${f.line}` : ''} | ${f.excerpt} |`,
  );
  return ['| severity | kind | location | excerpt（已掩码） |', '| --- | --- | --- | --- |', ...rows].join('\n');
}
