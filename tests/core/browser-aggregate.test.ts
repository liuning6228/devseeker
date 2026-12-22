/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * B2 · 聚合 `browser` 工具（MM-3 分级审批 + MM-4 SoM 视觉标注）
 *
 * 三条不变量：
 * 1. **分级审批**：`snapshot` 是 read_only（不弹门），`evaluate`/`click` 是 external（弹门），
 *    且"记住"的键必须带 operation，否则放行只读操作等于放行全部写操作；
 * 2. **ref 稳定性与失效可检出**：坐标先 `scrollIntoView` 再取框；ref 失效必须明确报错
 *    而不是静默点空；
 * 3. **SoM 必须清理**：注入 → 截图 → 清除，顺序错或漏清除都会让后续截图带着旧编号。
 *
 * 这些断言都建立在「工具发出去的 CDP 命令序列」上，不依赖真机浏览器。
 */

import { describe, it, expect } from 'vitest';
import { ToolRegistry, ToolRunner } from '../../src/core/tools/registry.js';
import type { ITool, ToolContext, ToolResult } from '../../src/core/tools/types.js';
import { effectiveSafetyLevel, approvalMemoryKey } from '../../src/core/tools/safety-level.js';
import { BrowserController, BrowserTool, BROWSER_OPERATIONS } from '../../src/core/tools/browser.js';
import {
  PageOpError,
  clickRef,
  formatSnapshot,
  snapshotPage,
  SNAPSHOT_SCRIPT,
  SOM_INJECT_SCRIPT,
  SOM_CLEAR_SCRIPT,
} from '../../src/core/browser/page-ops.js';
import type { BrowserClient } from '../../src/core/browser/session.js';
import { BROWSER_DEFINITION } from '../../src/core/subagent/definitions.js';

const CTX: ToolContext = {
  workspaceRoot: '/tmp',
  signal: new AbortController().signal,
  taskId: 't1',
  toolCallId: 'c1',
};

interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
  /** 命令发到了哪个会话：browser 级（`send`）还是 page 级（`sendTo`）。`Target.*` 必须走前者。 */
  via?: 'browser' | 'session';
}

/**
 * 可编程的假 CDP 客户端。
 *
 * 只实现工具真正会发的命令；`Runtime.evaluate` 按脚本内容分派（快照 / ref 定位 / SoM）。
 */
function makeFakePage(over: {
  evalResult?: (expression: string) => unknown;
  screenshot?: string;
  viewport?: { width: number; height: number };
  enableThrows?: string[];
} = {}): { client: BrowserClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const enableThrows = new Set(over.enableThrows ?? []);
  const vp = over.viewport ?? { width: 1280, height: 720 };

  const client: BrowserClient = {
    isConnected: true,
    connect: async () => undefined,
    close: async () => undefined,
    on: () => () => undefined,
    send: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params, via: 'browser' });
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 'T1', type: 'page', url: 'http://localhost:3000' }] };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'S1' };
      if (method === 'Target.createTarget') return { targetId: 'T9' };
      if (method === 'Target.closeTarget') return { success: true };
      if (method.endsWith('.enable')) {
        if (enableThrows.has(method)) throw new Error(`CDP -32601: ${method} wasn't found`);
        return {};
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { clientWidth: vp.width, clientHeight: vp.height },
          cssContentSize: { width: vp.width, height: vp.height * 3 },
        };
      }
      if (method === 'Page.captureScreenshot') return { data: over.screenshot ?? 'QUJD' };
      if (method === 'Runtime.evaluate') {
        const expression = String(params['expression'] ?? '');
        const value = over.evalResult ? over.evalResult(expression) : {};
        return { result: { value } };
      }
      return {};
    },
    sendTo: async (_sid: string, method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params, via: 'session' });
      if (method.endsWith('.enable')) {
        if (enableThrows.has(method)) throw new Error(`CDP -32601: ${method} wasn't found`);
        return {};
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { clientWidth: vp.width, clientHeight: vp.height },
          cssContentSize: { width: vp.width, height: vp.height * 3 },
        };
      }
      if (method === 'Page.captureScreenshot') return { data: over.screenshot ?? 'QUJD' };
      if (method === 'Runtime.evaluate') {
        const expression = String(params['expression'] ?? '');
        const value = over.evalResult ? over.evalResult(expression) : {};
        return { result: { value } };
      }
      return {};
    },
  };
  return { client, calls };
}

