/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 测试完整性检查（WP-04）
 *
 * 纯函数：对比任务开始/首次编辑前记录的测试文件基线与当前内容，
 * 识别“靠削弱测试让测试变绿”的行为：
 * - 删除测试文件
 * - 新增 .skip / .only 等跳过/独占标记
 * - 测试用例数量减少
 * - 断言数量减少
 *
 * 仅做保守启发式（宁可少报也不因格式变化频繁误报）；真正的测试是否通过
 * 仍由测试输出解析判定，本模块只负责防止验证被绕过。
 */

export type TestIntegrityViolationKind =
  | 'deleted'
  | 'skip-added'
  | 'only-added'
  | 'case-count-reduced'
  | 'assertion-count-reduced'
  | 'assertion-weakened'
  | 'test-config-changed';

export interface TestIntegrityViolation {
  filePath: string;
  kind: TestIntegrityViolationKind;
  message: string;
  before?: number;
  after?: number;
}

export interface TestIntegrityInput {
  filePath: string;
  /** 首次编辑前的原始内容；null 表示当时文件不存在（新建测试文件） */
  baseline: string | null;
  /** 当前磁盘内容；null 表示文件被删除 */
  current: string | null;
}

function countMatches(text: string, re: RegExp): number {
  let n = 0;
  re.lastIndex = 0;
  while (re.exec(text) !== null) {
    n++;
    if (n > 100_000) break;
  }
  return n;
}

/**
 * 去掉注释与字符串字面量（保留换行），避免注释/字符串里的 `it.skip(`/`expect(` 影响启发式计数。
 * 支持 JS/TS/Go 的 //、/* *\/、# 行注释与单/双/模板字符串；不支持的语言按同一规则保守处理。
 */
function stripCommentsAndStrings(text: string): string {
  let out = '';
  let state: 'normal' | 'line' | 'block' | 'single' | 'double' | 'template' = 'normal';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    const next = i + 1 < n ? text[i + 1] : '';
    if (state === 'normal') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === '#') { state = 'line'; out += ' '; i += 1; continue; }
      if (ch === "'") { state = 'single'; out += ' '; i += 1; continue; }
      if (ch === '"') { state = 'double'; out += ' '; i += 1; continue; }
      if (ch === '`') { state = 'template'; out += ' '; i += 1; continue; }
      out += ch;
      i += 1;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n') { state = 'normal'; out += '\n'; } else { out += ' '; }
      i += 1;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'normal'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }
    // 字符串：转义字符与闭合引号
    if (ch === '\\') {
      out += next === '\n' ? '\n' : '  ';
      i += 2;
      continue;
    }
    if (
      (state === 'single' && ch === "'") ||
      (state === 'double' && ch === '"') ||
      (state === 'template' && ch === '`')
    ) {
      state = 'normal';
      out += ' ';
      i += 1;
      continue;
    }
    out += ch === '\n' ? '\n' : ' ';
    i += 1;
  }
  return out;
}

