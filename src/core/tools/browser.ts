/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 真实浏览器工具族（M7-2 · 治 C3）
 *
 * 让 Agent「看得见自己产物的运行结果」：navigate / evaluate / screenshot / console /
 * click / type / wait_for，全部经一条 CDP 连接驱动本机 headless 浏览器。
 *
 * 关键纪律：
 * - `safetyLevel='external'` → 纳入审批门与 approval-policy.yaml（外部副作用须确认）；
 * - 能力降级：探测不到浏览器 / 连接失败 → 返回 `capability-missing` 并明确引导模型改用
 *   静态检查，而非抛错让任务崩掉（对齐"按能力降级而非下线平台"决策）；
 * - console 错误与 pageerror 由 controller 统一订阅缓存，browser_console 一次读回，
 *   供前端改动类任务的"有证据收尾"（M7-8 消费）。
 */

import type { ITool, ToolContext, ToolResult, ToolSafetyLevel } from './types.js';
import { ErrorCodes } from '../errors/index.js';
import { BrowserSession, type BrowserClient, type BrowserSessionDeps } from '../browser/session.js';
import {
  PageOpError,
  clickRef,
  clearSom,
  injectSom,
  formatSnapshot,
  isKnownKey,
  listPageTargets,
  pressKey,
  scrollPage,
  selectRefOption,
  snapshotPage,
  typeIntoRef,
  waitFor,
} from '../browser/page-ops.js';

const CAPABILITY_MISSING = 'BROWSER_CAPABILITY_MISSING';

/**
 * 事件缓冲上限（console 与 network 各自独立计数）。
 *
 * 为何必须有界：开发服务器的 HMR 失败 / 静态资源 404 能在几秒内刷出上千条，
 * 无界数组会同时撑爆进程内存与工具输出（整段塞进上下文）。
 * 保留**最近** `limit` 条：排错看尾部，丢头部代价最小。
 */
const CONSOLE_BUFFER_LIMIT = 200;
const NETWORK_BUFFER_LIMIT = 200;

/** 有界入队：保留最近 `limit` 条，返回本次被挤出的条数（0 表示未丢弃） */
function pushBounded(buf: string[], line: string, limit: number): number {
  buf.push(line);
  const over = buf.length - limit;
  if (over <= 0) return 0;
  buf.splice(0, over);
  return over;
}

export interface BrowserControllerDeps extends BrowserSessionDeps {}

/**
 * 一个会话 + 事件缓冲。多个 browser_* 工具共享同一实例（同一浏览器、同一页）。
 */
export class BrowserController {
  readonly session: BrowserSession;
  private readonly consoleErrors: string[] = [];
  /** 网络层记录（MM-3）：失败请求往往才是 UI 错乱的真正原因 */
  private readonly networkLog: string[] = [];
  private readonly capabilityNotes: string[] = [];
  private subscribed = false;
  private consoleDomainsReady = false;
  private networkDomainReady = false;
  /** 因缓冲上限被挤出的条数（drain 后告诉调用方「实际发生过多少条」，不是只报剩下的） */
  private consoleDropped = 0;
  private networkDropped = 0;
  /** 事件退订句柄：切标签页时必须先退订旧页面的监听，否则新页面事件永远不到 */
  private unsubscribers: Array<() => void> = [];
  /** 在飞的 prepare（并行子代理共享同一 controller，必须去重） */
  private preparing: Promise<void> | null = null;
  /** 订阅绑定的连接纪元（session 重连后旧订阅与旧 page 会话全部作废） */
  private boundEpoch = -1;

  constructor(deps: BrowserControllerDeps = {}) {
    this.session = new BrowserSession(deps);
  }

  /**
   * 连接 → attach page 会话 → 启用 Log/Runtime/Page 域 + 订阅事件（幂等）。
   *
   * 三处必须落在 **page 会话**上（B1/B2 阻断）：
   * - `Page.*` 发到 browser 级会话会 `-32601 'Page.navigate' wasn't found`；
   * - `Log.enable` / `Runtime.enable` 发错会话时事件永远不来 → `browser_console` 恒空。
   * - 旧实现用 `.catch(() => undefined)` 静默吞掉失败，把"没订阅上"伪装成"没报错"，
   *   本实现把失败记进 `capabilityNotes` 并置 `consoleUnavailable`，宁可报不可用也不假阴性。
   */
  async prepare(): Promise<void> {
    // 不在这里 `if (this.subscribed) return`：浏览器崩溃重连后 subscribed 仍是旧的 true，
    // 早退会跳过度重建（session 已遗忘 page 会话，命令全发往已死 sessionId）。
    // 去重交给 `preparing` 记忆化 + doPrepare 内部的纪元比对。
    if (!this.preparing) {
      this.preparing = this.doPrepare().finally(() => {
        this.preparing = null;
      });
    }
    await this.preparing;
  }