function controllerWith(client: BrowserClient): BrowserController {
  return new BrowserController({
    detectExecutable: () => '/usr/bin/chromium',
    spawn: () => ({ pid: 1, kill: () => true }) as never,
    makeUserDataDir: async () => '/tmp/ud',
    readFile: async () => '1\n/devtools/browser/a\n',
    portPollIntervalMs: 1,
    delay: async () => undefined,
    createClient: () => client,
  });
}

const methodSeq = (calls: RecordedCall[]): string[] => calls.map((c) => c.method);

describe('MM-3 · 安全级分级（resolveSafetyLevel / 记住键）', () => {
  const tool = new BrowserTool(() => {
    throw new Error('not used');
  });

  it('只读 operation 是 read_only，其余是 external，未知一律 external', () => {
    for (const op of ['snapshot', 'look', 'screenshot', 'console', 'network', 'tabs', 'wait', 'scroll']) {
      expect(tool.resolveSafetyLevel?.({ operation: op as never })).toBe('read_only');
    }
    for (const op of ['navigate', 'click', 'type', 'press', 'select', 'evaluate', 'tab_switch', 'tab_close']) {
      expect(tool.resolveSafetyLevel?.({ operation: op as never })).toBe('external');
    }
    // 未知 operation 落到静态档（最严），不能当成只读
    expect(tool.resolveSafetyLevel?.({ operation: 'teleport' as never })).toBe('external');
    expect(tool.safetyLevel).toBe('external');
  });

  it('effectiveSafetyLevel：无解析器用静态档；解析器抛错/返回非法值回退静态档', () => {
    expect(effectiveSafetyLevel({ safetyLevel: 'workspace_write' }, {})).toBe('workspace_write');
    expect(
      effectiveSafetyLevel(
        {
          safetyLevel: 'external',
          resolveSafetyLevel: () => {
            throw new Error('boom');
          },
        },
        {},
      ),
    ).toBe('external');
    expect(
      effectiveSafetyLevel(
        { safetyLevel: 'external', resolveSafetyLevel: () => 'read_only' },
        { operation: 'snapshot' },
      ),
    ).toBe('read_only');
    // 非法返回值（拼写错误/旧版本）不得被当成放行
    expect(
      effectiveSafetyLevel(
        { safetyLevel: 'external', resolveSafetyLevel: () => 'READ_ONLY' as never },
        {},
      ),
    ).toBe('external');
  });

  it('记住键：聚合工具带 operation，单用途工具保持 approval:<tool>', () => {
    expect(approvalMemoryKey('browser', { operation: 'snapshot' })).toBe('approval:browser:snapshot');
    expect(approvalMemoryKey('browser', { operation: 'evaluate' })).toBe('approval:browser:evaluate');
    expect(approvalMemoryKey('bash', { command: 'ls' })).toBe('approval:bash');
    expect(approvalMemoryKey('write_file', {})).toBe('approval:write_file');
    // 空 operation 不能退化成 approval:browser:（那是另一个键，会重复弹窗）
    expect(approvalMemoryKey('browser', { operation: '  ' })).toBe('approval:browser');
    // v3.1.0 · 成员授权独立；Leader 保持原键
    expect(approvalMemoryKey('bash', { command: 'ls' }, 'leader')).toBe('approval:bash');
    expect(approvalMemoryKey('bash', { command: 'ls' }, 'member-1')).toBe('approval:bash:agent:member-1');
  });

  it('ToolRunner：read_only operation 不弹审批门，external 弹一次', async () => {
    const gated: string[] = [];
    const registry = new ToolRegistry();
    const fake: ITool<{ operation: string }> = {
      name: 'browser',
      description: 'fake',
      parameters: { type: 'object', properties: {} },
      safetyLevel: 'external',
      resolveSafetyLevel: (args) =>
        args.operation === 'snapshot' ? 'read_only' : 'external',
      execute: async (): Promise<ToolResult> => ({ ok: true, content: 'done' }),
    };
    registry.register(fake as unknown as ITool<Record<string, unknown>, ToolResult>);

    const runner = new ToolRunner(registry, {
      approvalGate: async (req) => {
        gated.push(req.reason);
        return { approved: true };
      },
    });

    const snapshot = await runner.run({
      toolCallId: 'c1',
      name: 'browser',
      args: { operation: 'snapshot' },
      workspaceRoot: '/tmp',
      signal: new AbortController().signal,
      taskId: 't1',
    });
    expect(snapshot.ok).toBe(true);
    expect(gated).toHaveLength(0);

    await runner.run({
      toolCallId: 'c2',
      name: 'browser',
      args: { operation: 'evaluate' },
      workspaceRoot: '/tmp',
      signal: new AbortController().signal,
      taskId: 't1',
    });
    expect(gated).toHaveLength(1);
  });
});

