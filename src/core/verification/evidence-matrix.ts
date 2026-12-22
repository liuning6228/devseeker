/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * 证据矩阵（M7-8 · 治 C9"完成判据硬化"）
 *
 * 职责：按**任务改了什么**判定**什么才算合格证据**，再据信号判定证据是否齐备。
 * 这是纯判定模块——不引 vscode / node:fs / 不读运行时状态，全部可单测。
 * 副作用（把缺失证据升级成一次硬拦、写指标、UI 徽章）留在 TaskLoop 与验证门。
 *
 * 与既有 verification 门的关系：
 * - 既有门以"测试"为中心（Edited→Verifying→Passed/Failed/Unverified）；
 * - 本矩阵补上"测试覆盖不到的形态"：前端改动需要 browser_verify、
 *   构建配置改动需要一次成功构建——这两类才是 C9 的真实缺口。
 *   因此 `escalatableMissing()` 只挑出这两类作为硬拦触发，
 *   test-pass/none 仍交回既有门处理，避免重复拦截。
 */

/** 任务形态（按变更文件归类，一个任务可同时命中多形态） */
export type TaskShape = 'docs' | 'test-only' | 'frontend' | 'build-config' | 'backend-code';

/** 合格证据类型 */
export type EvidenceType = 'none' | 'test-pass' | 'browser-verify' | 'build-success';

export interface EvidenceSignals {
  /** 受影响/全量测试已通过 */
  testPassed?: boolean;
  /** Browser 子代理给出 browser_verify 且 verdict=pass（M7-2） */
  browserVerifyPassed?: boolean;
  /** 一次成功构建（改构建配置时的证据） */
  buildSucceeded?: boolean;
}

