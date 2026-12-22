/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 页面级操作原语（MM-3 / MM-4 · 聚合 `browser` 工具的底座）
 *
 * 为什么不用 `DOM.getBoxModel` + `backendNodeId` + AX 树：
 * - `backendNodeId` 是**文档生命周期内**的句柄，navigate 之后全部失效，
 *   每次都要重放 `DOM.getDocument`，而 `getDocument` 的 `depth` 参数决定能拿到多深，
 *   拿不全就得再 `DOM.requestChildNodes` 逐层补——这条链路在本仓库**没有真机验证**
 *   （§1.4 P1/P2/P8 仍未跑通），照抄等于把未证实的假设写成实现。
 * - 页面内 `data-devseeker-ref` + `getBoundingClientRect` 只用最古老的 DOM API：
 *   坐标天然是**视口坐标系**（与 `Input.dispatchMouseEvent` 的入参同一坐标系），
 *   ref 通过属性持久化，跨快照稳定，且失效可被 `querySelector` 精确检出。
 *
 * 纪律：
 * - 坐标一律先 `scrollIntoView` 再取框——直接取框会把视口外的元素算成负数坐标，
 *   点击落到顶栏或直接丢失；
 * - SoM 叠图只对视口生效（`position:fixed` 覆盖层与整页坐标系不一致），
 *   注入 → 截图 → `finally` 清除，绝不留残留覆盖层污染后续截图；
 * - 所有脚本必须**自包含 IIFE**：`Runtime.evaluate` 每次都是全新执行，
 *   不要把状态藏在局部变量里（跨调用状态只能挂在 `window.__devseekerState`）。
 */

import type { BrowserClient } from './session.js';

/** 页面操作失败（ref 失效 / 元素不可见 / 脚本抛错）→ 由工具层转成可读 ToolResult */
export class PageOpError extends Error {
  constructor(
    message: string,
    /** 机器可读原因：ref-not-found / not-visible / zero-size / eval-threw / not-select */
    readonly reason: string,
  ) {
    super(message);
    this.name = 'PageOpError';
  }
}

/** 快照里的一个可交互元素 */
export interface PageRef {
  ref: string;
  tag: string;
  /** 语义角色（button / link / textbox / select / checkbox …），取不到时为 tag */
  role: string;
  /** 可读名称（aria-label / placeholder / 文本 / value） */
  name: string;
  /** 补充状态：disabled / checked / value=… ，无则空串 */
  extra: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scrollY: number;
  refs: PageRef[];
  /** 页面可见文本摘要（截断） */
  text: string;
  /** ref 是否因上限被裁掉 */
  truncated: boolean;
}

export interface RefBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 共用的「收集可交互元素」函数源码。
 *
 * 以字符串注入页面，因此**禁止**引用外部变量；两次脚本（快照 / SoM）共用同一份，
 * 避免"快照里的 ref 与叠图里的 ref 不是同一套"这种致命不一致。
 */
const COLLECT_FN = `
function __dsCollect(maxRefs) {
  var st = window.__devseekerState;
  if (!st) { st = { seq: 0 }; window.__devseekerState = st; }
  var SEL = 'a,button,input,select,textarea,summary,label,[role],[onclick],[contenteditable="true"],[tabindex]';
  var nodes = document.querySelectorAll(SEL);
  var out = [];
  var truncated = false;
  function textOf(el) {
    var t = (el.getAttribute('aria-label') || '').trim();
    if (t) return t;
    var ph = (el.getAttribute('placeholder') || '').trim();
    if (ph) return 'placeholder=' + ph;
    var alt = (el.getAttribute('alt') || '').trim();
    if (alt) return 'alt=' + alt;
    var title = (el.getAttribute('title') || '').trim();
    if (title) return title;
    var txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (txt) return txt.length > 60 ? txt.slice(0, 60) + '…' : txt;
    var v = el.value;
    if (typeof v === 'string' && v) return 'value=' + (v.length > 40 ? v.slice(0, 40) + '…' : v);
    return '';
  }
  function roleOf(el) {
    var r = (el.getAttribute('role') || '').trim();
    if (r) return r;
    var tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      var t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      return 'textbox';
    }
    return tag;
  }
  function extraOf(el) {
    var parts = [];
    if (el.disabled) parts.push('disabled');
    if (el.type === 'checkbox' || el.type === 'radio') parts.push(el.checked ? 'checked' : 'unchecked');
    var tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      var t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t !== 'checkbox' && t !== 'radio' && t !== 'password' && el.value) {
        var v = String(el.value);
        parts.push('value=' + (v.length > 40 ? v.slice(0, 40) + '…' : v));
      }
    }
    return parts.join(' ');
  }
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    var rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    var cs = window.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    var op = Number(cs.opacity);
    if (!isNaN(op) && op < 0.05) continue;
    // 只收视口内可见的：视口外的元素 ref 给了也点不到
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) continue;
    if (!el.hasAttribute('data-devseeker-ref')) {
      st.seq += 1;
      el.setAttribute('data-devseeker-ref', 'e' + st.seq);
    }
    if (out.length >= maxRefs) { truncated = true; break; }
    out.push({
      ref: el.getAttribute('data-devseeker-ref'),
      tag: el.tagName.toLowerCase(),
      role: roleOf(el),
      name: textOf(el),
      extra: extraOf(el),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    });
  }
  return { refs: out, truncated: truncated, seq: st.seq };
}
`;

