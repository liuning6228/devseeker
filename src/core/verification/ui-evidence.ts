/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

/**
 * UI 运行证据状态机（N1a · 治「前锋改动恒缺 browser-verify」）
 *
 * 背景：`verification/evidence-matrix.ts#evaluateEvidence` 要求 `frontend` 形态必须有
 * `browser-verify` 证据，而 `task/loop.ts` 过去只构造 `{ testPassed }` —— 另两个信号
 * **没有生产者**，于是凡是改了 `.tsx` 的任务必然被判「缺证据」并硬拦一次。
 *
 * 本模块把「什么算 UI 验证通过」定成**可观测、可复用、可单测**的纯函数，
 * 且只认三类客观信号，不读模型自述：
 *
 * | 信号 | 来源 | 含义 |
 * |------|------|------|
 * | `screenshotOk` | `browser_screenshot` / `browser{operation:'screenshot'\|'look'}` 成功 | 视觉证据确实产生了 |
 * | `consoleChecked` | `browser_console` 返回了 `display.consoleErrors` | 真的读过 console（不是“没读过”）|
 * | `consoleDirty` | 某次读数 `> 0`（任务内**粘滞**，导航后才清）| 页面确实报过错 |
 * | `evalFailed` | evaluate 抛异常或断言表达式返回 `false` | 断言没过，不得当已验证 |
 *
 * **为什么不是 `consoleClean`**：工具侧是 drain 语义（读后清空缓冲），`display.consoleErrors`
 * 只代表**本次读取区间**的错误数。若直接用它覆盖“干净”标志，模型读两次 console
 * （第一次 3 条错误、第二次 0 条）就会把脏页面洗成干净页面——再叠一张早先的截图即放行。
 * 所以拆成“读过”（`consoleChecked`）与“脏过”（`consoleDirty`，粘滞），后者只在新文档
 * （navigate）后才清。
 *
 * 关键细节：**采集不可用时工具不会给 `consoleErrors`**（`BrowserConsoleTool` 会返回
 * 「不可用」文案而不是「无错误」），因此不会被误当成「干净」。
 *
 * 第二来源是结构化回传（MM-6b）：Browser 子代理结尾输出
 * `<browser_verify>{"verdict":"pass"}</browser_verify>`，由 runner 解析成
 * `SubagentResult.browserVerify`，再经 `TaskLoop#noteBrowserVerify` 置位 `structuredPass`。
 */

export interface UiEvidenceState {
  /** 成功产出过截图（视觉证据） */
  screenshotOk: boolean;
  /** 真的读过 console（而不是“没读过所以看起来干净”） */
  consoleChecked: boolean;
  /**
   * 任务内读到过 console 错误（**粘滞**）。
   *
   * 不能用“最近一次读数”代替：缓冲是 drain 语义，第二次读必然 0——先报错后读空
   * 会被误判为干净。只在导航到新文档（旧错误不再适用）时清除。
   */
  consoleDirty: boolean;
  /** 出现过失败的 evaluate（抛异常，或断言表达式返回 false） */
  evalFailed: boolean;
  /** 结构化 `browser_verify` verdict=pass */
  structuredPass: boolean;
  /**
   * 结构化 `browser_verify` verdict=fail（与 `structuredPass` 二者互斥，**最近一次**结构化结论生效）。
   *
   * 为什么要单独一个字段：主代理自己也调过 `browser`（截图 + console 干净）时，
   * 仅看「未 pass」不足以否决——需要显式知道子代理的断言失败了，否则会拿旧的干净信号
   * 去覆盖新的失败证据（典型的假阴性）。
   */
  structuredFail: boolean;
  /** 浏览器能力缺失（capability-missing） */
  unavailable: boolean;
}

export function createUiEvidenceState(): UiEvidenceState {
  return {
    screenshotOk: false,
    consoleChecked: false,
    consoleDirty: false,
    evalFailed: false,
    structuredPass: false,
    structuredFail: false,
    unavailable: false,
  };
}

/** 是否是浏览器族工具（含聚合 `browser`） */
export function isBrowserToolName(name: string): boolean {
  return name === 'browser' || name.startsWith('browser_');
}

/** 一次工具执行的可观测面（只取状态机需要的字段，便于单测构造） */
export interface UiEvidenceObservation {
  toolName: string;
  /** 聚合工具的 `args.operation` */
  op?: string;
  ok: boolean;
  errorCode?: string;
  display?: Record<string, unknown>;
}

/** 应用一次工具执行结果，返回**新**状态（纯函数，便于并行归并时推理） */
export function observeUiEvidence(
  state: UiEvidenceState,
  o: UiEvidenceObservation,
): UiEvidenceState {
  if (!isBrowserToolName(o.toolName)) return state;
  const next: UiEvidenceState = { ...state };

  if (!o.ok) {
    if (o.errorCode === 'BROWSER_CAPABILITY_MISSING') next.unavailable = true;
    // 只有**真的执行且抛错**才算断言失败。审批拒绝 / hook 拒绝（`TOOL_EXEC_UNSAFE_BLOCKED`
    // 等）是“没跑”，不是“断言没过”——否则一次策略拦截会让任务永久无法通过。
    if ((o.toolName === 'browser_evaluate' || o.op === 'evaluate') && o.errorCode === 'BROWSER_EVAL_THREW') {
      next.evalFailed = true;
    }
    return next;
  }

  // 导航到新文档：旧页面的 console 错误不再适用于当前页面，证据重新采集。
  if (o.op === 'navigate') {
    next.consoleChecked = false;
    next.consoleDirty = false;
    next.evalFailed = false;
  }

  if (o.toolName === 'browser_screenshot' || o.op === 'screenshot' || o.op === 'look') {
    next.screenshotOk = true;
  }
  if (o.toolName === 'browser_evaluate' || o.op === 'evaluate') {
    // 只认**严格布尔**：`1+1`、`document.title` 这类探测表达式既不能证明通过，也不能证明失败
    // → 保持原状态。反之若拿探测结果复位，一次 `evaluate{expression:"1+1"}` 就能把
    // 真正的断言失败洗掉（评审 P2-1）。
    const evalResult = o.display?.['evalResult'];
    if (evalResult === true) next.evalFailed = false;
    else if (evalResult === false) next.evalFailed = true;
  }
  const consoleErrors = o.display?.['consoleErrors'];
  if (typeof consoleErrors === 'number') {
    next.consoleChecked = true;
    if (consoleErrors > 0) next.consoleDirty = true;
  }
  return next;
}

/**
 * `browser-verify` 证据是否成立：结构化 pass，或「截图 + 读过 console 且没脏过 + 无断言失败」。
 *
 * 三条缺一不可——只截一张图不能证明行为正确，必须同时看过 console。
 * `structuredFail`（最近一次结构化结论是 fail）一票否决：断言已经失败过，
 * 不能再靠旧的截图/console 信号拼出一个「成立」。
 */
export function uiEvidenceSatisfied(state: UiEvidenceState): boolean {
  if (state.structuredFail) return false;
  if (state.structuredPass) return true;
  return state.screenshotOk && state.consoleChecked && !state.consoleDirty && !state.evalFailed;
}

/**
 * 是否允许把 `browser-verify` 当作**可升级硬拦**的缺失证据。
 *
 * 浏览器不可用时返回 false：此时「缺证据」不是模型的错，
 * 逼它补一张截不到的图只会换来假报告（豁免并如实标注 UI 未验证）。
 */
export function shouldEscalateBrowserVerify(state: UiEvidenceState): boolean {
  return !state.unavailable;
}