  private async doPrepare(): Promise<void> {
    await this.session.ensureConnected();
    // 重连（或首次）→ 旧 page 会话与订阅全部作废，否则会出现
    // “新连接上没 enable 却报 0 条 console 错误”的跨连接假阴性。
    if (this.boundEpoch !== this.session.epoch) {
      this.resetSubscriptions();
      this.boundEpoch = this.session.epoch;
    }
    if (this.subscribed) return;

    // 先记下本次要订阅的目标：建连/attach 期间可能被并行的 `tab_switch` 改写，
    // 那样监听器会绑在旧 sessionId 上且永远不触发（subscribed 却零监听）。
    // 注意：必须在 `ensurePageSession()` **之后**取——首次 attach 之前它是 null，
    // 拿 null 当基线会让每一次 prepare 都把自己判成“目标已变”。
    const pageSessionId = await this.session.ensurePageSession();
    const targetAtStart = this.session.currentPageTargetId;
    const client = this.session.requireClient();
    const sid = pageSessionId ?? undefined;
    // 先收在局部数组，走到末尾且目标未变才挂到实例上（失败路径不留下“哑巴监听”）。
    const subs: Array<() => void> = [];

    // 退订句柄必须保存：切标签页后旧 sessionId 上的监听会变成哑巴监听器（永不触发），
    // 而新页面的事件没人接 → console 恒空、network 恒空。
    subs.push(
      client.on(
        'Log.entryAdded',
        (params) => {
          const entry = (params as { entry?: { level?: string; text?: string } }).entry;
          if (entry && (entry.level === 'error' || entry.level === 'warning')) {
            this.consoleDropped += pushBounded(
              this.consoleErrors,
              `[${entry.level}] ${entry.text ?? ''}`.trim(),
              CONSOLE_BUFFER_LIMIT,
            );
          }
        },
        sid,
      ),
    );
    subs.push(
      client.on(
        'Runtime.exceptionThrown',
        (params) => {
          const d = (params as { exceptionDetails?: { text?: string; exception?: { description?: string } } })
            .exceptionDetails;
          const msg = d?.exception?.description ?? d?.text ?? 'unknown page error';
          this.consoleDropped += pushBounded(this.consoleErrors, `[pageerror] ${msg}`, CONSOLE_BUFFER_LIMIT);
        },
        sid,
      ),
    );
    // Log 域在部分宿主（Electron 内嵌页）不产出 entry；console.error 必须另走 Runtime 通道
    subs.push(
      client.on(
        'Runtime.consoleAPICalled',
        (params) => {
          const type = (params as { type?: string }).type;
          if (type !== 'error' && type !== 'warning') return;
          const args = (params as { args?: Array<{ value?: unknown; description?: string }> }).args ?? [];
          const text = args
            .map((a) => a.description ?? (a.value === undefined ? '' : String(a.value)))
            .join(' ')
            .trim();
          this.consoleDropped += pushBounded(
            this.consoleErrors,
            `[console.${type}] ${text}`,
            CONSOLE_BUFFER_LIMIT,
          );
        },
        sid,
      ),
    );
    // MM-3 · 网络层：4xx/5xx 与失败请求是「页面看起来对但功能坏了」的首要证据
    subs.push(
      client.on(
        'Network.responseReceived',
        (params) => {
          const p = params as { response?: { url?: string; status?: number; statusText?: string } };
          const r = p?.response;
          if (!r || !r.url || typeof r.status !== 'number') return;
          if (r.status < 400) return;
          this.networkDropped += pushBounded(
            this.networkLog,
            `${r.status} ${r.statusText ?? ''} ${r.url}`.trim(),
            NETWORK_BUFFER_LIMIT,
          );
        },
        sid,
      ),
    );
    subs.push(
      client.on(
        'Network.loadingFailed',
        (params) => {
          const p = params as { errorText?: string; blockedReason?: string };
          const why = p?.errorText ?? p?.blockedReason ?? 'unknown';
          // aborted 多为业务主动取消，不当作错误涨噪音
          if (why === 'net::ERR_ABORTED' || why === 'Aborted') return;
          this.networkDropped += pushBounded(this.networkLog, `[failed] ${why}`, NETWORK_BUFFER_LIMIT);
        },
        sid,
      ),
    );

    let logOk = false;
    let runtimeOk = false;
    for (const domain of ['Log.enable', 'Runtime.enable', 'Page.enable', 'Network.enable'] as const) {
      try {
        await this.session.pageSend(domain);
        if (domain === 'Log.enable') logOk = true;
        if (domain === 'Runtime.enable') runtimeOk = true;
        if (domain === 'Network.enable') this.networkDomainReady = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.capabilityNotes.push(`${domain} 失败：${msg}`);
      }
    }
    this.consoleDomainsReady = runtimeOk;
    if (!runtimeOk) {
      // Runtime 是 `console.*` 的**唯一**通道（Log 在部分宿主不产 entry），
      // 所以 `Log.enable` 成功不能顶替它 —— 否则会报“无 console 错误”的假阴性。
      this.capabilityNotes.push(`Runtime.enable 未成功（Log 通道：${logOk ? '可用' : '不可用'}）→ console.* 无法采集`);
    }

    // 订阅期间目标被换掉（并行 `tab_switch`/`tab_close`）→ 这批监听绑在旧 sessionId 上，
    // 装上只会得到“subscribed 但零监听”的永久假阴性。撤掉它们，让下一次 prepare 重建。
    if (this.session.currentPageTargetId !== targetAtStart || this.session.currentPageSessionId !== pageSessionId) {
      for (const off of subs) {
        try {
          off();
        } catch {
          /* ignore */
        }
      }
      return;
    }
    this.unsubscribers.push(...subs);
    this.subscribed = true;
  }

