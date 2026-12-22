/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M7-5 · 安全扫描忽略规则（.devseekerignore，.gitignore 简化语法）
 *
 * 职责：给 secret-scan / static-hints / dependency-audit 提供统一的路径排除，
 * 避免把 node_modules 子树、构建产物扫进 findings（噪声预算优先）。
 *
 * 语法支持（与 .gitignore 的常用子集对齐，刻意不做全量兼容）：
 * - 井号开头 = 注释行；空行忽略
 * - 感叹号前缀 = 取反（后匹配的取反规则可撤销前面的忽略）
 * - 双星号 = 跨段通配；单星号 = 单段通配（不跨斜杠）；问号 = 单字符
 * - 结尾斜杠 = 目录规则：路径中任意段等于该名称即忽略
 * - 不含通配符且不以斜杠结尾的规则按「路径段精确匹配」处理（如 dist、coverage）
 *
 * 内置默认排除（即使文件没写也生效）：与 scanner.DEFAULT_IGNORE_DIRS 的关键项对齐
 * —— node_modules/.git/out/dist/build/coverage + 常见锁文件不参与文本扫描。
 */

/** 一条已解析的忽略规则 */
export interface IgnoreRule {
  /** 原始模式文本（含取反前缀已剥离） */
  pattern: string;
  /** 是否取反规则（! 前缀） */
  negated: boolean;
  /** 目录规则（结尾 /） */
  dirOnly: boolean;
}

/** 一组忽略规则（可附根目录，用于把绝对路径转相对后再匹配） */
export interface IgnoreMatcher {
  rules: readonly IgnoreRule[];
}

/** 内置默认排除（任何 .devseekerignore 都叠加在这些之上） */
export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  'node_modules/',
  '.git/',
  '.hg/',
  '.svn/',
  'dist/',
  'out/',
  'build/',
  'coverage/',
  '.vite/',
  '*.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
];

/** 解析单行模式 → IgnoreRule；注释/空行返回 null */
export function parseIgnoreLine(line: string): IgnoreRule | null {
  const raw = line.trim();
  if (!raw || raw.startsWith('#')) return null;
  let pattern = raw;
  let negated = false;
  if (pattern.startsWith('!')) {
    negated = true;
    pattern = pattern.slice(1);
  }
  let dirOnly = false;
  if (pattern.endsWith('/')) {
    dirOnly = true;
    pattern = pattern.slice(0, -1);
  }
  // 去掉开头多余的 ./ 与 /（都以相对根路径匹配）
  pattern = pattern.replace(/^\.\//, '').replace(/^\//, '');
  if (!pattern) return null;
  return { pattern, negated, dirOnly };
}

/** 解析整个 ignore 文件内容 */
export function parseIgnoreContent(content: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of content.split(/\r?\n/)) {
    const r = parseIgnoreLine(line);
    if (r) rules.push(r);
  }
  return rules;
}

/** 把默认模式 + 用户内容合成一个 matcher（用户内容支持文件原文或模式数组） */
export function createIgnoreMatcher(userContent: string | readonly string[] = ''): IgnoreMatcher {
  const text = typeof userContent === 'string' ? userContent : userContent.join('\n');
  return {
    rules: [...parseIgnoreContent(DEFAULT_IGNORE_PATTERNS.join('\n')), ...parseIgnoreContent(text)],
  };
}

/** 模式 → 正则：`**` 跨段、`*` 单段、`?` 单字符；其余字符转义 */
function globToRegex(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // `**`（可带一个相邻 /）→ 跨段匹配
        out += '.*';
        i++;
        if (pattern[i + 1] === '/') i++;
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return new RegExp(`^${out}$`);
}

/** 单条规则是否命中归一化后的相对路径（`/` 分隔） */
function ruleMatches(rule: IgnoreRule, relPath: string): boolean {
  const segments = relPath.split('/');
  // 目录规则：任意父段等于纯名称模式（无通配）时命中，或前缀路径命中
  if (rule.dirOnly) {
    if (!/[*?]/.test(rule.pattern)) {
      // 纯名称目录规则：作为任意"非最后一段"的路径段出现即命中（父目录语义）
      return segments.slice(0, -1).includes(rule.pattern);
    }
    for (let i = 1; i < segments.length; i++) {
      if (globToRegex(rule.pattern).test(segments.slice(0, i).join('/'))) return true;
    }
    return false;
  }
  // 无通配且无 `/` 的模式 → 路径段精确匹配（任意层级），如 `dist`、`foo.env`
  if (!/[*?]/.test(rule.pattern) && !rule.pattern.includes('/')) {
    return segments.includes(rule.pattern);
  }
  // gitignore 语义：模式不含 `/` 时只匹配文件名段；含 `/` 时锚定整相对路径
  const target = rule.pattern.includes('/') ? relPath : segments[segments.length - 1];
  return globToRegex(rule.pattern).test(target);
}

/**
 * 判定相对路径是否被忽略。
 * 语义与 .gitignore 一致：**最后一条命中的规则**决定结果（取反可撤销忽略）。
 */
export function isIgnoredPath(matcher: IgnoreMatcher, relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  let ignored = false;
  for (const rule of matcher.rules) {
    if (ruleMatches(rule, normalized)) ignored = !rule.negated;
  }
  return ignored;
}

/** 默认 `.devseekerignore` 文件名（相对工作区根） */
export const DEVSEEKERIGNORE_FILE = '.devseekerignore';