/** 收集页面上所有已分配 ref 的元素（SoM 需要全量，不受 maxRefs 限制之外的差异影响） */
export const SNAPSHOT_SCRIPT = `(function () {
${COLLECT_FN}
  var maxRefs = 200;
  var collected = __dsCollect(maxRefs);
  var body = document.body ? (document.body.innerText || '') : '';
  var text = body.replace(/\\n{3,}/g, '\\n\\n').trim();
  if (text.length > 3000) text = text.slice(0, 3000) + '\\n…（页面文本已截断）';
  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scrollY: window.scrollY || 0,
    refs: collected.refs,
    truncated: collected.truncated,
    text: text
  };
})()`;

/** SoM（Set-of-Mark）叠图：给视口内每个 ref 画框 + 编号，返回绘制数量 */
export const SOM_INJECT_SCRIPT = `(function () {
${COLLECT_FN}
  var collected = __dsCollect(200);
  var old = document.getElementById('__devseeker_som');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  var layer = document.createElement('div');
  layer.id = '__devseeker_som';
  layer.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;pointer-events:none;z-index:2147483647';
  var count = 0;
  for (var i = 0; i < collected.refs.length; i++) {
    var r = collected.refs[i];
    var box = document.createElement('div');
    box.style.cssText = 'position:absolute;pointer-events:none;box-sizing:border-box;border:2px solid rgba(255,45,85,0.95);'
      + 'left:' + Math.round(r.rect.x) + 'px;top:' + Math.round(r.rect.y) + 'px;'
      + 'width:' + Math.round(r.rect.width) + 'px;height:' + Math.round(r.rect.height) + 'px';
    var tag = document.createElement('span');
    tag.textContent = r.ref;
    tag.style.cssText = 'position:absolute;left:0;top:0;transform:translateY(-100%);'
      + 'background:rgba(255,45,85,0.95);color:#fff;font:bold 11px/14px monospace;padding:0 3px;border-radius:2px';
    box.appendChild(tag);
    layer.appendChild(box);
    count += 1;
  }
  document.documentElement.appendChild(layer);
  return { count: count, refs: collected.refs };
})()`;

/** 清除 SoM 覆盖层（必须在 finally 调用，残留会污染后续截图） */
export const SOM_CLEAR_SCRIPT = `(function () {
  var layer = document.getElementById('__devseeker_som');
  if (!layer || !layer.parentNode) return false;
  layer.parentNode.removeChild(layer);
  return true;
})()`;

interface EvalResult {
  result?: { value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

/** `Runtime.evaluate` + 返回值解包 + 异常归一 */
async function evalValue<T>(client: BrowserClient, expression: string): Promise<T> {
  const res = (await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })) as EvalResult;
  if (res?.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new PageOpError(
      `页面脚本抛错：${d.exception?.description ?? d.text ?? 'unknown'}`,
      'eval-threw',
    );
  }
  return res?.result?.value as T;
}

