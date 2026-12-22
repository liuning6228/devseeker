/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * B3 · MM-6 证据回流：`<browser_verify>` → `SubagentResult.browserVerify` → UI 证据状态机
 *
 * 要锁住三件事：
 * 1. **解析容错**：块缺失 → undefined（不伪造 unverified）；多块取最后一个；
 *    JSON 坏了仍要抓到 verdict；非法字段不污染结果。
 * 2. **只认证据不认宣言**：`verdict:"pass"` 但断言有失败 / 有 console 错误 → 降级 fail。
 * 3. **接线存在**：Agent 工具 `display.browserVerify` 真的喂进 `TaskLoop` 的证据状态，
 *    且 fail 能**否决**旧的「截图 + console 干净」信号（否则就是假阴性）。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { parseBrowserVerify, parseBrowserVerifyFor, describeBrowserVerify } from '../../src/core/browser/verify-parse.js';
import { createUiEvidenceState, uiEvidenceSatisfied } from '../../src/core/verification/ui-evidence.js';
import { TaskLoop } from '../../src/core/task/loop.js';
import { ToolRegistry, type ITool, type ToolResult } from '../../src/core/tools/index.js';
import type { IProvider } from '../../src/providers/base.js';
import type {
  Capability,
  CreateMessageOptions,
  Pricing,
  ProbeResult,
  StreamEvent,
} from '../../src/providers/types.js';
import { initLogger } from '../../src/infra/logger.js';
import * as os from 'node:os';
import * as path from 'node:path';

const wrap = (json: string): string => `<browser_verify>${json}</browser_verify>`;

describe('MM-6 · parseBrowserVerify 解析容错', () => {
  it('没有块 → undefined（保持“未提供证据”，不伪造 unverified）', () => {
    expect(parseBrowserVerify('页面看起来正常，全部通过。')).toBeUndefined();
    expect(parseBrowserVerify('')).toBeUndefined();
    expect(parseBrowserVerify('<browser_verify>{}</browser_verify>')).toMatchObject({
      verdict: 'unverified',
    });
  });

  it('多个块取最后一个（模型常先复述模板再给真实结果）', () => {
    const text = [
      '示例格式如下：',
      wrap('{"verdict":"pass","assertions":[{"name":"模板","pass":true}]}'),
      '我的实际结果是：',
      wrap('{"verdict":"fail","assertions":[{"name":"登录后跳转","pass":false}]}'),
    ].join('\n');
    const v = parseBrowserVerify(text);
    expect(v?.verdict).toBe('fail');
    expect(v?.assertions).toEqual([{ name: '登录后跳转', pass: false }]);
  });

  it('verdict 三态与字段归一（screenshot 数字/字符串/"none"、非法项被丢弃）', () => {
    // 大小写归一：带一条通过断言（P0-2 起零断言 pass 会被降为 unverified）
    expect(
      parseBrowserVerify(wrap('{"verdict":"PASS","assertions":[{"name":"ok","pass":true}]}'))?.verdict,
    ).toBe('pass');
    expect(parseBrowserVerify(wrap('{"verdict":"unverified"}'))?.verdict).toBe('unverified');

    const v = parseBrowserVerify(
      wrap(
        JSON.stringify({
          verdict: 'pass',
          screenshot: '4096',
          console_errors: ['TypeError: x is not a function', ''],
          assertions: [
            { name: 'a', pass: true },
            { name: 'b' }, // 缺 pass → 丢弃
            { name: 'c', pass: 'true' }, // 非布尔 → 丢弃
            'garbage',
          ],
        }),
      ),
    );
    expect(v).toMatchObject({ verdict: 'fail', screenshot: 4096, assertions: [{ name: 'a', pass: true }] });
    // 同一份数据里带了 console 错误 → 自述的 pass 被降级（只认证据）
    expect(v?.downgraded).toContain('console');
    expect(v?.consoleErrors).toEqual(['TypeError: x is not a function']);

    expect(parseBrowserVerify(wrap('{"verdict":"pass","screenshot":"none"}'))?.screenshot).toBeNull();
  });

  it('P0-2 · 复述 prompt 模板不得判 pass（模板字面量含 "pass|fail|unverified"）', () => {
    // 评审实测漏洞：模型把 prompt 里的模板原样贴回来，模板是**非法 JSON**（值里有竖线、
    // 键名带尖括号），旧正则 /"verdict"\s*:\s*"?(pass|fail|unverified)"?/i 不要求右引号
    // → 命中模板里的 pass → malformed 分支直接判 pass，验证门被放行。
    const template = wrap(
      '{"screenshot": <bytes|"none">, "console_errors": ["..."], "assertions": [{"name": "...", "pass": true}], "verdict": "pass|fail|unverified"}',
    );
    expect(parseBrowserVerify(template)).toBeUndefined();
    // 只改 verdict 段也仍是坏 JSON（缺少其余字段的真实值），不得凭正则判 pass
    expect(parseBrowserVerify(wrap('{"verdict": "pass", "assertions": [oops]}'))).toBeUndefined();
    // 坏 JSON 里的悲观结论仍可信
    expect(parseBrowserVerify(wrap('{"verdict": "fail", "assertions": [oops]}'))).toMatchObject({
      verdict: 'fail',
      malformed: true,
    });
    expect(parseBrowserVerify(wrap('{"verdict": "unverified", "assertions": [oops]}'))).toMatchObject({
      verdict: 'unverified',
      malformed: true,
    });
  });

  it('P0-2 · 合法 JSON 的 pass 必须至少有一条通过断言，否则降 unverified', () => {
    const empty = parseBrowserVerify(wrap('{"verdict":"pass"}'));
    expect(empty?.verdict).toBe('unverified');
    expect(empty?.downgraded).toContain('断言');

    const onlyFailed = parseBrowserVerify(
      wrap('{"verdict":"pass","assertions":[{"name":"提交","pass":false}]}'),
    );
    expect(onlyFailed?.verdict).toBe('fail');

    const oneOk = parseBrowserVerify(
      wrap('{"verdict":"pass","assertions":[{"name":"可见","pass":true}]}'),
    );
    expect(oneOk?.verdict).toBe('pass');
    expect(oneOk?.downgraded).toBeUndefined();
  });

  it('允许 ```json 围栏包裹', () => {
    const v = parseBrowserVerify(wrap('```json\n{"verdict":"pass","assertions":[{"name":"可见","pass":true}]}\n```'));
    expect(v).toMatchObject({ verdict: 'pass', assertions: [{ name: '可见', pass: true }] });
  });

  it('JSON 坏了仍能抓到 verdict（标 malformed，不整块丢弃）', () => {
    const v = parseBrowserVerify(wrap('{"verdict": "fail", "assertions": [oops]}'));
    expect(v).toMatchObject({ verdict: 'fail', malformed: true });
    // 连 verdict 都抓不到才真的无能为力
    expect(parseBrowserVerify(wrap('完全不是 JSON'))).toBeUndefined();
  });
});

