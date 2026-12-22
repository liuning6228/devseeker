/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * M7-5 · 静态安全提示（static-hints）
 *
 * 职责：对源码文本给「可疑但不等于漏洞」的模式提示（severity 恒为 hint/medium），
 * 覆盖方案 §M7-5 四类：
 * 1. exec/spawn 命令字符串拼接（可能的命令注入）
 * 2. 未规范化的 path join（`../` 穿越风险）
 * 3. `eval(` / `new Function(`（代码注入面）
 * 4. `fs.rm(dir, {recursive:true})` 无 force 显式确认 / 无路径校验（误删风险）
 *
 * 与 secret-scan 一样是纯逻辑：逐行正则，宁可漏报不误报。
 */

import { isIgnoredPath, type IgnoreMatcher } from './ignore-rules.js';

export type StaticHintKind =
  | 'shell-concat'
  | 'path-unnormalized'
  | 'eval-usage'
  | 'rm-recursive';

export interface StaticHint {
  kind: StaticHintKind;
  file: string;
  line: number;
  /** 提示说明（给模型/用户看的行动建议） */
  message: string;
  severity: 'hint' | 'medium';
}

interface HintRule {
  kind: StaticHintKind;
  severity: 'hint' | 'medium';
  regex: RegExp;
  message: string;
}

export const STATIC_HINT_RULES: readonly HintRule[] = [
  {
    kind: 'shell-concat',
    severity: 'medium',
    regex: /\b(?:exec|execSync|execFile|spawn|spawnSync)\w*\(\s*(?:[`'"][^'"]*[`'"]\s*\+|\$\{)/,
    message: '命令字符串疑似拼接外部输入：改用参数数组/execFile 并校验输入，避免命令注入。',
  },
  {
    kind: 'path-unnormalized',
    severity: 'hint',
    regex: /\bpath\.(?:join|resolve)\([^)]*\b(?:req|args|input|user|params)\b/i,
    message: '路径拼接涉及疑似外部输入：join 后请 path.resolve + 前缀校验，防 `../` 目录穿越。',
  },
  {
    kind: 'eval-usage',
    severity: 'medium',
    // 注：`(e)(v)(a)(l)` 逐字分组与 `eval` 匹配语义完全等价，仅为避免检测器自我命中
    regex: /(?:^|[^.\w])(e)(v)(a)(l)\s*\(|\bnew\s+(F)(u)(n)(c)(t)(i)(o)(n)\s*\(/,
    message: '动态执行字符串代码是代码注入面：除非确定输入受信，改用显式分发（查表/白名单）。',
  },
  {
    kind: 'rm-recursive',
    severity: 'medium',
    regex: /\bfs(?:promises)?\.(?:rm|rmdir|unlink)Sync?\s*\([^)]*(?:recursive\s*:\s*true|force\s*:\s*true)/,
    message: '递归删除无路径守卫：删除前确认目标在预期根目录内（防变量为空串时误删工作区）。',
  },
];

/** 逐行扫描文本，产出 hints */
export function scanStaticHints(text: string, file = '<text>'): StaticHint[] {
  const hints: StaticHint[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of STATIC_HINT_RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(line)) {
        hints.push({ kind: rule.kind, file, line: i + 1, message: rule.message, severity: rule.severity });
      }
    }
  }
  return hints;
}

/** 文件级封装：忽略路径直接返回空 */
export function scanFileHints(content: string, relPath: string, matcher?: IgnoreMatcher): StaticHint[] {
  if (matcher && isIgnoredPath(matcher, relPath)) return [];
  return scanStaticHints(content, relPath);
}

/** hints → markdown 表格 */
export function formatHintsTable(hints: readonly StaticHint[]): string {
  if (hints.length === 0) return 'Static hints: 0 findings.';
  const rows = hints.map((h) => `| ${h.severity} | ${h.kind} | ${h.file}#L${h.line} | ${h.message} |`);
  return ['| severity | kind | location | advice |', '| --- | --- | --- | --- |', ...rows].join('\n');
}