/** 取页面快照（分配/复用 ref，视口内可见元素） */
export async function snapshotPage(client: BrowserClient): Promise<PageSnapshot> {
  const raw = await evalValue<{
    url?: string;
    title?: string;
    viewport?: { width?: number; height?: number };
    scrollY?: number;
    refs?: Array<PageRef & { rect?: unknown }>;
    truncated?: boolean;
    text?: string;
  }>(client, SNAPSHOT_SCRIPT);
  return {
    url: raw?.url ?? '',
    title: raw?.title ?? '',
    viewport: { width: raw?.viewport?.width ?? 0, height: raw?.viewport?.height ?? 0 },
    scrollY: raw?.scrollY ?? 0,
    refs: (raw?.refs ?? []).map((r) => ({
      ref: r.ref,
      tag: r.tag,
      role: r.role,
      name: r.name,
      extra: r.extra ?? '',
    })),
    text: raw?.text ?? '',
    truncated: raw?.truncated === true,
  };
}

/** 把快照渲染成 LLM 可读文本（紧凑：一行一个 ref） */
export function formatSnapshot(s: PageSnapshot): string {
  const head = `URL: ${s.url}\n标题: ${s.title}\n视口: ${s.viewport.width}×${s.viewport.height}（scrollY=${s.scrollY}）`;
  const refs = s.refs.length
    ? s.refs
        .map((r) => {
          const name = r.name ? ` "${r.name}"` : '';
          const extra = r.extra ? ` (${r.extra})` : '';
          return `[${r.ref}] ${r.role}<${r.tag}>${name}${extra}`;
        })
        .join('\n')
    : '（视口内没有可交互元素）';
  const parts = [
    head,
    '',
    `可交互元素 ${s.refs.length} 个（用 ref 定位，不要目测坐标）：`,
    refs,
  ];
  if (s.truncated) parts.push('（元素过多，已截断——请滚动后重新快照，或先用 evaluate 缩小范围。）');
  if (s.text) parts.push('', '可见文本：', s.text);
  return parts.join('\n');
}

/** 把 ref 解析成视口坐标（先滚动到视口中央，再取框） */
export async function resolveRefBox(client: BrowserClient, ref: string): Promise<RefBox> {
  const safeRef = JSON.stringify(ref);
  const script = `(function () {
    var el = document.querySelector('[data-devseeker-ref=' + ${safeRef} + ']');
    if (!el) return { ok: false, reason: 'ref-not-found' };
    // behavior:'instant' 必须显式给：页面若设了 html{scroll-behavior:smooth}，
    // 默认是**异步动画**，紧跟的 getBoundingClientRect() 读到的是滚动前的坐标
    // （点击会落到相邻元素，最坏情况误触提交/删除）。
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { ok: false, reason: 'zero-size' };
    var vw = window.innerWidth, vh = window.innerHeight;
    var cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    if (cx < 0 || cy < 0 || cx > vw || cy > vh) return { ok: false, reason: 'not-visible', cx: cx, cy: cy };
    return { ok: true, x: cx, y: cy, width: r.width, height: r.height };
  })()`;
  const res = await evalValue<{
    ok?: boolean;
    reason?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    cx?: number;
    cy?: number;
  }>(client, script);
  if (!res?.ok) {
    const reason = res?.reason ?? 'not-visible';
    const hint =
      reason === 'ref-not-found'
        ? `ref ${ref} 在页面上已不存在（页面可能已重渲染/navigate）。请重新 snapshot 拿新 ref。`
        : `ref ${ref} 当前不可见（${reason}${typeof res?.cx === 'number' ? `，中心点 ${Math.round(res.cx)},${Math.round(res.cy ?? 0)}` : ''}），滚动或等待后重试。`;
    throw new PageOpError(hint, reason);
  }
  return { x: res.x ?? 0, y: res.y ?? 0, width: res.width ?? 0, height: res.height ?? 0 };
}

/** 按 ref 点击：先滚到视口中央 → 取视口坐标 → mouseMoved/Pressed/Released */
export async function clickRef(client: BrowserClient, ref: string): Promise<RefBox> {
  const box = await resolveRefBox(client, ref);
  const base = { x: box.x, y: box.y, button: 'left' as const, clickCount: 1 };
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await client.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1 });
  await client.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 });
  return box;
}