describe('MM-6 · 矛盾即降级（只认证据，不认宣言）', () => {
  it('verdict=pass 但有断言失败 → fail + 降级说明', () => {
    const v = parseBrowserVerify(
      wrap(
        JSON.stringify({
          verdict: 'pass',
          assertions: [
            { name: '标题渲染', pass: true },
            { name: '提交后跳转', pass: false },
          ],
        }),
      ),
    );
    expect(v?.verdict).toBe('fail');
    expect(v?.downgraded).toContain('提交后跳转');
  });

  it('verdict=pass 但有 console 错误 → fail', () => {
    const v = parseBrowserVerify(wrap('{"verdict":"pass","console_errors":["ReferenceError: y"]}'));
    expect(v?.verdict).toBe('fail');
    expect(v?.downgraded).toContain('console');
  });

  it('verdict=pass 且断言全过、console 干净 → 保持 pass', () => {
    const v = parseBrowserVerify(
      wrap('{"verdict":"pass","assertions":[{"name":"可点击","pass":true}],"console_errors":[]}'),
    );
    expect(v?.verdict).toBe('pass');
    expect(v?.downgraded).toBeUndefined();
  });

  it('describeBrowserVerify 是一句话摘要（含降级/残缺提示）', () => {
    const text = describeBrowserVerify({
      verdict: 'fail',
      screenshot: 2048,
      consoleErrors: ['boom'],
      assertions: [
        { name: 'a', pass: true },
        { name: 'b', pass: false },
      ],
      downgraded: 'verdict=pass 但 1 条断言未通过',
    });
    expect(text).toContain('verdict=fail');
    expect(text).toContain('断言 1/2 通过');
    expect(text).toContain('已降级');
  });
});

describe('MM-6 · 角色闸门（非 Browser 子代理不置位）', () => {
  const body = wrap('{"verdict":"pass","assertions":[{"name":"ok","pass":true}]}');

  it('Browser 角色（大小写不敏感）才解析', () => {
    expect(parseBrowserVerifyFor('Browser', body)?.verdict).toBe('pass');
    expect(parseBrowserVerifyFor('browser', body)?.verdict).toBe('pass');
    expect(parseBrowserVerifyFor(' Browser ', body)?.verdict).toBe('pass');
  });

  it('其他角色即使复述了同名标签也不解析', () => {
    for (const role of ['Explore', 'Implement', 'Verify', 'Plan', 'Debug']) {
      expect(parseBrowserVerifyFor(role, body)).toBeUndefined();
    }
  });
});

describe('MM-6 · UI 证据状态机', () => {
  it('structuredFail 一票否决，即使截图与 console 都“干净”', () => {
    const s = {
      ...createUiEvidenceState(),
      screenshotOk: true,
      consoleChecked: true,
      consoleDirty: false,
      structuredFail: true,
    };
    expect(uiEvidenceSatisfied(s)).toBe(false);
  });

  it('structuredPass 直接放行（无需主代理自己截图）', () => {
    expect(uiEvidenceSatisfied({ ...createUiEvidenceState(), structuredPass: true })).toBe(true);
  });
});

// ─── 接线：Agent 工具的 display.browserVerify → TaskLoop 证据状态 ───

