/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M6-4 白盒回归 · 纵深防御（CODE-REVIEW-0.9.9 D-12 / D-20 / D-21）
 *
 * - D-12：webview 入站消息零校验；diff 回滚 relPath 无工作区边界检查；
 * - D-20：Markdown `<img src>` 未过协议白名单（组件分支复用 isSafeHref，这里锁定白名单语义）；
 * - D-21：StreamController.resetAll 只清表，不释放 DOM 锚点 / pending / buffer 引用。
 *
 * D-13 / D-14（打包脚本）无运行时入口，由打包流程与脚本自检覆盖。
 */

import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { isInboundMessage, resolveInsideWorkspace } from '../../src/webview/inbound-guard.js';
import { isSafeHref } from '../../src/core/markdown/index.js';
import { StreamController } from '../../webview-ui/src/stream/StreamController.js';

const WS = path.resolve(process.platform === 'win32' ? 'C:\\ws\\proj' : '/ws/proj');

describe('D-12 · isInboundMessage', () => {
  it('仅接受带字符串 type 的对象', () => {
    expect(isInboundMessage({ type: 'ready' })).toBe(true);
    expect(isInboundMessage({ type: 1 })).toBe(false);
    expect(isInboundMessage({})).toBe(false);
    expect(isInboundMessage(null)).toBe(false);
    expect(isInboundMessage(undefined)).toBe(false);
    expect(isInboundMessage('ready')).toBe(false);
    expect(isInboundMessage([])).toBe(false);
  });
});

describe('D-12 · resolveInsideWorkspace', () => {
  it('工作区内相对路径 → 绝对路径', () => {
    expect(resolveInsideWorkspace(WS, 'src/a.ts')).toBe(path.join(WS, 'src', 'a.ts'));
    expect(resolveInsideWorkspace(WS, './src/../b.ts')).toBe(path.join(WS, 'b.ts'));
  });

  it('.. 逃逸被拒', () => {
    expect(resolveInsideWorkspace(WS, '../secret.txt')).toBeNull();
    expect(resolveInsideWorkspace(WS, 'src/../../x')).toBeNull();
    expect(resolveInsideWorkspace(WS, '..')).toBeNull();
  });

  it('工作区外绝对路径被拒；工作区内绝对路径放行', () => {
    const outside = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd';
    expect(resolveInsideWorkspace(WS, outside)).toBeNull();
    expect(resolveInsideWorkspace(WS, path.join(WS, 'a.ts'))).toBe(path.join(WS, 'a.ts'));
  });

  it.skipIf(process.platform !== 'win32')('跨盘符被拒', () => {
    expect(resolveInsideWorkspace(WS, 'D:\\other\\a.ts')).toBeNull();
  });

  it('前缀相同的兄弟目录不算工作区内', () => {
    expect(resolveInsideWorkspace(WS, `../${path.basename(WS)}-evil/a.ts`)).toBeNull();
  });

  it('工作区根本身、空串、非字符串、无工作区 → null', () => {
    expect(resolveInsideWorkspace(WS, '.')).toBeNull();
    expect(resolveInsideWorkspace(WS, '')).toBeNull();
    expect(resolveInsideWorkspace(WS, '   ')).toBeNull();
    expect(resolveInsideWorkspace(WS, 42)).toBeNull();
    expect(resolveInsideWorkspace(WS, undefined)).toBeNull();
    expect(resolveInsideWorkspace(undefined, 'a.ts')).toBeNull();
  });
});

describe('D-20 · 图片源协议白名单', () => {
  it('javascript:/data:/vbscript: 被拒，http(s) 放行', () => {
    expect(isSafeHref('javascript:alert(1)')).toBe(false);
    expect(isSafeHref('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(isSafeHref('vbscript:msgbox')).toBe(false);
    expect(isSafeHref('https://example.com/a.png')).toBe(true);
    expect(isSafeHref('http://example.com/a.png')).toBe(true);
  });
});

describe('D-21 · StreamController.resetAll 释放引用', () => {
  function fakeEl(): { attrs: Map<string, string>; removeAttribute(n: string): void } {
    const attrs = new Map<string, string>([['data-stream-active', 'true']]);
    return { attrs, removeAttribute: (n: string) => void attrs.delete(n) };
  }

  it('清空会话前摘除 active 标记、DOM 锚点、pending 与 buffer', () => {
    const sc = new StreamController();
    sc.register('s1');
    sc.register('s2');
    sc.append('s1', 'pending-1'); // el 未挂载 → 进 pending
    const el = fakeEl();
    sc.ref('s2')(el as unknown as HTMLElement);

    // 捕获会话对象，验证 reset 后不再持有引用
    const sessions = (sc as unknown as { sessions: Map<string, { el: unknown; pendingChunks: string[]; buffer: string }> })
      .sessions;
    const s1 = sessions.get('s1')!;
    const s2 = sessions.get('s2')!;

    sc.resetAll();

    expect(sc.activeCount).toBe(0);
    expect(el.attrs.has('data-stream-active')).toBe(false);
    expect(s2.el).toBeNull();
    expect(s1.pendingChunks).toEqual([]);
    expect(s1.buffer).toBe('');
  });

  it('finishAll 收敛全部未闭合会话并返回各自文本', () => {
    const sc = new StreamController();
    sc.register('a');
    sc.register('b');
    sc.append('a', 'hello');
    sc.append('b', 'world');
    const out = sc.finishAll();
    expect(Object.fromEntries(out)).toEqual({ a: 'hello', b: 'world' });
    expect(sc.activeCount).toBe(0);
  });
});