/** 聚焦一个 ref 指向的元素（输入前必须先聚焦，否则字符落到上一次的焦点上） */
export async function focusRef(client: BrowserClient, ref: string): Promise<void> {
  const ok = await evalValue<boolean>(
    client,
    `(function () {
      var el = document.querySelector('[data-devseeker-ref=' + ${JSON.stringify(ref)} + ']');
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      if (typeof el.focus === 'function') el.focus();
      return document.activeElement === el || el.contains(document.activeElement);
    })()`,
  );
  if (!ok) throw new PageOpError(`ref ${ref} 无法聚焦（元素不存在或不可聚焦），请重新 snapshot。`, 'ref-not-found');
}

/** 向 ref 输入文本；submit=true 时补一个 Enter */
export async function typeIntoRef(
  client: BrowserClient,
  ref: string,
  text: string,
  submit = false,
): Promise<void> {
  await focusRef(client, ref);
  await client.send('Input.insertText', { text });
  if (submit) await pressKey(client, 'Enter');
}

/** `<select>` 选项设置：改 value 并派发 input/change（框架靠这两个事件同步状态） */
export async function selectRefOption(
  client: BrowserClient,
  ref: string,
  value: string,
): Promise<void> {
  const res = await evalValue<{ ok?: boolean; reason?: string }>(
    client,
    `(function () {
      var el = document.querySelector('[data-devseeker-ref=' + ${JSON.stringify(ref)} + ']');
      if (!el) return { ok: false, reason: 'ref-not-found' };
      if (el.tagName !== 'SELECT') return { ok: false, reason: 'not-select' };
      el.value = ${JSON.stringify(value)};
      if (el.value !== ${JSON.stringify(value)}) return { ok: false, reason: 'option-not-found' };
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    })()`,
  );
  if (!res?.ok) {
    throw new PageOpError(
      `ref ${ref} 选择 ${value} 失败：${res?.reason ?? 'unknown'}（不是 <select> 请改用 click；选项不存在请先 snapshot 看 value）。`,
      res?.reason ?? 'not-select',
    );
  }
}

/** 键位映射：只收 CDP 需要 key/code/windowsVirtualKeyCode 三件套的常用键 */
const KEY_MAP: Record<string, { code: string; keyCode: number }> = {
  Enter: { code: 'Enter', keyCode: 13 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ' ': { code: 'Space', keyCode: 32 },
};

export function isKnownKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(KEY_MAP, key);
}

/** 派发一次按键（keyDown + keyUp；可打印字符走 char 事件） */
export async function pressKey(client: BrowserClient, key: string): Promise<void> {
  const mapped = KEY_MAP[key];
  if (!mapped) {
    // 单字符：走 char 事件（Input.insertText 不触发 keydown 监听器）
    if (key.length === 1) {
      await client.send('Input.dispatchKeyEvent', { type: 'char', text: key, unmodifiedText: key });
      return;
    }
    throw new PageOpError(
      `不支持的按键 "${key}"。可用：${Object.keys(KEY_MAP).join(' / ')}，或单个字符。`,
      'unknown-key',
    );
  }
  const common = {
    key,
    code: mapped.code,
    windowsVirtualKeyCode: mapped.keyCode,
    nativeVirtualKeyCode: mapped.keyCode,
  };
  // Enter / 空格必须用 `keyDown` + `text`：`rawKeyDown` 只派发 keydown，不产生
  // keypress/char，浏览器的默认行为（Enter 隐式提交表单、空格滚动/勾选）就不会触发
  // → `type{submit:true}` 会以「已回车」的成功文案静默失效。
  const printable = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  await client.send('Input.dispatchKeyEvent', {
    ...common,
    type: printable === undefined ? 'rawKeyDown' : 'keyDown',
    ...(printable === undefined ? {} : { text: printable, unmodifiedText: printable }),
  });
  await client.send('Input.dispatchKeyEvent', { ...common, type: 'keyUp' });
}