describe('MM-3 · 页面脚本与快照', () => {
  it('注入脚本可被 JS 引擎解析，且统一使用 data-devseeker-ref', () => {
    // 语法错误会让整条链路在真机上静默失败（Runtime.evaluate 报 SyntaxError）
    expect(() => new Function(SNAPSHOT_SCRIPT)).not.toThrow();
    expect(() => new Function(SOM_INJECT_SCRIPT)).not.toThrow();
    expect(() => new Function(SOM_CLEAR_SCRIPT)).not.toThrow();
    expect(SNAPSHOT_SCRIPT).toContain('data-devseeker-ref');
    expect(SOM_INJECT_SCRIPT).toContain('data-devseeker-ref');
  });

  it('formatSnapshot 把 ref 渲染成一行一个，便于模型直接引用', () => {
    const text = formatSnapshot({
      url: 'http://localhost:3000/login',
      title: '登录',
      viewport: { width: 1280, height: 720 },
      scrollY: 0,
      refs: [
        { ref: 'e1', tag: 'input', role: 'textbox', name: 'placeholder=用户名', extra: '' },
        { ref: 'e3', tag: 'button', role: 'button', name: '提交', extra: 'disabled' },
      ],
      text: '欢迎',
      truncated: false,
    });
    expect(text).toContain('[e1] textbox<input> "placeholder=用户名"');
    expect(text).toContain('[e3] button<button> "提交" (disabled)');
    expect(text).toContain('http://localhost:3000/login');
  });

  it('snapshotPage 剥掉脚本侧的 rect（不把视口坐标带进上下文）', async () => {
    const { client } = makeFakePage({
      evalResult: () => ({
        url: 'http://localhost:3000/',
        title: 'T',
        viewport: { width: 800, height: 600 },
        scrollY: 12,
        truncated: false,
        text: 'hello',
        refs: [{ ref: 'e1', tag: 'a', role: 'link', name: '首页', extra: '', rect: { x: 1, y: 2 } }],
      }),
    });
    const snap = await snapshotPage(client);
    expect(snap.refs).toEqual([{ ref: 'e1', tag: 'a', role: 'link', name: '首页', extra: '' }]);
    expect(snap.scrollY).toBe(12);
  });
});

describe('MM-3 · ref 操作', () => {
  it('clickRef 先 scrollIntoView 再按视口中心点击', async () => {
    const { client, calls } = makeFakePage({
      evalResult: () => ({ ok: true, x: 100.5, y: 200.5, width: 40, height: 20 }),
    });
    const box = await clickRef(client, 'e3');
    expect(box).toEqual({ x: 100.5, y: 200.5, width: 40, height: 20 });

    const evaluate = calls.find((c) => c.method === 'Runtime.evaluate');
    expect(String(evaluate?.params['expression'])).toContain('scrollIntoView');

    const dispatch = calls.filter((c) => c.method === 'Input.dispatchMouseEvent');
    expect(dispatch.map((c) => c.params['type'])).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ]);
    // 坐标必须来自 ref 的视口中心，不是调用方传入的任意值
    expect(dispatch[1]?.params['x']).toBe(100.5);
    expect(dispatch[1]?.params['y']).toBe(200.5);
  });

  it('ref 失效 → PageOpError 且提示重新 snapshot（不静默点空）', async () => {
    const { client } = makeFakePage({ evalResult: () => ({ ok: false, reason: 'ref-not-found' }) });
    await expect(clickRef(client, 'e99')).rejects.toBeInstanceOf(PageOpError);
    await expect(clickRef(client, 'e99')).rejects.toThrow(/重新 snapshot/);
  });
});