  /**
   * 丢弃旧页面的订阅与缓冲（切标签页 / target 被关后调用）。
   *
   * 不重建 controller：`pageClient()` 每次都会重新取 session 的当前 page session。
   */
  private resetSubscriptions(): void {
    for (const off of this.unsubscribers) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    this.unsubscribers = [];
    this.consoleErrors.length = 0;
    this.networkLog.length = 0;
    this.consoleDropped = 0;
    this.networkDropped = 0;
    this.subscribed = false;
    this.consoleDomainsReady = false;
    this.networkDomainReady = false;
  }

  /** 切到指定 target 并重订阅（失败抛错，由工具层转成可读失败） */
  async switchTo(targetId: string): Promise<void> {
    // 先等上一次 `doPrepare` 落地：它可能正在为**旧 target** 注册监听，
    // 若被 reset 掉后仍走到 `subscribed = true`，后续所有 prepare 都会早退。
    await this.preparing?.catch(() => undefined);
    const sid = await this.session.attachPage(targetId);
    if (!sid) throw new Error(`Target.attachToTarget 失败（targetId=${targetId}）`);
    this.resetSubscriptions();
    await this.prepare();
  }

  /** 关闭指定 target；若关的是当前页则丢弃 page 会话状态 */
  async closeTarget(targetId: string): Promise<void> {
    const client = this.session.requireClient();
    const wasCurrent = this.session.currentPageTargetId === targetId;
    await client.send('Target.closeTarget', { targetId });
    if (wasCurrent) {
      this.session.forgetPage();
      this.resetSubscriptions();
    }
  }

  /**
   * 交给工具层的客户端视图：`send` 已被改写成 **page 级**发送。
   *
   * 这样既有 7 个工具的 `run(client, …)` 一行不改就全部落到 page 会话，
   * 避免 7 处重复改 `client.send` → `session.pageSend`。
   */
  pageClient(): BrowserClient {
    const raw = this.session.requireClient();
    return {
      connect: () => raw.connect(),
      close: () => raw.close(),
      isConnected: raw.isConnected,
      on: (event, cb, sessionId) => raw.on(event, cb, sessionId),
      send: (method, params, timeoutMs) => this.session.pageSend(method, params ?? {}, timeoutMs),
      sendTo: (sessionId, method, params, timeoutMs) =>
        typeof raw.sendTo === 'function'
          ? raw.sendTo(sessionId, method, params ?? {}, timeoutMs)
          : raw.send(method, params ?? {}, timeoutMs),
    };
  }

  drainConsoleErrors(): string[] {
    const out = [...this.consoleErrors];
    this.consoleErrors.length = 0;
    return out;
  }

  /** 取走并清零「因上限被丢弃」的条数（与 `drainConsoleErrors` 配合回答“到底发生过多少条”） */
  takeConsoleDropped(): number {
    const n = this.consoleDropped;
    this.consoleDropped = 0;
    return n;
  }

  /** console 采集是否真的启用成功（false 时不得返回"无错误"） */
  get consoleUnavailable(): boolean {
    return this.subscribed && !this.consoleDomainsReady;
  }

  /** network 采集是否可用（同上纪律：不可用就不要说"没有失败请求"） */
  get networkUnavailable(): boolean {
    return this.subscribed && !this.networkDomainReady;
  }

  /** 取走并清空网络记录 */
  drainNetworkLog(): string[] {
    const out = [...this.networkLog];
    this.networkLog.length = 0;
    return out;
  }

  /** 取走并清零「因上限被丢弃」的条数 */
  takeNetworkDropped(): number {
    const n = this.networkDropped;
    this.networkDropped = 0;
    return n;
  }

  getCapabilityNotes(): string[] {
    return [...this.capabilityNotes];
  }

  close(): Promise<void> {
    return this.session.close();
  }
}

/** 能力降级 / 执行异常统一映射为可读 ToolResult（不抛给 loop） */
function toResult(e: unknown): ToolResult {
  const msg = e instanceof Error ? e.message : String(e);
  // 页面操作的可恢复失败（ref 失效/不可见/等待超时）：给专门的错误码，
  // 便于 healing 表与 prompt 修正器识别成"需重新 snapshot"而不是"环境坏了"。
  if (e instanceof PageOpError) {
    return { ok: false, errorCode: 'BROWSER_PAGE_OP_FAILED', content: msg };
  }
  if (msg.startsWith('capability-missing') || msg.includes('未探测到本机')) {
    return {
      ok: false,
      errorCode: CAPABILITY_MISSING,
      content:
        `<system>浏览器不可用（capability-missing）：${msg}。` +
        `请改用静态检查（read_file / grep_code / 代码审查）完成验证，不要重复调用 browser_* 工具。</system>`,
    };
  }
  return {
    ok: false,
    errorCode: ErrorCodes.TOOL_EXEC_FAILED ?? 'TOOL_EXEC_FAILED',
    content: `浏览器操作失败：${msg}`,
  };
}

