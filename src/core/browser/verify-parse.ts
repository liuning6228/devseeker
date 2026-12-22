/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * `<browser_verify>` 结构化证据解析（MM-6 · 治「子代理说通过就算通过」）
 *
 * Browser 子代理被告知在结尾输出：
 * ```json
 * <browser_verify>{"screenshot":<bytes|"none">,"console_errors":[],"assertions":[{"name":"","pass":true}],"verdict":"pass|fail|unverified"}</browser_verify>
 * ```
 *
 * 旧实现里这个块**没有消费者**：证据矩阵要求 `browser-verify`，而只有 `testPassed` 有生产者，
 * 于是前端任务必然被判缺证据（B3）。本模块负责把它解析成机器可读对象，
 * 由 runner 挂到 `SubagentResult.browserVerify`，再由 TaskLoop 置位 UI 证据状态。
 *
 * 三条「不要轻信自述」的规则（都是真实模型的失败模式）：
 * 1. **取最后一个块**：模型常先复述模板再给真实结果，取第一个会把模板当结论；
 * 2. **JSON 坏了仍要拿到 verdict**：整块 JSON.parse 失败时退回正则抓 `verdict`，
 *    比整块丢弃更有用（能识别 fail，避免误判为通过）；
 * 3. **矛盾即降级**：`verdict:"pass"` 但 `assertions` 里有 `pass:false`，或有 console 错误
 *    → 降级为 `fail`。只认证据，不认宣言。
 * 4. **模板回显不算证据**：prompt 里的模板字面量就是 `"verdict": "pass|fail|unverified"`，
 *    模型复述一遍就能命中。因此 bad-JSON 分支**只信 fail / unverified**，
 *    且合法 JSON 的 `pass` 必须带至少一条通过断言（否则降为 unverified）。
 */

export type BrowserVerdict = 'pass' | 'fail' | 'unverified';

export interface BrowserAssertion {
  name: string;
  pass: boolean;
}

export interface BrowserVerify {
  verdict: BrowserVerdict;
  /** 截图字节数；"none"/缺失为 null */
  screenshot: number | null;
  consoleErrors: string[];
  assertions: BrowserAssertion[];
  /** verdict 被降级的说明（自述与证据矛盾时置位） */
  downgraded?: string;
  /** JSON 无法解析、仅靠正则抓到 verdict */
  malformed?: boolean;
}

const BLOCK_RE = /<browser_verify>([\s\S]*?)<\/browser_verify>/gi;
/**
 * 只匹配**闭合引号**的 verdict：prompt 模板里的 `"verdict": "pass|fail|unverified"`
 * 不能被当成结论（旧正则不要求右引号，模板回显会直接判 pass）。
 */
const VERDICT_RE = /"verdict"\s*:\s*"(pass|fail|unverified)"/i;

/** 去掉包裹的 ```json 围栏与首尾空白 */
function stripFence(raw: string): string {
  let s = raw.trim();
  const fence = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/.exec(s);
  if (fence) s = fence[1].trim();
  return s;
}

function normalizeVerdict(v: unknown): BrowserVerdict | undefined {
  if (typeof v !== 'string') return undefined;
  const n = v.trim().toLowerCase();
  if (n === 'pass' || n === 'fail' || n === 'unverified') return n;
  return undefined;
}

function normalizeConsoleErrors(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => (typeof x === 'string' ? x.trim() : x === undefined || x === null ? '' : String(x)))
    .filter((x) => x.length > 0);
}

function normalizeAssertions(v: unknown): BrowserAssertion[] {
  if (!Array.isArray(v)) return [];
  const out: BrowserAssertion[] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec['name'] === 'string' ? rec['name'] : '';
    if (rec['pass'] !== true && rec['pass'] !== false) continue;
    out.push({ name, pass: rec['pass'] });
  }
  return out;
}

function normalizeScreenshot(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return null;
}

/**
 * 解析子代理总结里的 `<browser_verify>` 块。
 *
 * 返回 `undefined` 表示**没有这个块**（调用方据此保持"未提供证据"，
 * 而不是伪造一个 unverified 结论）。
 */
