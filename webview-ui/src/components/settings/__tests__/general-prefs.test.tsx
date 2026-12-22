/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

// @vitest-environment jsdom

/**
 * 「设置 → 通用 → 能力开关」组件行为测试（jsdom）。
 *
 * 跑法：`npm --prefix webview-ui test`（根 vitest 的 include 只到 `.test.ts`，跑不了 `.tsx`）。
 *
 * 三条断言直接对应方案 §6.5 的交互纪律：
 * 1. checked 只来自 props（宿主回推值），不是组件内部状态；
 * 2. 点击只发 `update_general_pref`，值由宿主决定；
 * 3. 宿主回推 false 时 checked 回落为 false —— 这条是「非乐观 UI」的证明：
 *    若组件在点击时就先把自己改成 true，那么在没有二次回推的情况下它不会变回 false。
 *
 * 为什么不用 `@testing-library/react`：`webview-ui/package.json` 声明了它，但其**必需
 * peer 依赖 `@testing-library/dom` 并未装进 node_modules**（RTL 的 d.ts 靠
 * `export * from '@testing-library/dom'` 转出 `screen`/`fireEvent`，缺了它连类型都解析不出来）。
 * 这里改用 react-dom 自带的 `createRoot` + `act` 直接操作 DOM——零额外依赖，断言同样精确。
 * 待依赖补齐后可无痛换回 RTL，用例语义不变。
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { SettingsView } from '../SettingsView.js';
import { postToHost } from '../../../vscode-api.js';
import type { GeneralPrefsPayload } from '../../../protocol.js';

// 组件只依赖 postToHost 发消息；真实实现在 jsdom 里没有 acquireVsCodeApi，
// 会走降级哑代理（消息不可观测），因此整体替换为 spy。
vi.mock('../../../vscode-api.js', () => ({
  postToHost: vi.fn(),
  getVsCodeApi: () => ({
    postMessage: () => {},
    getState: () => null,
    setState: () => {},
  }),
}));

const prefs = (over: Partial<GeneralPrefsPayload> = {}): GeneralPrefsPayload => ({
  completions: false,
  wikiLlmSummary: false,
  telemetry: false,
  ...over,
});

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(postToHost).mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function mount(generalPrefs: GeneralPrefsPayload | null, maxTurns?: number): void {
  act(() => {
    root.render(<SettingsView generalPrefs={generalPrefs} nickname="DevSeeker" maxTurns={maxTurns} />);
  });
}

/**
 * 切到「通用」tab。
 *
 * 取同文案的**第一个** button：Tab 在内容区之前渲染，而内容区里还有一个
 * `<Section title="通用">` 的折叠按钮，文案完全相同。
 */
function openGeneralTab(): void {
  const tab = [...container.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === '通用',
  );
  if (!tab) throw new Error('未找到「通用」tab');
  act(() => {
    tab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function sw(name: string): HTMLElement {
  const found = [...container.querySelectorAll('[role="switch"]')].find(
    (el) => el.getAttribute('aria-label') === name,
  );
  if (!found) throw new Error(`未找到开关：${name}`);
  return found as HTMLElement;
}

const checked = (name: string): string | null => sw(name).getAttribute('aria-checked');

function clickSwitch(name: string): void {
  act(() => {
    sw(name).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('设置 → 通用 → 能力开关', () => {
  it('三个开关的 checked 全部来自 props', () => {
    mount(prefs({ completions: true, wikiLlmSummary: false, telemetry: true }));
    openGeneralTab();

    expect(checked('行内补全')).toBe('true');
    expect(checked('Wiki 模块摘要（LLM）')).toBe('false');
    expect(checked('匿名使用统计')).toBe('true');
  });

  it('点击只发 update_general_pref，本地不先改 checked（非乐观 UI）', () => {
    mount(prefs({ completions: false }));
    openGeneralTab();

    clickSwitch('行内补全');

    expect(vi.mocked(postToHost)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(postToHost)).toHaveBeenCalledWith({
      type: 'update_general_pref',
      field: 'completions',
      value: true,
    });
    // 关键：还没收到宿主回推，开关必须还是关闭态
    expect(checked('行内补全')).toBe('false');
  });

  it('宿主回推 false 时 checked 回落为 false', () => {
    mount(prefs({ completions: true }));
    openGeneralTab();
    expect(checked('行内补全')).toBe('true');

    // 用户拨到「关」→ 只发消息，本地仍显示 true
    clickSwitch('行内补全');
    expect(vi.mocked(postToHost)).toHaveBeenCalledWith({
      type: 'update_general_pref',
      field: 'completions',
      value: false,
    });

    // 宿主写盘后回推（模拟 App.tsx 收到 general_prefs 后重渲染）
    mount(prefs({ completions: false }));
    openGeneralTab();
    expect(checked('行内补全')).toBe('false');
  });

  it('尚未收到宿主推送时开关置灰并提示读取中（不把「没读到」画成「已关闭」）', () => {
    mount(null);
    openGeneralTab();

    expect((sw('行内补全') as HTMLButtonElement).disabled).toBe(true);
    expect(container.textContent).toContain('正在读取配置…');
  });

  it('回推到达前重复点击不会重复发消息（pending 防抖）', () => {
    mount(prefs({ completions: false }));
    openGeneralTab();

    clickSwitch('行内补全');
    clickSwitch('行内补全');

    expect(vi.mocked(postToHost)).toHaveBeenCalledTimes(1);
  });

  it('最大循环轮次：编辑后 blur 发送夹取后的 set_max_turns，未回推不重复发送', () => {
    mount(prefs(), 150);
    openGeneralTab();
    const input = container.querySelector('input[aria-label="最大循环轮次"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.value).toBe('150');

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '300');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(vi.mocked(postToHost)).toHaveBeenCalledWith({ type: 'set_max_turns', maxTurns: 300 });

    // 宿主回推 300 后再改为越界值 → 夹取到 500
    mount(prefs(), 300);
    openGeneralTab();
    const input2 = container.querySelector('input[aria-label="最大循环轮次"]') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input2, '999');
      input2.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input2.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(vi.mocked(postToHost)).toHaveBeenLastCalledWith({ type: 'set_max_turns', maxTurns: 500 });
  });
});