export interface EvidenceEvalResult {
  /** 命中的任务形态（去重、稳定顺序） */
  shapes: TaskShape[];
  required: EvidenceType[];
  satisfied: EvidenceType[];
  missing: EvidenceType[];
  /** 需要"升级拦截"的缺失证据（仅 browser-verify / build-success，不含 test-pass/none） */
  escalatable: EvidenceType[];
  allSatisfied: boolean;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** 测试文件：*.test.* / *.spec.* / 落在 tests|__tests__|test 目录下 */
export function isTestFile(p: string): boolean {
  const f = toPosix(p);
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(f) || /(^|\/)(tests|test|__tests__)\//.test(f);
}

/** 前端/渲染层：webview-ui、tsx/jsx、样式、html */
export function isFrontendFile(p: string): boolean {
  const f = toPosix(p);
  return (
    /(^|\/)webview-ui\//.test(f) ||
    /\.(tsx|jsx)$/.test(f) ||
    /\.(css|scss|sass|less)$/.test(f) ||
    /\.html$/.test(f)
  );
}

/** 构建/工具链配置：包管理、tsconfig、打包器、CI、原生构建 */
export function isBuildConfigFile(p: string): boolean {
  const f = toPosix(p);
  if (f.includes('/node_modules/') || f.startsWith('node_modules/')) return false;
  const base = f.split('/').pop() ?? '';
  if (/^(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(base)) return true;
  if (/^tsconfig([.-].*)?\.json$/.test(base)) return true;
  if (/^electron-builder\.ya?ml$/.test(base)) return true;
  if (f.startsWith('.github/workflows/')) return true;
  if (/^(Makefile|CMakeLists\.txt|Dockerfile)$/.test(base)) return true;
  // 打包器/测试器配置：esbuild.mjs / vite.config.ts / vitest.config.ts / webpack.config.js ...
  if (/^(esbuild|vite|vitest|webpack|rollup|postcss|tailwind)(\.[\w-]+)?\.(config\.)?(mjs|cjs|js|ts)$/.test(base)) return true;
  // 平台审批/工具配置
  if (/(^|\/)(\.devseeker\/.*\.ya?ml|approval-policy\.ya?ml)$/.test(f)) return true;
  return false;
}

/** 纯文档：*.md / docs/ / 常见文档根文件 */
export function isDocFile(p: string): boolean {
  const f = toPosix(p);
  return (
    /\.(md|mdx|rst|txt)$/.test(f)
    || /(^|\/)docs?\//.test(f)
    || /^(README|CHANGELOG|LICENSE|NOTICE|SECURITY|ROADMAP|CONTRIBUTING)(\..*)?$/i.test(f.split('/').pop() ?? '')
  );
}

/** 单文件 → 形态（优先级：test > frontend > build-config > docs > backend） */
export function classifyFile(p: string): TaskShape {
  if (isTestFile(p)) return 'test-only';
  if (isFrontendFile(p)) return 'frontend';
  if (isBuildConfigFile(p)) return 'build-config';
  if (isDocFile(p)) return 'docs';
  return 'backend-code';
}

const SHAPE_ORDER: TaskShape[] = ['docs', 'test-only', 'frontend', 'build-config', 'backend-code'];

/** 变更文件集合 → 去重形态集合（稳定顺序） */
export function detectTaskShapes(changedFiles: readonly string[]): TaskShape[] {
  const set = new Set<TaskShape>();
  for (const f of changedFiles) set.add(classifyFile(f));
  return SHAPE_ORDER.filter((s) => set.has(s));
}

/** 形态 → 该形态要求的证据类型 */
const SHAPE_EVIDENCE: Record<TaskShape, EvidenceType[]> = {
  docs: ['none'],
  'test-only': ['test-pass'],
  frontend: ['browser-verify'],
  'build-config': ['build-success'],
  'backend-code': ['test-pass'],
};

/** 变更文件 → 需要的证据类型（去重；含 none 表示"无强制证据"） */
export function requiredEvidence(changedFiles: readonly string[]): EvidenceType[] {
  const shapes = detectTaskShapes(changedFiles);
  const out = new Set<EvidenceType>();
  for (const s of shapes) for (const e of SHAPE_EVIDENCE[s]) out.add(e);
  return [...out];
}

function isSatisfied(type: EvidenceType, signals: EvidenceSignals): boolean {
  switch (type) {
    case 'none':
      return true;
    case 'test-pass':
      return signals.testPassed === true;
    case 'browser-verify':
      return signals.browserVerifyPassed === true;
    case 'build-success':
      return signals.buildSucceeded === true;
  }
}

const EVIDENCE_ORDER: EvidenceType[] = ['none', 'test-pass', 'browser-verify', 'build-success'];

/**
 * 评估证据是否齐备。纯函数。
 * escalatable 只保留 browser-verify / build-success —— 交由验证门升级为一次硬拦；
 * test-pass 的缺失由既有测试门处理，避免双拦。
 */
export function evaluateEvidence(
  changedFiles: readonly string[],
  signals: EvidenceSignals,
): EvidenceEvalResult {
  const shapes = detectTaskShapes(changedFiles);
  const required = requiredEvidence(changedFiles);
  const satisfied: EvidenceType[] = [];
  const missing: EvidenceType[] = [];
  for (const e of required) {
    (isSatisfied(e, signals) ? satisfied : missing).push(e);
  }
  const escalatable = missing.filter((e) => e === 'browser-verify' || e === 'build-success');
  return {
    shapes,
    required,
    satisfied,
    missing,
    escalatable,
    allSatisfied: missing.filter((m) => m !== 'none').length === 0,
  };
}

/** 单个证据类型的"缺什么、怎么补"说明 */
export function describeEvidenceRequirement(e: EvidenceType): string {
  switch (e) {
    case 'none':
      return '本次为纯文档变更，无强制证据要求。';
    case 'test-pass':
      return '缺少证据：受影响测试通过。补法：运行测试命令并报告 `npx vitest run`（或等价命令）全绿结果。';
    case 'browser-verify':
      return '缺少证据：运行时行为验证。补法：用 browser_* 工具加载改动页面并断言，结尾输出 `<browser_verify>{...,"verdict":"pass"}</browser_verify>`；若本机无浏览器（返回 BROWSER_CAPABILITY_MISSING），改用静态检查并在最终答复显式标注"未做运行时验证"。';
    case 'build-success':
      return '缺少证据：一次成功构建。补法：改动涉及构建/打包/CI 配置，运行 `npm run build`（及相应平台打包）确认成功。';
  }
}

/** 缺失证据 → 注入模型的收尾纪律文本（多行；无缺失返回空串） */
export function buildEvidenceGuidance(missing: readonly EvidenceType[]): string {
  const real = missing.filter((m) => m !== 'none');
  if (real.length === 0) return '';
  const lines = ['[证据矩阵] 收尾前，本次变更的合格证据仍缺失，必须补齐或如实标注：'];
  const seen = new Set<EvidenceType>(real);
  for (const e of EVIDENCE_ORDER) {
    if (seen.has(e)) lines.push(`- ${describeEvidenceRequirement(e)}`);
  }
  lines.push('- 无法补齐的证据不得伪装成"已完成"：须在最终答复显式给出 ⚠️ UNVERIFIED 及原因。');
  return lines.join('\n');
}