export function parseBrowserVerify(text: string): BrowserVerify | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;

  // 1) 取最后一个块
  let last: string | undefined;
  for (const m of text.matchAll(BLOCK_RE)) last = m[1];
  if (last === undefined) return undefined;

  const body = stripFence(last);

  // 2) 先按 JSON 解析
  let parsed: Record<string, unknown> | undefined;
  try {
    const obj = JSON.parse(body) as unknown;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      parsed = obj as Record<string, unknown>;
    }
  } catch {
    parsed = undefined;
  }

  if (!parsed) {
    // 3) JSON 坏了：只接受**悲观结论**。
    // 残文里的 pass 无法与“模型复述模板”区分，信它就等于又回到“说通过就算通过”。
    const m = VERDICT_RE.exec(body);
    const verdict = normalizeVerdict(m?.[1]);
    if (verdict !== 'fail' && verdict !== 'unverified') return undefined;
    return { verdict, screenshot: null, consoleErrors: [], assertions: [], malformed: true };
  }

  const verdictRaw = normalizeVerdict(parsed['verdict']) ?? 'unverified';
  const consoleErrors = normalizeConsoleErrors(parsed['console_errors'] ?? parsed['consoleErrors']);
  const assertions = normalizeAssertions(parsed['assertions']);
  const screenshot = normalizeScreenshot(parsed['screenshot']);

  // 4) 矛盾即降级 / 零断言不算通过
  let verdict: BrowserVerdict = verdictRaw;
  let downgraded: string | undefined;
  if (verdict === 'pass') {
    const failed = assertions.filter((a) => !a.pass);
    const passed = assertions.filter((a) => a.pass);
    if (failed.length > 0) {
      verdict = 'fail';
      downgraded = `verdict=pass 但 ${failed.length} 条断言未通过（${failed
        .map((a) => a.name || '未命名')
        .join(', ')}）`;
    } else if (consoleErrors.length > 0) {
      verdict = 'fail';
      downgraded = `verdict=pass 但 console 有 ${consoleErrors.length} 条错误`;
    } else if (passed.length === 0) {
      // “没读到错误”不是证据。pass 必须至少给出一条可核对的断言。
      verdict = 'unverified';
      downgraded = 'verdict=pass 但没有任何通过断言，降为 unverified（请给出 assertions 后重试）';
    }
  }

  return {
    verdict,
    screenshot,
    consoleErrors,
    assertions,
    ...(downgraded ? { downgraded } : {}),
  };
}

/** 一句话摘要（写进子代理结果卡片 / 上下文，避免把整块 JSON 再喂回去） */
export function describeBrowserVerify(v: BrowserVerify): string {
  const bits = [`verdict=${v.verdict}`];
  if (v.assertions.length > 0) {
    const ok = v.assertions.filter((a) => a.pass).length;
    bits.push(`断言 ${ok}/${v.assertions.length} 通过`);
  }
  bits.push(`console 错误 ${v.consoleErrors.length} 条`);
  if (v.screenshot !== null) bits.push(`截图 ${v.screenshot} 字节`);
  if (v.downgraded) bits.push(`⚠️ 已降级：${v.downgraded}`);
  if (v.malformed) bits.push('（JSON 不完整，仅解析出 verdict）');
  return bits.join('；');
}

/** 是否 Browser 角色（角色名大小写不敏感：内置叫 `Browser`，自定义可能叫 `browser`） */
export function isBrowserAgentType(agentType: string): boolean {
  return typeof agentType === 'string' && agentType.trim().toLowerCase() === 'browser';
}

/**
 * 按**角色**解析：非 Browser 角色一律返回 `undefined`。
 *
 * 为什么需要角色闸门：其他角色的 prompt 里没有 `<browser_verify>` 契约，
 * 它们的总结里出现同名标签只能是模型复述模板（误判风险），不能当证据。
 */
export function parseBrowserVerifyFor(agentType: string, summary: string): BrowserVerify | undefined {
  if (!isBrowserAgentType(agentType)) return undefined;
  return parseBrowserVerify(summary);
}