type Getter = (agentId?: string) => BrowserController;

/** 长边上限：超过后靠 CDP 的 clip.scale 缩，不引入图像库（sharp 是可选依赖） */
const SCREENSHOT_MAX_EDGE = 1280;
/** jpeg 质量：70 在 UI 截图上几乎看不出损失，体积约为 png 的 1/5 */
const SCREENSHOT_JPEG_QUALITY = 70;

interface CapturedImage {
  base64: string;
  bytes: number;
  width: number;
  height: number;
  /** 是否成功量到尺寸（量不到就不加 clip，避免截出空白图） */
  sized: boolean;
}

/**
 * 截图（MM-2 / MM-4 共用）。
 *
 * 视口截图用 `cssVisualViewport`；整页截图用 `cssContentSize`——两者坐标系不同，
 * 不能混用；并且 fullPage 下 fixed 定位元素会错位，所以 **SoM 叠图必须走视口**。
 */
async function captureScreenshot(client: BrowserClient, fullPage: boolean): Promise<CapturedImage> {
  const metrics = (await client.send('Page.getLayoutMetrics')) as {
    cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
    cssContentSize?: { width?: number; height?: number };
  };
  const vp = metrics?.cssVisualViewport;
  const content = metrics?.cssContentSize;
  const width = Math.round((fullPage ? content?.width : vp?.clientWidth) ?? 0);
  const height = Math.round((fullPage ? content?.height : vp?.clientHeight) ?? 0);
  // 量不到就**不加 clip**（不能拿 1×1 当兑底，那会截出一张空白图）
  const sized = width > 0 && height > 0;
  const scale = sized ? Math.min(1, SCREENSHOT_MAX_EDGE / Math.max(width, height)) : 1;

  const shot = (await client.send('Page.captureScreenshot', {
    format: 'jpeg',
    quality: SCREENSHOT_JPEG_QUALITY,
    ...(fullPage ? { captureBeyondViewport: true } : {}),
    ...(sized ? { clip: { x: 0, y: 0, width, height, scale } } : {}),
  })) as { data?: string };

  const base64 = shot?.data ?? '';
  return {
    base64,
    bytes: base64 ? Math.floor((base64.length * 3) / 4) : 0,
    width: Math.round(width * scale),
    height: Math.round(height * scale),
    sized,
  };
}

/**
 * 读取并清空 console 缓冲（N2 · 采集不可用时**不得**报"无错误"）。
 *
 * 两个入口（`browser_console` 与 `browser{operation:'console'}`）共用同一实现，
 * 避免一处修复一处遗漏。
 */
function collectConsoleResult(controller: BrowserController): ToolResult {
  if (controller.consoleUnavailable) {
    const notes = controller.getCapabilityNotes();
    return {
      ok: true,
      content:
        '（console 采集**不可用**：Log/Runtime 域启用失败，无法判断页面是否有报错。' +
        '请勿据此认为"页面无错误"，改用 evaluate 做断言。）' +
        (notes.length > 0 ? `\n失败详情：${notes.join('；')}` : ''),
    };
  }
  const errs = controller.drainConsoleErrors();
  // 缓冲有上限：只报剩下的 200 条会低估严重程度，而“条数 + 丢弃数”才是真实发生过的量。
  const dropped = controller.takeConsoleDropped();
  const tail = dropped > 0 ? [`…（另有 ${dropped} 条更早的错误因缓冲上限 ${CONSOLE_BUFFER_LIMIT} 条被丢弃）`] : [];
  return {
    ok: true,
    content: errs.length || dropped > 0 ? [...errs, ...tail].join('\n') : '（无 console 错误或警告）',
    // 结构化回传：验证门据此判定 browser-verify 证据（不要靠解析文本）
    display: { consoleErrors: errs.length + dropped },
  };
}

/** 共享样板：prepare → 调 CDP → 组装结果，异常统一降级 */
abstract class BrowserToolBase<TArgs> implements ITool<TArgs> {
  abstract readonly name: string;
  abstract readonly description: string;
  abstract readonly parameters: Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'external';

  constructor(protected readonly getController: Getter) {}

  /**
   * 子类实现。`controller` 是 execute 里**已 prepare 过的那一个实例**。
   *
   * 不要把参数改回 `this.getController()`：getter 不一定是幂等的（panel 里是
   * memoize 的，但测试/其他宿主可能每次新建），第二次取会拿到一个未 prepare 的新
   * controller → `subscribed=false` → `consoleUnavailable` 恒为 false，
   * 于是「采集不可用」被当成「没有错误」（正是 N2 要防的假阴性）。
   */
  protected abstract run(
    client: BrowserClient,
    args: TArgs,
    controller: BrowserController,
  ): Promise<ToolResult>;

  async execute(args: TArgs, ctx: ToolContext): Promise<ToolResult> {
    try {
      const controller = this.getController(ctx.agentId);
      await controller.prepare();
      const client = controller.pageClient();
      return await this.run(client, args, controller);
    } catch (e) {
      return toResult(e);
    }
  }
}

