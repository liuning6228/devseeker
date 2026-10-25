/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 *
 * M7-8 · 证据矩阵 + 验证门"缺证据一次硬拦"白盒测试
 *
 * 覆盖：
 * - classifyFile / detectTaskShapes / requiredEvidence：任务形态 → 合格证据类型
 * - evaluateEvidence：satisfied/missing/escalatable（只挑 browser-verify/build-success）
 * - buildEvidenceGuidance：缺失证据 → 具体"缺什么、怎么补"文本
 * - decideGate 新增分支：仅 hard 档、缺证据、evidenceBlockCount<1、未到最后轮 → 一次硬拦；
 *   触顶或 soft/off 档 → 不拦（现有门行为不变，绝不"拦不停"）
 */

import { describe, it, expect } from 'vitest';
import {
  classifyFile,
  detectTaskShapes,
  requiredEvidence,
  evaluateEvidence,
  buildEvidenceGuidance,
  type EvidenceSignals,
} from '../../src/core/verification/evidence-matrix.js';
import { decideGate, type GateInput } from '../../src/core/verification/gate.js';
import type { VerificationConfig } from '../../src/core/verification/types.js';

const HARD: VerificationConfig = { gate: 'hard', maxFixRounds: 3, fullSuite: false, allowNewTests: true };
const SOFT: VerificationConfig = { ...HARD, gate: 'soft' };
const OFF: VerificationConfig = { ...HARD, gate: 'off' };

function baseInput(over: Partial<GateInput>): GateInput {
  return {
    config: HARD,
    state: 'Passed',
    editedFileCount: 1,
    turn: 3,
    maxTurns: 40,
    gatePromptCount: 0,
    fixRounds: 0,
    tier: 'L1-test',
    hardAttempted: false,
    ...over,
  };
}

describe('evidence-matrix · 分类', () => {
  it('单文件形态判定（优先级 test>frontend>build>docs>backend）', () => {
    expect(classifyFile('tests/core/foo.test.ts')).toBe('test-only');
    expect(classifyFile('webview-ui/src/App.tsx')).toBe('frontend');
    expect(classifyFile('src/styles/main.css')).toBe('frontend');
    expect(classifyFile('package.json')).toBe('build-config');
    expect(classifyFile('.github/workflows/ci.yml')).toBe('build-config');
    expect(classifyFile('esbuild.mjs')).toBe('build-config');
    expect(classifyFile('docs/plans/x.md')).toBe('docs');
    expect(classifyFile('src/core/task/loop.ts')).toBe('backend-code');
  });

  it('node_modules 下的 package.json 不算构建配置改动', () => {
    expect(classifyFile('node_modules/foo/package.json')).toBe('backend-code');
  });

  it('detectTaskShapes 去重且稳定顺序', () => {
    const shapes = detectTaskShapes(['a.tsx', 'package.json', 'b.ts', 'a.tsx']);
    expect(shapes).toEqual(['frontend', 'build-config', 'backend-code']);
  });
});

describe('evidence-matrix · 需求与评估', () => {
  it('纯文档 → 无强制证据（none 恒满足）', () => {
    const files = ['README.md', 'docs/x.md'];
    expect(requiredEvidence(files)).toEqual(['none']);
    const r = evaluateEvidence(files, {});
    expect(r.allSatisfied).toBe(true);
    expect(r.escalatable).toEqual([]);
  });

  it('前端改动缺 browser_verify → escalatable=[browser-verify]', () => {
    const files = ['webview-ui/src/App.tsx'];
    const missing = evaluateEvidence(files, {});
    expect(missing.required).toContain('browser-verify');
    expect(missing.missing).toContain('browser-verify');
    expect(missing.escalatable).toEqual(['browser-verify']);
    const ok = evaluateEvidence(files, { browserVerifyPassed: true });
    expect(ok.escalatable).toEqual([]);
    expect(ok.allSatisfied).toBe(true);
  });

  it('构建配置改动缺一次成功构建 → escalatable=[build-success]', () => {
    const files = ['package.json'];
    const r = evaluateEvidence(files, {});
    expect(r.missing).toContain('build-success');
    expect(r.escalatable).toEqual(['build-success']);
    expect(evaluateEvidence(files, { buildSucceeded: true }).escalatable).toEqual([]);
  });

  it('后端改动只要求 test-pass，不计入 escalatable（交回既有测试门）', () => {
    const files = ['src/core/task/loop.ts'];
    expect(requiredEvidence(files)).toEqual(['test-pass']);
    expect(evaluateEvidence(files, {}).escalatable).toEqual([]);
    expect(evaluateEvidence(files, { testPassed: true }).allSatisfied).toBe(true);
  });

  it('混合改动 → escalatable 汇总前端 + 构建', () => {
    const files = ['App.tsx', 'package.json', 'logic.ts'];
    const r = evaluateEvidence(files, {});
    expect(r.escalatable.sort()).toEqual(['browser-verify', 'build-success']);
  });
});

describe('evidence-matrix · 指引文本', () => {
  it('无缺失返回空串', () => {
    expect(buildEvidenceGuidance([])).toBe('');
    expect(buildEvidenceGuidance(['none'])).toBe('');
  });

  it('缺失 browser-verify → 含补法与 UNVERIFIED 纪律', () => {
    const g = buildEvidenceGuidance(['browser-verify']);
    expect(g).toContain('browser_verify');
    expect(g).toContain('UNVERIFIED');
  });
});

describe('验证门 · 缺证据一次硬拦（M7-8）', () => {
  it('hard 档 + 缺证据 + 未拦过 → 一次 hard-verify，reason 标 evidence-missing', () => {
    const d = decideGate(baseInput({ escalatableMissingEvidence: ['browser-verify'] }));
    expect(d.action).toBe('hard-verify');
    expect(d.reason).toBe('evidence-missing:browser-verify');
  });

  it('已拦过一次（evidenceBlockCount=1）→ 不再拦，走原有放行（不"拦不停"）', () => {
    const d = decideGate(baseInput({
      escalatableMissingEvidence: ['browser-verify'],
      evidenceBlockCount: 1,
    }));
    // state=Passed → 原逻辑放行
    expect(d.action).toBe('allow');
    expect(d.reason).toBe('already-verified');
  });

  it('soft / off 档 → 不因缺证据硬拦（默认行为不变）', () => {
    expect(decideGate(baseInput({ config: SOFT, escalatableMissingEvidence: ['browser-verify'] })).action).not.toBe('hard-verify');
    expect(decideGate(baseInput({ config: OFF, escalatableMissingEvidence: ['browser-verify'] })).action).toBe('allow');
  });

  it('最后一轮（turn>=maxTurns）→ 不再升级，避免拖成 max_turns 失败', () => {
    const d = decideGate(baseInput({ escalatableMissingEvidence: ['browser-verify'], turn: 40, maxTurns: 40 }));
    expect(d.reason).not.toMatch(/evidence-missing/);
  });

  it('无缺失证据字段 → 与既有门决策完全一致（向后兼容）', () => {
    const d = decideGate(baseInput({}));
    expect(d.action).toBe('allow');
    expect(d.reason).toBe('already-verified');
  });
});