describe('MM-3 / MM-4 · 聚合工具端到端（假 CDP）', () => {
  it('look：注入 → 截图 → 清除，且回传截图与 ref 清单', async () => {
    const { client, calls } = makeFakePage({
      evalResult: (expr) => {
        if (expr.includes('appendChild')) {
          return {
            count: 2,
            refs: [
              { ref: 'e1', tag: 'input', role: 'textbox', name: 'placeholder=用户名', extra: '' },
              { ref: 'e2', tag: 'button', role: 'button', name: '登录', extra: '' },
            ],
          };
        }
        return true; // clear
      },
    });
    const controller = controllerWith(client);
    const tool = new BrowserTool(() => controller);
    const res = await tool.execute({ operation: 'look' }, CTX);

    expect(res.ok).toBe(true);
    expect(res.content).toContain('[e1] textbox');
    expect(res.content).toContain('编号就是 ref');
    expect(res.display?.['screenshotBase64']).toBe('QUJD');
    expect(res.display?.['somCount']).toBe(2);

    // 关键顺序：注入（appendChild）→ 截图 → 最后一步是清除（removeChild）。
    // 注意注入脚本本身也会 removeChild 旧的叠图，因此不能靠"第一个 removeChild"判定。
    const evals = calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params['expression']));
    const injectAt = evals.findIndex((e) => e.includes('appendChild'));
    const shotAt = methodSeq(calls).indexOf('Page.captureScreenshot');
    expect(injectAt).toBeGreaterThanOrEqual(0);
    expect(shotAt).toBeGreaterThan(injectAt);
    const last = evals[evals.length - 1] ?? '';
    expect(last).toContain('removeChild');
    expect(last).not.toContain('appendChild');
  });

  it('look 在截图失败时仍然清除叠图（finally）', async () => {
    const calls: RecordedCall[] = [];
    const base = makeFakePage({
      evalResult: (expr) => (expr.includes('appendChild') ? { count: 1, refs: [] } : true),
    });
    // 同一个 controller 实例（getter 必须幂等，见 BrowserToolBase 的注释）
    const controller = controllerWith({
      ...base.client,
      send: async (method: string, params: Record<string, unknown> = {}) => {
        calls.push({ method, params });
        if (method === 'Page.captureScreenshot') throw new Error('capture failed');
        return (await base.client.send(method, params)) as unknown;
      },
      sendTo: async (sid: string, method: string, params: Record<string, unknown> = {}) => {
        calls.push({ method, params });
        if (method === 'Page.captureScreenshot') throw new Error('capture failed');
        return (await base.client.sendTo!(sid, method, params)) as unknown;
      },
    });
    const tool = new BrowserTool(() => controller);
    const res = await tool.execute({ operation: 'look' }, CTX);
    expect(res.ok).toBe(false);
    const evals = calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params['expression']));
    expect(evals.some((e) => e.includes('removeChild'))).toBe(true);
  });

  it('console：可用时回传 display.consoleErrors，不可用时不回传', async () => {
    const ok = makeFakePage();
    const okTool = new BrowserTool(() => controllerWith(ok.client));
    const res = await okTool.execute({ operation: 'console' }, CTX);
    expect(res.display?.['consoleErrors']).toBe(0);

    const bad = makeFakePage({ enableThrows: ['Log.enable', 'Runtime.enable'] });
    const badTool = new BrowserTool(() => controllerWith(bad.client));
    const res2 = await badTool.execute({ operation: 'console' }, CTX);
    expect(res2.content).toContain('不可用');
    expect(res2.display?.['consoleErrors']).toBeUndefined();
  });

  it('未知 operation → 参数错误并列出合法值（不静默当成 snapshot）', async () => {
    const { client } = makeFakePage();
    const tool = new BrowserTool(() => controllerWith(client));
    const res = await tool.execute({ operation: 'teleport' as never }, CTX);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('未知 operation');
    expect(res.content).toContain(BROWSER_OPERATIONS[0]);
  });

  it('P1-1 · tabs 的 Target.getTargets 必须走 browser 级会话（page 会话会 -32601）', async () => {
    const { client, calls } = makeFakePage();
    const tool = new BrowserTool(() => controllerWith(client));
    const res = await tool.execute({ operation: 'tabs' }, CTX);

    expect(res.ok).toBe(true);
    expect(res.content).toContain('targetId=T1');
    const getTargets = calls.filter((c) => c.method === 'Target.getTargets');
    expect(getTargets.length).toBeGreaterThan(0);
    // 全部经 browser 级 `send`：`sendTo` 会把 browser 域命令发进 page 会话
    expect(getTargets.every((c) => c.via === 'browser')).toBe(true);
  });

  it('P2-1 · evaluate 的布尔结果进 display.evalResult（非布尔不回传）', async () => {
    const bool = makeFakePage({ evalResult: (expr) => expr.includes('assert-ok') });
    const boolTool = new BrowserTool(() => controllerWith(bool.client));
    const okRes = await boolTool.execute({ operation: 'evaluate', expression: 'assert-ok' }, CTX);
    expect(okRes.display?.['evalResult']).toBe(true);
    const badRes = await boolTool.execute({ operation: 'evaluate', expression: 'assert-bad' }, CTX);
    expect(badRes.display?.['evalResult']).toBe(false);

    const other = makeFakePage({ evalResult: () => 42 });
    const otherTool = new BrowserTool(() => controllerWith(other.client));
    const numRes = await otherTool.execute({ operation: 'evaluate', expression: '1+1' }, CTX);
    expect(numRes.display?.['evalResult']).toBeUndefined();
  });

  it('tab_switch：重新 enable 并在新页面重置 console 缓冲', async () => {
    const { client, calls } = makeFakePage();
    const controller = controllerWith(client);
    const tool = new BrowserTool(() => controller);
    await tool.execute({ operation: 'console' }, CTX);
    const before = calls.filter((c) => c.method === 'Log.enable').length;

    const res = await tool.execute({ operation: 'tab_switch', targetId: 'T2' }, CTX);
    expect(res.ok).toBe(true);
    const after = calls.filter((c) => c.method === 'Log.enable').length;
    // 旧订阅必须释放并重新启用：否则新页面的 console 事件永远收不到
    expect(after).toBe(before + 1);
  });
});