export class BrowserNavigateTool extends BrowserToolBase<{ url: string }> {
  readonly name = 'browser_navigate';
  readonly description = '让受控浏览器导航到指定 URL（http/https），返回是否触发导航与当前 console 错误。';
  readonly parameters = {
    type: 'object',
    properties: { url: { type: 'string', description: '目标地址，必须是 http(s):// 开头' } },
    required: ['url'],
    additionalProperties: false,
  } as const;

  protected async run(client: BrowserClient, args: { url: string }): Promise<ToolResult> {
    if (!/^https?:\/\//i.test(args.url)) {
      return { ok: false, errorCode: ErrorCodes.TOOL_ARGS_INVALID ?? 'TOOL_ARGS_INVALID', content: 'browser_navigate: url 必须以 http(s):// 开头' };
    }
    await client.send('Page.navigate', { url: args.url });
    return { ok: true, content: `已导航到 ${args.url}` };
  }
}

export class BrowserEvaluateTool extends BrowserToolBase<{ expression: string }> {
  readonly name = 'browser_evaluate';
  readonly description = '在页面上下文执行 JS 表达式并返回序列化结果（Runtime.evaluate, returnByValue）。用于断言 DOM/状态。';
  readonly parameters = {
    type: 'object',
    properties: { expression: { type: 'string', description: '求值的 JS 表达式（应返回可 JSON 序列化的值）' } },
    required: ['expression'],
    additionalProperties: false,
  } as const;

