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

const CAPABILITY_MISSING = 'BROWSER_CAPABILITY_MISSING';

export interface BrowserControllerDeps extends BrowserSessionDeps {}

/**
 * 一个会话 + 事件缓冲。多个 browser_* 工具共享同一实例（同一浏览器、同一页）。
 */
export class BrowserController {
  readonly session: BrowserSession;
  private readonly consoleErrors: string[] = [];
  private subscribed = false;

  constructor(deps: BrowserControllerDeps = {}) {
    this.session = new BrowserSession(deps);
  }

  /** 连接并确保 Log / Runtime 域已启用、事件已订阅（幂等） */
  async prepare(): Promise<void> {
    await this.session.ensureConnected();
    const client = this.session.requireClient();
    if (!this.subscribed) {
      client.on('Log.entryAdded', (params) => {
        const entry = (params as { entry?: { level?: string; text?: string } }).entry;
        if (entry && (entry.level === 'error' || entry.level === 'warning')) {
          this.consoleErrors.push(`[${entry.level}] ${entry.text ?? ''}`.trim());
        }
      });
      client.on('Runtime.exceptionThrown', (params) => {
        const d = (params as { exceptionDetails?: { text?: string; exception?: { description?: string } } })
          .exceptionDetails;
        const msg = d?.exception?.description ?? d?.text ?? 'unknown page error';
        this.consoleErrors.push(`[pageerror] ${msg}`);
      });
      await client.send('Log.enable').catch(() => undefined);
      await client.send('Runtime.enable').catch(() => undefined);
      await client.send('Page.enable').catch(() => undefined);
      this.subscribed = true;
    }
  }

  drainConsoleErrors(): string[] {
    const out = [...this.consoleErrors];
    this.consoleErrors.length = 0;
    return out;
  }

  close(): Promise<void> {
    return this.session.close();
  }
}

/** 能力降级 / 执行异常统一映射为可读 ToolResult（不抛给 loop） */
function toResult(e: unknown): ToolResult {
  const msg = e instanceof Error ? e.message : String(e);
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

type Getter = () => BrowserController;

/** 共享样板：prepare → 调 CDP → 组装结果，异常统一降级 */
abstract class BrowserToolBase<TArgs> implements ITool<TArgs> {
  abstract readonly name: string;
  abstract readonly description: string;
  abstract readonly parameters: Record<string, unknown>;
  readonly safetyLevel: ToolSafetyLevel = 'external';

  constructor(protected readonly getController: Getter) {}

  protected abstract run(client: BrowserClient, args: TArgs): Promise<ToolResult>;

  async execute(args: TArgs, _ctx: ToolContext): Promise<ToolResult> {
    try {
      const controller = this.getController();
      await controller.prepare();
      const client = controller.session.requireClient();
      return await this.run(client, args);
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
  readonly description = '截取当前页面（PNG），返回字节大小与已缓存的 console 错误摘要，作为前端改动的运行证据。';
  readonly parameters = {
    type: 'object',
    properties: { fullPage: { type: 'boolean', description: '是否整页截图，默认视口' } },
    additionalProperties: false,
  } as const;

  protected async run(client: BrowserClient, args: { fullPage?: boolean }): Promise<ToolResult> {
    const shot = (await client.send('Page.captureScreenshot', {
      format: 'png',
      ...(args.fullPage ? { captureBeyondViewport: true } : {}),
    })) as { data?: string };
    const bytes = shot?.data ? Math.floor((shot.data.length * 3) / 4) : 0;
    return {
      ok: true,
      content: `已截图（PNG，约 ${bytes} 字节）。`,
      display: { screenshotBase64: shot?.data ?? '', bytes },
    };
  }
}

export class BrowserConsoleTool extends BrowserToolBase<Record<string, never>> {
  readonly name = 'browser_console';
  readonly description = '读取自上次导航以来浏览器捕获的 console 错误 / 页面异常（error 与 warning 级）。';
  readonly parameters = { type: 'object', properties: {}, additionalProperties: false } as const;

  protected async run(_client: BrowserClient, _args: Record<string, never>): Promise<ToolResult> {
    // controller 通过闭包可访问；但基类只给 client，这里改用 getController
    const errs = this.getController().drainConsoleErrors();
    return { ok: true, content: errs.length ? errs.join('\n') : '（无 console 错误或警告）' };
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

/** 全部 browser_* 工具工厂（panel 用同一 controller getter 注册） */
export function createBrowserTools(getController: Getter): ITool[] {
  return [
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
  'browser_navigate',
  'browser_evaluate',
  'browser_screenshot',
  'browser_console',
  'browser_click',
  'browser_type',
  'browser_wait_for',
] as const;
