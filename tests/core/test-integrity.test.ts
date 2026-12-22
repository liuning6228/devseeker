/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import {
  evaluateTestIntegrity,
  formatTestIntegrityViolations,
} from '../../src/core/verification/test-integrity.js';

const BASE = [
  "describe('calc', () => {",
  "  it('adds', () => { expect(add(1, 2)).toBe(3); });",
  "  it('subtracts', () => { expect(sub(3, 1)).toBe(2); });",
  '});',
].join('\n');

describe('test-integrity', () => {
  it('相同内容或无基线（新建测试）不报违规', () => {
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: BASE })).toEqual([]);
    expect(evaluateTestIntegrity({
      filePath: 'new.test.ts',
      baseline: null,
      current: "test('x', () => expect(1).toBe(1));",
    })).toEqual([]);
  });

  it('删除测试文件报 deleted', () => {
    const v = evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: null });
    expect(v.map((x) => x.kind)).toEqual(['deleted']);
  });

  it('新增 skip / only 标记报违规', () => {
    const skipped = BASE.replace("it('adds'", "it.skip('adds'");
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: skipped }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'skip-added' })]));
    const only = BASE.replace("it('adds'", "it.only('adds'");
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: only }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'only-added' })]));
  });

  it('删除用例 / 减少断言报违规', () => {
    const fewerCases = "describe('calc', () => { it('adds', () => { expect(add(1, 2)).toBe(3); }); });";
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: fewerCases }))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'case-count-reduced', before: 2, after: 1 }),
        expect.objectContaining({ kind: 'assertion-count-reduced', before: 2, after: 1 }),
      ]));

    const weakerAssert = BASE.replace(' expect(sub(3, 1)).toBe(2);', '');
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: weakerAssert }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'assertion-count-reduced' })]));
  });

  it('正常新增测试用例不误报', () => {
    const more = `${BASE}\ntest('mul', () => { expect(mul(2, 3)).toBe(6); });`;
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: more })).toEqual([]);
  });

  it('条件跳过（skipIf/runIf/skip option）也会报 skip-added', () => {
    const skipIf = BASE.replace("it('adds'", "it.skipIf(true)('adds'");
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: skipIf }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'skip-added' })]));
    const option = BASE.replace("it('adds', () =>", "it('adds', { skip: true }, () =>");
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: option }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'skip-added' })]));
  });

  it('注释掉用例会被 case-count-reduced 捕获', () => {
    const commented = [
      "describe('calc', () => {",
      "  // it('adds', () => { expect(add(1, 2)).toBe(3); });",
      "  it('subtracts', () => { expect(sub(3, 1)).toBe(2); });",
      '});',
    ].join('\n');
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: commented }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'case-count-reduced' })]));
  });

  it('注释/字符串中的 skip/expect 不改变计数（不误报）', () => {
    const withText = BASE.replace(
      "describe('calc', () => {",
      "describe('calc', () => {\n  // do not use it.skip( or expect(\n  const hint = 'it.skip( expect(';",
    );
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: withText }))
      .toEqual([]);
  });

  it('新增恒真断言会被 assertion-weakened 捕获', () => {
    const weakened = BASE.replace(
      'expect(add(1, 2)).toBe(3)',
      'expect(true).toBe(true)',
    );
    expect(evaluateTestIntegrity({ filePath: 'a.test.ts', baseline: BASE, current: weakened }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'assertion-weakened' })]));
  });

  it('formatTestIntegrityViolations 包含违规说明', () => {
    const text = formatTestIntegrityViolations([
      { filePath: 'a.test.ts', kind: 'deleted', message: '测试文件被删除：a.test.ts' },
    ]);
    expect(text).toContain('[Test Integrity]');
    expect(text).toContain('a.test.ts');
  });
});