/** 滚动页面（dy 正值向下）；返回滚动后的 scrollY 与是否到底 */
export async function scrollPage(
  client: BrowserClient,
  dy: number,
): Promise<{ scrollY: number; atBottom: boolean }> {
  const res = await evalValue<{ scrollY?: number; atBottom?: boolean }>(
    client,
    `(function () {
      // behavior:'instant'：smooth scroll 下 window.scrollBy 是异步动画，
      // 紧接读到的 scrollY / atBottom 都是滚动前的值（模型会据此误判“已到底”）。
      window.scrollTo({ top: (window.scrollY || 0) + ${Math.round(dy)}, behavior: 'instant' });
      var doc = document.documentElement;
      var max = Math.max(0, (doc.scrollHeight || 0) - window.innerHeight);
      var y = window.scrollY || 0;
      return { scrollY: y, atBottom: y >= max - 2 };
    })()`,
  );
  return { scrollY: res?.scrollY ?? 0, atBottom: res?.atBottom === true };
}

export interface WaitTarget {
  /** 纯等待（毫秒）；与 selector/text 同时给出时作为超时上限 */
  timeMs?: number;
  /** 等待选择器命中 */
  selector?: string;
  /** 等待页面文本包含 */
  text?: string;
}

/** 轮询等待：纯 sleep 用 setTimeout，条件等待每 100ms 探一次（上限 15s） */
export async function waitFor(client: BrowserClient, target: WaitTarget): Promise<{ waitedMs: number }> {
  const cap = Math.min(Math.max(0, Math.floor(target.timeMs ?? 5000)), 15_000);
  const hasCondition = !!target.selector || !!target.text;
  if (!hasCondition) {
    await new Promise((r) => setTimeout(r, cap));
    return { waitedMs: cap };
  }
  const deadline = Date.now() + cap;
  let elapsed = 0;
  const probe = `(function () {
    ${target.selector ? `if (!document.querySelector(${JSON.stringify(target.selector)})) return false;` : ''}
    ${target.text ? `if ((document.body ? document.body.innerText : '').indexOf(${JSON.stringify(target.text)}) < 0) return false;` : ''}
    return true;
  })()`;
  while (elapsed <= cap) {
    const hit = await evalValue<boolean>(client, probe).catch(() => false);
    if (hit) return { waitedMs: elapsed };
    const step = Math.min(100, Math.max(0, deadline - Date.now()));
    if (step === 0) break;
    await new Promise((r) => setTimeout(r, step));
    elapsed = cap - Math.max(0, deadline - Date.now());
  }
  throw new PageOpError(
    `等待超时（${cap}ms）${target.selector ? `：选择器 ${target.selector} 未出现` : ''}${target.text ? `：页面未出现文本 "${target.text}"` : ''}`,
    'wait-timeout',
  );
}

/** 注入 SoM 叠图（同一调用内已分配 ref） */
export async function injectSom(client: BrowserClient): Promise<{ count: number; refs: PageRef[] }> {
  const res = await evalValue<{ count?: number; refs?: Array<PageRef & { rect?: unknown }> }>(
    client,
    SOM_INJECT_SCRIPT,
  );
  return {
    count: res?.count ?? 0,
    refs: (res?.refs ?? []).map((r) => ({
      ref: r.ref,
      tag: r.tag,
      role: r.role,
      name: r.name,
      extra: r.extra ?? '',
    })),
  };
}

/** 清除 SoM 叠图（幂等） */
export async function clearSom(client: BrowserClient): Promise<void> {
  try {
    await evalValue<boolean>(client, SOM_CLEAR_SCRIPT);
  } catch {
    // 页面已导航/崩溃时无法清除——新页面上本来就没有残留，忽略
  }
}

/** 标签页列表（type=page） */
export interface PageTargetInfo {
  targetId: string;
  title: string;
  url: string;
  active: boolean;
}

/** 列出所有 page 类型 target；current 标记当前 attach 的那个 */
export async function listPageTargets(
  client: BrowserClient,
  currentTargetId?: string | null,
): Promise<PageTargetInfo[]> {
  const res = (await client.send('Target.getTargets')) as {
    targetInfos?: Array<{ targetId?: string; type?: string; title?: string; url?: string }>;
  };
  return (res?.targetInfos ?? [])
    .filter((t) => t.type === 'page' && typeof t.targetId === 'string' && t.targetId.length > 0)
    .map((t) => ({
      targetId: t.targetId as string,
      title: t.title ?? '',
      url: t.url ?? '',
      active: t.targetId === currentTargetId,
    }));
}