class ScriptedProvider implements IProvider {
  readonly id = 'fake';
  readonly capabilities: readonly Capability[] = ['text', 'tool-use'];
  readonly contextWindow = 32_000;
  readonly pricing: Pricing = { inputPerMillion: 0, outputPerMillion: 0, currency: 'CNY' };

  private readonly scripts: StreamEvent[][] = [];

  push(events: StreamEvent[]) {
    this.scripts.push(events);
  }
  createMessage(_options: CreateMessageOptions): AsyncIterable<StreamEvent> {
    const events = this.scripts.shift() ?? [];
    return (async function* () {
      for (const ev of events) yield ev;
    })();
  }
  async probe(): Promise<ProbeResult> {
    return { ok: true, latencyMs: 0 };
  }
  async countTokens(): Promise<number> {
    return 0;
  }
  updateApiKey(_apiKey: string): void {
    /* no-op */
  }
}

class StubTool implements ITool<Record<string, unknown>, ToolResult> {
  readonly safetyLevel = 'external' as const;
  readonly description = 'stub';
  readonly parameters = { type: 'object', properties: {} };

  constructor(
    readonly name: string,
    private readonly result: ToolResult,
  ) {}

  async execute(): Promise<ToolResult> {
    return this.result;
  }
}

function toolCallTurn(id: string, name: string): StreamEvent[] {
  return [
    { type: 'tool_start', id, name },
    { type: 'tool_args_delta', id, partial: '{}' },
    { type: 'tool_end', id },
    { type: 'done', reason: 'tool_use' },
  ];
}

beforeEach(() => {
  initLogger({
    logDir: path.join(os.tmpdir(), 'dualmind-test-logs'),
    level: 'error',
    dev: false,
  });
});

describe('MM-6 · TaskLoop 接线（applyToolOutcome → trackUiEvidence）', () => {
  it('Agent 回传 verdict=pass → browser-verify 证据成立', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'agent'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const registry = new ToolRegistry();
    registry.register(
      new StubTool('agent', {
        ok: true,
        content: '子代理完成',
        display: { subagentType: 'Browser', browserVerify: { verdict: 'pass', assertionCount: 2 } },
      }),
    );

    const loop = new TaskLoop({ provider, toolRegistry: registry, systemPrompt: 'x' });
    await loop.send('验证登录页');

    expect(loop.getUiEvidence().structuredPass).toBe(true);
    expect(loop.hasBrowserVerifyEvidence()).toBe(true);
  });

  it('Agent 回传 verdict=fail 否决旧的“截图 + console 干净”信号（假阴性防线）', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'browser_screenshot'));
    provider.push(toolCallTurn('c2', 'browser_console'));
    provider.push(toolCallTurn('c3', 'agent'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const registry = new ToolRegistry();
    registry.register(
      new StubTool('browser_screenshot', { ok: true, content: '已截图', display: { screenshotBase64: 'AAAA' } }),
    );
    registry.register(new StubTool('browser_console', { ok: true, content: '（无）', display: { consoleErrors: 0 } }));
    registry.register(
      new StubTool('agent', {
        ok: true,
        content: '子代理完成',
        display: { subagentType: 'Browser', browserVerify: { verdict: 'fail', failedAssertions: ['提交后跳转'] } },
      }),
    );

    const loop = new TaskLoop({ provider, toolRegistry: registry, systemPrompt: 'x' });
    await loop.send('验证登录页');

    const state = loop.getUiEvidence();
    expect(state.screenshotOk).toBe(true);
    expect(state.consoleChecked).toBe(true);
    expect(state.consoleDirty).toBe(false);
    // 但子代理的断言已经失败 → 不得拼出一个“成立”
    expect(state.structuredFail).toBe(true);
    expect(loop.hasBrowserVerifyEvidence()).toBe(false);
  });

  it('verdict=unverified 不作数（既不放行也不否决）', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'agent'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const registry = new ToolRegistry();
    registry.register(
      new StubTool('agent', {
        ok: true,
        content: '子代理完成',
        display: { subagentType: 'Browser', browserVerify: { verdict: 'unverified' } },
      }),
    );

    const loop = new TaskLoop({ provider, toolRegistry: registry, systemPrompt: 'x' });
    await loop.send('看看页面');

    expect(loop.getUiEvidence()).toMatchObject({ structuredPass: false, structuredFail: false });
    expect(loop.hasBrowserVerifyEvidence()).toBe(false);
  });

  it('非 Browser 子代理（无 display.browserVerify）不影响证据状态', async () => {
    const provider = new ScriptedProvider();
    provider.push(toolCallTurn('c1', 'agent'));
    provider.push([{ type: 'text_delta', text: 'done' }, { type: 'done', reason: 'stop' }]);

    const registry = new ToolRegistry();
    registry.register(
      new StubTool('agent', { ok: true, content: '调研完成', display: { subagentType: 'Explore' } }),
    );

    const loop = new TaskLoop({ provider, toolRegistry: registry, systemPrompt: 'x' });
    await loop.send('调研代码');

    expect(loop.getUiEvidence()).toMatchObject({ structuredPass: false, structuredFail: false });
  });
});