// ─── 重新制定的优化计划 · R1 / R2 ───

describe('R1 · 事件缓冲有上限（防内存与上下文胀大）', () => {
  /** 可控的假 CDP：把订阅回调捕获出来手动触发 */
  function controllerWithHooks(): {
    controller: BrowserController;
    fire: (event: string, params: Record<string, unknown>) => void;
  } {
    const handlers = new Map<string, (p: Record<string, unknown>) => void>();
    const client: BrowserClient = {
      isConnected: true,
      connect: async () => undefined,
      close: async () => undefined,
      on: (event: string, cb: (p: Record<string, unknown>) => void) => {
        handlers.set(event, cb);
        return () => undefined;
      },
      send: async (method: string) => {
        if (method === 'Target.getTargets') {
          return { targetInfos: [{ targetId: 'T1', type: 'page', url: 'http://localhost' }] };
        }
        if (method === 'Target.attachToTarget') return { sessionId: 'S1' };
        return {};
      },
      sendTo: async () => ({}),
    };
    const controller = controllerWith(client);
    return {
      controller,
      fire: (event, params) => handlers.get(event)?.(params),
    };
  }

  it('console 超出上限只保留最近 N 条，并如实报出丢弃数', async () => {
    const { controller, fire } = controllerWithHooks();
    const tool = new BrowserTool(() => controller);
    await tool.execute({ operation: 'console' }, CTX); // 先订阅（并清空一次）

    for (let i = 0; i < 450; i += 1) {
      fire('Runtime.consoleAPICalled', { type: 'error', args: [{ value: `err-${i}` }] });
    }
    // 内存侧：缓冲不无界增长
    expect(controller.drainConsoleErrors().length).toBe(200);
    // 丢弃数单独记账（drain 只管条目，不负责清零计数）
    expect(controller.takeConsoleDropped()).toBe(250);

    for (let i = 0; i < 450; i += 1) {
      fire('Runtime.consoleAPICalled', { type: 'error', args: [{ value: `err-${i}` }] });
    }
    const res = await tool.execute({ operation: 'console' }, CTX);
    const body = String(res.content);
    // 尾部是最新的（丢掉头部），且丢弃数如实回传
    expect(body).toContain('err-449');
    expect(body).not.toContain('err-0]');
    expect(body).toContain('另有 250 条');
    // 结构化计数是“实际发生过多少条”，不是只报剩下的
    expect(res.display?.['consoleErrors']).toBe(450);
  });

  it('network 同样有界，且 aborted 不涨噪音', async () => {
    const { controller, fire } = controllerWithHooks();
    const tool = new BrowserTool(() => controller);
    await tool.execute({ operation: 'network' }, CTX);

    for (let i = 0; i < 300; i += 1) {
      fire('Network.responseReceived', { response: { url: `http://x/${i}`, status: 404, statusText: 'Not Found' } });
    }
    fire('Network.loadingFailed', { errorText: 'net::ERR_ABORTED' });
    const res = await tool.execute({ operation: 'network' }, CTX);
    expect(String(res.content)).toContain('另有 100 条');
    expect(String(res.content)).not.toContain('ERR_ABORTED');
  });
});

describe('R2 · prompt 与 schema 覆盖一致（防能力“存在但不可发现”）', () => {
  it('每个 BROWSER_OPERATIONS 都在 Browser 子代理 prompt 里被提到', () => {
    const prompt = BROWSER_DEFINITION.systemPrompt;
    const missing = BROWSER_OPERATIONS.filter((op) => !new RegExp(`\\b${op}\\b`).test(prompt));
    expect(missing).toEqual([]);
  });

  it('write 类 operation 在 prompt 里被明确标为“需要用户确认”', () => {
    const prompt = BROWSER_DEFINITION.systemPrompt;
    expect(prompt).toContain('read (no approval)');
    expect(prompt).toContain('write (asks the user)');
  });
});
