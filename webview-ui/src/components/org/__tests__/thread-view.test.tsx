// @vitest-environment jsdom
/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * ThreadView 交互回归（v2.3.14 评审要求的最小失败模式集）
 *
 * 覆盖三条曾真实踩过的坑：
 * - 切线程时 @ 补全不收起 → 新线程按 Enter 会凭空插入成员名
 * - 中文输入法组字时 Enter 被补全分支吃掉 → 丢字 / 误插入
 * - agent-agent 会话应渲染 disabled 输入框（看得见但不可用）
 *
 * 不用 `@testing-library/react`：它的 peer `@testing-library/dom` 没装，
 * `screen`/`fireEvent` 连类型都解析不出来（同 general-prefs.test.tsx 的说明）。
 * 这里用 react-dom 的 createRoot + act 直接操作 DOM。
 */

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadView } from '../ThreadView.js';
import type { ThreadMessagePayload } from '../../../protocol.js';

const MESSAGES: readonly ThreadMessagePayload[] = [];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function setValue(ta: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(ta, value);
  act(() => {
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function renderView(props: React.ComponentProps<typeof ThreadView>): void {
  act(() => {
    root.render(<ThreadView {...props} />);
  });
}

describe('ThreadView · @ 补全', () => {
  it('输入 @ 出现候选，点击候选插入 `@名字 `', () => {
    const onSend = vi.fn();
    renderView({
      title: '我 ↔ Agent-1',
      kind: 'user-agent',
      messages: MESSAGES,
      onSend,
      mentionCandidates: ['Agent-1', 'Agent-2'],
    });

    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    setValue(ta, '@Ag');
    expect(container.querySelector('[role="listbox"]')).toBeTruthy();

    const option = Array.from(container.querySelectorAll('[role="option"]'))
      .find((el) => (el.textContent ?? '').includes('@Agent-1')) as HTMLElement;
    expect(option).toBeTruthy();
    act(() => {
      option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(ta.value).toBe('@Agent-1 ');
  });

  it('切线程（title 变化）时补全列表收起，而不是挂到新线程上', () => {
    renderView({
      title: '我 ↔ Agent-1',
      threadKey: 'dm--user--agent-1',
      kind: 'user-agent',
      messages: MESSAGES,
      onSend: vi.fn(),
      mentionCandidates: ['Agent-1'],
    });
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    setValue(ta, '@');
    expect(container.querySelector('[role="listbox"]')).toBeTruthy();

    renderView({
      title: '我 ↔ Agent-2',
      threadKey: 'dm--user--agent-2',
      kind: 'user-agent',
      messages: MESSAGES,
      onSend: vi.fn(),
      mentionCandidates: ['Agent-2'],
    });
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  });

  it('IME 组字时按 Enter 不发送、不插入成员', () => {
    const onSend = vi.fn();
    renderView({
      title: '我 ↔ Agent-1',
      kind: 'user-agent',
      messages: MESSAGES,
      onSend,
      mentionCandidates: ['Agent-1'],
    });
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    setValue(ta, '@');

    act(() => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(ta.value).toBe('@');
  });
});

describe('ThreadView · 只读会话', () => {
  it('agent-agent 且 readOnlyInput → 渲染 disabled 输入框且没有发送按钮', () => {
    renderView({
      title: 'Agent-1 ↔ Agent-2',
      kind: 'agent-agent',
      messages: MESSAGES,
      readOnlyInput: true,
    });
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.disabled).toBe(true);
    expect(container.textContent).not.toContain('发送');
  });
});