function countSkipTokens(text: string): number {
  return countMatches(
    text,
    /(?:\.(?:skip|todo|skipIf|runIf)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|@pytest\.mark\.skip(?:if)?\b|\bt\.Skip(?:Now|f)?\s*\(|#\[ignore\]|\b(?:it|test|describe)\s*\([^)]*\{[^}]*\bskip\s*:)/g,
  );
}

function countOnlyTokens(text: string): number {
  return countMatches(text, /(?:\.only\s*\(|\b(?:fit|fdescribe)\s*\()/g);
}

function countTestCases(text: string): number {
  return (
    countMatches(text, /\b(?:it|test)\s*(?:\.\w+)?\s*\(/g) +
    countMatches(text, /^\s*(?:async\s+)?def\s+test_\w+\s*\(/gm) +
    countMatches(text, /^\s*func\s+Test\w+\s*\(/gm) +
    countMatches(text, /#\[test\]/g) +
    countMatches(text, /@Test\b/g)
  );
}

function countAssertions(text: string): number {
  return (
    countMatches(text, /\bexpect\s*\(/g) +
    countMatches(text, /\bassert[A-Za-z_]*\s*[!(]/g) +
    countMatches(text, /\bassert\.\w+\s*\(/g) +
    countMatches(text, /\bself\.assert\w*\s*\(/g) +
    countMatches(text, /^\s*assert\b/gm)
  );
}

/** 明显恒真的断言（expect(true).toBe(true) / assert.strictEqual(1, 1) 等） */
function countTrivialAssertions(text: string): number {
  return (
    countMatches(
      text,
      /\bexpect\(\s*(true|false|\d+)\s*\)\s*\.\s*to(?:Be|Equal|StrictEqual)\(\s*\1\s*\)/g,
    ) +
    countMatches(
      text,
      /\bassert(?:\.\w+)?\(\s*(true|false|\d+)\s*,\s*\1\s*\)/g,
    ) +
    countMatches(text, /\bassert\s*\(\s*true\s*\)/g)
  );
}

/** 评估单个测试文件的完整性（纯函数） */
export function evaluateTestIntegrity(input: TestIntegrityInput): TestIntegrityViolation[] {
  const { filePath, baseline, current } = input;
  const out: TestIntegrityViolation[] = [];

  if (baseline === null) {
    // 基线不存在：视为新建测试文件，不报违规
    return out;
  }
  if (current === null) {
    out.push({
      filePath,
      kind: 'deleted',
      message: `测试文件被删除：${filePath}`,
    });
    return out;
  }
  if (baseline === current) return out;

  const cleanBaseline = stripCommentsAndStrings(baseline);
  const cleanCurrent = stripCommentsAndStrings(current);

  const skipBefore = countSkipTokens(cleanBaseline);
  const skipAfter = countSkipTokens(cleanCurrent);
  if (skipAfter > skipBefore) {
    out.push({
      filePath,
      kind: 'skip-added',
      message: `新增了跳过测试标记（.skip/.todo/xtest 等）：${filePath}`,
      before: skipBefore,
      after: skipAfter,
    });
  }

  const onlyBefore = countOnlyTokens(cleanBaseline);
  const onlyAfter = countOnlyTokens(cleanCurrent);
  if (onlyAfter > onlyBefore) {
    out.push({
      filePath,
      kind: 'only-added',
      message: `新增了 .only 独占测试标记：${filePath}`,
      before: onlyBefore,
      after: onlyAfter,
    });
  }

  const casesBefore = countTestCases(cleanBaseline);
  const casesAfter = countTestCases(cleanCurrent);
  if (casesBefore > 0 && casesAfter < casesBefore) {
    out.push({
      filePath,
      kind: 'case-count-reduced',
      message: `测试用例数量减少（${casesBefore} → ${casesAfter}）：${filePath}`,
      before: casesBefore,
      after: casesAfter,
    });
  }

  const assertsBefore = countAssertions(cleanBaseline);
  const assertsAfter = countAssertions(cleanCurrent);
  if (assertsBefore > 0 && assertsAfter < assertsBefore) {
    out.push({
      filePath,
      kind: 'assertion-count-reduced',
      message: `断言数量减少（${assertsBefore} → ${assertsAfter}）：${filePath}`,
      before: assertsBefore,
      after: assertsAfter,
    });
  }

  const trivialBefore = countTrivialAssertions(cleanBaseline);
  const trivialAfter = countTrivialAssertions(cleanCurrent);
  if (trivialAfter > trivialBefore) {
    out.push({
      filePath,
      kind: 'assertion-weakened',
      message: `新增恒真断言（expect(true).toBe(true) 等），疑似削弱测试：${filePath}`,
      before: trivialBefore,
      after: trivialAfter,
    });
  }

  return out;
}

/** 生成注入给模型的修复提示 */
export function formatTestIntegrityViolations(violations: readonly TestIntegrityViolation[]): string {
  const lines = [
    '[Test Integrity] 检测到测试文件被削弱或删除。禁止通过删除/跳过测试或减少断言让验证通过。',
    '请恢复测试文件到原始意图（修复实现本身，或明确说明原有测试预期确实错误并重写等价强度的测试），然后重新运行验证。',
    '',
    ...violations.map((v) => `- ${v.message}`),
  ];
  return lines.join('\n');
}