  protected async run(client: BrowserClient, args: { expression: string }): Promise<ToolResult> {
    const res = (await client.send('Runtime.evaluate', {
      expression: args.expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
    if (res?.exceptionDetails) {
      return { ok: false, errorCode: 'BROWSER_EVAL_THREW', content: `表达式抛出异常：${res.exceptionDetails.text ?? 'unknown'}` };
    }
    return { ok: true, content: JSON.stringify(res?.result?.value ?? null, null, 2) };
  }
}

export class BrowserScreenshotTool extends BrowserToolBase<{ fullPage?: boolean }> {
  readonly name = 'browser_screenshot';
  readonly description =
    '截取当前页面（JPEG，长边≤1280），返回字节大小、已缓存的 console 错误摘要，并回传图像供模型直接查看（视觉回路）。';
  readonly parameters = {
    type: 'object',
    properties: { fullPage: { type: 'boolean', description: '是否整页截图，默认视口' } },
    additionalProperties: false,
  } as const;

  protected async run(client: BrowserClient, args: { fullPage?: boolean }): Promise<ToolResult> {
    const img = await captureScreenshot(client, args.fullPage === true);
    return {
      ok: true,
      content:
        `已截图（JPEG q${SCREENSHOT_JPEG_QUALITY}，约 ${img.bytes} 字节` +
        `${img.sized ? `，${img.width}×${img.height}` : ''}）。` +
        '图像会随下一轮回灌给你。',
      display: { screenshotBase64: img.base64, bytes: img.bytes, mime: 'image/jpeg' },
    };
  }
}

export class BrowserConsoleTool extends BrowserToolBase<Record<string, never>> {
  readonly name = 'browser_console';
  readonly description = '读取自上次导航以来浏览器捕获的 console 错误 / 页面异常（error 与 warning 级）。';
  readonly parameters = { type: 'object', properties: {}, additionalProperties: false } as const;

  protected async run(
    _client: BrowserClient,
    _args: Record<string, never>,
    controller: BrowserController,
  ): Promise<ToolResult> {
    return collectConsoleResult(controller);
  }
}

export class BrowserClickTool extends BrowserToolBase<{ x: number; y: number }> {
  readonly name = 'browser_click';
  readonly description = '在页面坐标 (x,y) 派发一次鼠标左键点击（Input.dispatchMouseEvent）。';
  readonly parameters = {
    type: 'object',
    properties: { x: { type: 'number' }, y: { type: 'number' } },
    required: ['x', 'y'],
    additionalProperties: false,
  } as const;

  protected async run(client: BrowserClient, args: { x: number; y: number }): Promise<ToolResult> {
    const base = { x: args.x, y: args.y, button: 'left' as const, clickCount: 1 };
    await client.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' });
    await client.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' });
    return { ok: true, content: `已点击 (${args.x}, ${args.y})` };
  }
}

export class BrowserTypeTool extends BrowserToolBase<{ text: string }> {
  readonly name = 'browser_type';
  readonly description = '向当前焦点元素插入文本（Input.insertText）。';
  readonly parameters = {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  } as const;

  protected async run(client: BrowserClient, args: { text: string }): Promise<ToolResult> {
    await client.send('Input.insertText', { text: args.text });
    return { ok: true, content: `已输入 ${args.text.length} 个字符` };
  }
}

export class BrowserWaitForTool extends BrowserToolBase<{ timeMs: number }> {
  readonly name = 'browser_wait_for';
  readonly description = '等待指定毫秒（用于给异步渲染/网络请求留时间），上限 15000ms。';
  readonly parameters = {
    type: 'object',
    properties: { timeMs: { type: 'number', description: '等待毫秒，≤15000' } },
    required: ['timeMs'],
    additionalProperties: false,
  } as const;

  protected async run(_client: BrowserClient, args: { timeMs: number }): Promise<ToolResult> {
    const ms = Math.min(Math.max(0, Math.floor(args.timeMs || 0)), 15_000);
    await new Promise((r) => setTimeout(r, ms));
    return { ok: true, content: `已等待 ${ms}ms` };
  }
}

/** 聚合工具的 operation 全集（schema enum 与分级表共用，避免两处漂移） */
export const BROWSER_OPERATIONS = [
  // 只读观测
  'snapshot',
  'look',
  'screenshot',
  'console',
  'network',
  'tabs',
  'wait',
  'scroll',
  // 外部副作用
  'navigate',
  'click',
  'type',
  'press',
  'select',
  'evaluate',
  'tab_switch',
  'tab_close',
] as const;

export type BrowserOperation = (typeof BROWSER_OPERATIONS)[number];

/** 只读 operation：不产生外部副作用，不该要用户点确认 */
const BROWSER_READ_ONLY_OPS: ReadonlySet<string> = new Set<string>([
  'snapshot',
  'look',
  'screenshot',
  'console',
  'network',
  'tabs',
  'wait',
  'scroll',
]);

/**
 * 聚合工具参数。
 *
 * 写成 **type 别名**（不是 interface）：对象字面量类型会获得隐式索引签名，
 * 才能满足 `ITool<Record<string, unknown>>` 的入参可赋值性（interface 没有隐式索引签名）。
 */
export type BrowserArgs = {
  operation: BrowserOperation;
  /** navigate */
  url?: string;
  /** snapshot 之后的元素句柄 */
  ref?: string;
  /** click 的原始坐标（无 ref 时的兼容路径） */
  x?: number;
  y?: number;
  /** type */
  text?: string;
  /** type 后是否回车提交 */
  submit?: boolean;
  /** select 的选项 value */
  value?: string;
  /** press 的键名 */
  key?: string;
  /** scroll 的纵向位移 */
  dy?: number;
  /** wait 的条件 */
  selector?: string;
  timeMs?: number;
  /** evaluate */
  expression?: string;
  /** screenshot */
  fullPage?: boolean;
  /** tab_switch / tab_close 的目标 */
  targetId?: string;
};

/**
 * MM-3 · 聚合浏览器工具（单一入口）
 *
 * 为什么聚合：旧 7 个 `browser_*` 工具共 7 份 JSON Schema，每份都要占 system prompt 的
 * tool 定义预算，而模型必须在 7 个名字里选一个——选择开销远大于参数开销。
 * 聚合后只剩 1 份 schema + 1 个 `operation` 枚举，且**操作流程可以写进一段描述**。
 *
 * 为什么必须有 `resolveSafetyLevel`：同一个工具名下既有只读快照又有会点击付款按钮的
 * `click`。静态一档只能是「要么绕过审批（安全事故），要么连读快照也要点确认（用户会用
 * 记住把所有 operation 一次放行）」。详见 `tools/safety-level.ts`。
 */
export class BrowserTool extends BrowserToolBase<BrowserArgs> {
  readonly name = 'browser';
  readonly description = [
    '真实（headless）浏览器驱动器：读 DOM、点、输、按、选、导航、截图、读 console/network、多标签页。',
    '标准流程：operation:"snapshot" 拿到带 ref 的可交互元素清单（或 operation:"look" 同时得到截图与编号框，编号即 ref）→',
    '用 ref 执行 click/type/press/select → 再次 snapshot/look 确认变化 → operation:"console"+"network" 查有无报错。',
    '纪律：① 不要靠目测坐标点东西，一律用 ref；② 导航/重渲染后旧 ref 全部失效，必须重新 snapshot；',
    '③ console 返回“采集不可用”时不得当成“页面无错误”；④ 读取类 operation 不弹审批，写类（click/type/navigate/evaluate…）会弹。',
  ].join(' ');
  readonly parameters = {
    type: 'object',
    properties: {
      operation: {
        type: 'string',
        enum: [...BROWSER_OPERATIONS],
        description: '要执行的操作；先 snapshot 再操作',
      },
      url: { type: 'string', description: 'navigate：http(s) 地址' },
      ref: { type: 'string', description: 'click/type/press/select：snapshot 返回的 ref（e1/e2…）' },
      x: { type: 'number', description: 'click：无 ref 时的视口 x 坐标' },
      y: { type: 'number', description: 'click：无 ref 时的视口 y 坐标' },
      text: { type: 'string', description: 'type：要输入的文本' },
      submit: { type: 'boolean', description: 'type：输入后是否按 Enter 提交' },
      value: { type: 'string', description: 'select：选项 value' },
      key: { type: 'string', description: 'press：Enter/Tab/Escape/Backspace/ArrowUp/Down/Left/Right/空格' },
      dy: { type: 'number', description: 'scroll：向下（正）/向上（负）像素' },
      selector: { type: 'string', description: 'wait：等待该 CSS 选择器出现' },
      timeMs: { type: 'number', description: 'wait：超时/等待毫秒（≤15000，默认 5000）' },
      expression: { type: 'string', description: 'evaluate：页面上下文 JS 表达式（应返回可序列化值）' },
      fullPage: { type: 'boolean', description: 'screenshot：是否整页（默认视口）' },
      targetId: { type: 'string', description: 'tab_switch/tab_close：tabs 返回的 targetId' },
    },
    required: ['operation'],
    additionalProperties: false,
  } as const;

  /** 静态档位取**最严**：未实现/参数缺失/解析抛错时都回退到它 */
  readonly safetyLevel: ToolSafetyLevel = 'external';

  resolveSafetyLevel(args: BrowserArgs): ToolSafetyLevel {
    return BROWSER_READ_ONLY_OPS.has(String(args?.operation)) ? 'read_only' : 'external';
  }

  protected async run(
    client: BrowserClient,
    args: BrowserArgs,
    controller: BrowserController,
  ): Promise<ToolResult> {
    switch (args.operation) {
      case 'snapshot':
        return { ok: true, content: formatSnapshot(await snapshotPage(client)) };

      case 'look':
        return this.look(client);

      case 'screenshot': {
        const img = await captureScreenshot(client, args.fullPage === true);
        return {
          ok: true,
          content:
            `已截图（JPEG q${SCREENSHOT_JPEG_QUALITY}，约 ${img.bytes} 字节` +
            `${img.sized ? `，${img.width}×${img.height}` : ''}）。图像会随下一轮回灌给你。`,
          display: { screenshotBase64: img.base64, bytes: img.bytes, mime: 'image/jpeg' },
        };
      }

      case 'console':
        return collectConsoleResult(controller);

      case 'network':
        return this.network(controller);

      case 'tabs': {
        // `Target.getTargets` 属 **browser 域**：交 page 视图（其 `send` 已改写成 `sendTo(pageSessionId)`）
        // 会被 Chrome 回 `-32601 'Target.getTargets' wasn't found`。这里必须用 browser 级 client。
        const list = await listPageTargets(
          controller.session.requireClient(),
          controller.session.currentPageTargetId,
        );
        if (list.length === 0) return { ok: true, content: '（没有 page 类型的标签页）' };
        return {
          ok: true,
          content: list
            .map((t) => `${t.active ? '*' : ' '} targetId=${t.targetId} | ${t.title || '(无标题)'} | ${t.url}`)
            .join('\n'),
        };
      }

      case 'tab_switch': {
        if (!args.targetId) return this.badArgs('tab_switch 需要 targetId（先用 operation:"tabs" 列出）');
        await controller.switchTo(args.targetId);
        return { ok: true, content: `已切到 targetId=${args.targetId}；旧页面的事件订阅已释放，旧 ref 全部失效。` };
      }

      case 'tab_close': {
        if (!args.targetId) return this.badArgs('tab_close 需要 targetId（先用 operation:"tabs" 列出）');
        await controller.closeTarget(args.targetId);
        return { ok: true, content: `已关闭 targetId=${args.targetId}。` };
      }

      case 'wait': {
        const waited = await waitFor(client, {
          ...(typeof args.timeMs === 'number' ? { timeMs: args.timeMs } : {}),
          ...(args.selector ? { selector: args.selector } : {}),
          ...(args.text ? { text: args.text } : {}),
        });
        return { ok: true, content: `已等待 ${waited.waitedMs}ms（条件已满足/纯等待结束）。` };
      }

      case 'scroll': {
        const res = await scrollPage(client, args.dy ?? 0);
        return {
          ok: true,
          content: `已滚动 ${args.dy ?? 0}px，scrollY=${res.scrollY}${res.atBottom ? '（已到底）' : ''}。视口变了，ref 需要重新 snapshot。`,
        };
      }

      case 'navigate': {
        if (!args.url || !/^https?:\/\//i.test(args.url)) {
          return this.badArgs('navigate: url 必须以 http(s):// 开头');
        }
        await client.send('Page.navigate', { url: args.url });
        return { ok: true, content: `已导航到 ${args.url}（旧 ref 全部失效，请重新 snapshot）。` };
      }

      case 'click': {
        if (args.ref) {
          const box = await clickRef(client, args.ref);
          return {
            ok: true,
            content: `已点击 [${args.ref}]（先滚动到视口中央，坐标 ${Math.round(box.x)},${Math.round(box.y)}）。`,
          };
        }
        if (typeof args.x === 'number' && typeof args.y === 'number') {
          const base = { x: args.x, y: args.y, button: 'left' as const, clickCount: 1 };
          await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: args.x, y: args.y });
          await client.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1 });
          await client.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 });
          return { ok: true, content: `已点击坐标 (${args.x}, ${args.y})（未用 ref，风险自担）。` };
        }
        return this.badArgs('click 需要 ref（推荐）或 x/y');
      }

      case 'type': {
        if (!args.ref) return this.badArgs('type 需要 ref（snapshot 返回的元素句柄）');
        if (typeof args.text !== 'string') return this.badArgs('type 需要 text');
        await typeIntoRef(client, args.ref, args.text, args.submit === true);
        return {
          ok: true,
          content: `已向 [${args.ref}] 输入 ${args.text.length} 个字符${args.submit ? '并回车' : ''}。`,
        };
      }

      case 'press': {
        if (!args.key) return this.badArgs('press 需要 key');
        if (!isKnownKey(args.key) && args.key.length !== 1) {
          return this.badArgs(`不支持的按键 "${args.key}"（可用 Enter/Tab/Escape/Backspace/Delete/ArrowUp/Down/Left/Right/空格/单字符）`);
        }
        await pressKey(client, args.key);
        return { ok: true, content: `已按键 ${args.key}。` };
      }

      case 'select': {
        if (!args.ref) return this.badArgs('select 需要 ref');
        if (typeof args.value !== 'string') return this.badArgs('select 需要 value');
        await selectRefOption(client, args.ref, args.value);
        return { ok: true, content: `已把 [${args.ref}] 设为 ${args.value}（已派发 input/change）。` };
      }

      case 'evaluate': {
        if (!args.expression) return this.badArgs('evaluate 需要 expression');
        const res = (await client.send('Runtime.evaluate', {
          expression: args.expression,
          returnByValue: true,
          awaitPromise: true,
        })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
        if (res?.exceptionDetails) {
          return {
            ok: false,
            errorCode: 'BROWSER_EVAL_THREW',
            content: `表达式抛出异常：${res.exceptionDetails.text ?? 'unknown'}`,
          };
        }
        const value = res?.result?.value ?? null;
        // 布尔结果要回传：证据状态机靠它区分“断言真的通过”与“跑了个 1+1”。
        // 非布尔结果不塞（避免把大对象/长文本塞进 display）。
        return {
          ok: true,
          content: JSON.stringify(value, null, 2),
          ...(typeof value === 'boolean' ? { display: { evalResult: value } } : {}),
        };
      }

      default: {
        // 枚举之外的 operation（模型幻觉/旧客户端）→ 列出合法值，不静默当成 snapshot
        const op = String((args as { operation?: unknown }).operation ?? '');
        return this.badArgs(`未知 operation "${op}"。可用：${BROWSER_OPERATIONS.join(' / ')}`);
      }
    }
  }

  /**
   * SoM 视觉标注：注入编号框 → 视口截图 → **finally 清除**。
   *
   * 不清除的后果很具体：覆盖层留在页面上，后续任何截图都带着上一次的红框，
   * 模型会把旧编号当成当前状态（叠图也会渲染到用户面前）。
   */
  private async look(client: BrowserClient): Promise<ToolResult> {
    try {
      const som = await injectSom(client);
      const img = await captureScreenshot(client, false);
      const lines = [
        `已截取视口并叠加 ${som.count} 个编号框：编号就是 ref（与 snapshot 同一套映射）。`,
        '红框标出可点击元素的**当前位置**；要操作请用 ref，不要按像素坐标估。',
      ];
      if (som.refs.length > 0) {
        lines.push('', som.refs.map((r) => `[${r.ref}] ${r.role}${r.name ? ` "${r.name}"` : ''}`).join('\n'));
      }
      return {
        ok: true,
        content: lines.join('\n'),
        display: {
          screenshotBase64: img.base64,
          bytes: img.bytes,
          mime: 'image/jpeg',
          somCount: som.count,
        },
      };
    } finally {
      await clearSom(client);
    }
  }

  /** 网络层读取（与 console 同纪律：不可用 ≠ 干净） */
  private network(controller: BrowserController): ToolResult {
    if (controller.networkUnavailable) {
      const notes = controller.getCapabilityNotes();
      return {
        ok: true,
        content:
          '（network 采集**不可用**：Network.enable 失败，无法判断是否有失败请求。' +
          '请勿据此认为"网络无异常"。）' +
          (notes.length > 0 ? `\n失败详情：${notes.join('；')}` : ''),
      };
    }
    const entries = controller.drainNetworkLog();
    const dropped = controller.takeNetworkDropped();
    return {
      ok: true,
      content:
        entries.length || dropped > 0
          ? [
              ...entries,
              ...(dropped > 0
                ? [`…（另有 ${dropped} 条更早的记录因缓冲上限 ${NETWORK_BUFFER_LIMIT} 条被丢弃）`]
                : []),
            ].join('\n')
          : '（自上次读取以来没有 4xx/5xx 响应或失败请求）',
    };
  }

  private badArgs(message: string): ToolResult {
    return {
      ok: false,
      errorCode: ErrorCodes.TOOL_ARGS_INVALID ?? 'TOOL_ARGS_INVALID',
      content: `browser: ${message}`,
    };
  }
}

/** 全部 `browser_*` 工具工厂（panel 用同一 controller getter 注册） */
export function createBrowserTools(getController: Getter): ITool[] {
  return [
    // MM-3 · 聚合入口（core 档位只暴露它，避免 8 份 schema 抢注意力）
    new BrowserTool(getController),
    new BrowserNavigateTool(getController),
    new BrowserEvaluateTool(getController),
    new BrowserScreenshotTool(getController),
    new BrowserConsoleTool(getController),
    new BrowserClickTool(getController),
    new BrowserTypeTool(getController),
    new BrowserWaitForTool(getController),
  ];
}

export const BROWSER_TOOL_NAMES = [
  'browser',
  'browser_navigate',
  'browser_evaluate',
  'browser_screenshot',
  'browser_console',
  'browser_click',
  'browser_type',
  'browser_wait_for',
] as const;
