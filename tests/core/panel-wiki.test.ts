/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * C · Repo Wiki 面板纯函数单测
 *
 * 只测 HTML 生成（不碰 vscode API）：nonce / CSP / 空态引导 / 结果横幅转义。
 * `openWikiPanel` 需要真 WebviewPanel，交给 e2e 与人工验证。
 */

import { describe, expect, it } from 'vitest';
import {
  buildWikiEmptyPanelHtml,
  buildWikiPanelHtml,
  type WikiPanelInput,
} from '../../src/webview/panels/wiki-panel.js';

function input(over: Partial<WikiPanelInput> = {}): WikiPanelInput {
  return {
    model: {
      generatedAt: 1_700_000_000_000,
      root: 'demo',
      modules: [
        {
          path: 'src/core',
          files: ['src/core/a.ts'],
          symbols: [{ name: 'foo', kind: 'function', file: 'src/core/a.ts', line: 3, heat: 7 }],
          upstream: [],
          downstream: [],
          heat: 7,
          filesTruncated: false,
          symbolsTruncated: false,
        },
      ],
      topSymbols: [{ name: 'foo', kind: 'function', file: 'src/core/a.ts', line: 3, heat: 7 }],
      stats: { files: 1, symbols: 1, modules: 1, truncated: false },
    },
    ageMs: 60_000,
    dirLabel: '.devseeker/knowledge/wiki',
    ...over,
  };
}

describe('buildWikiPanelHtml', () => {
  it('注入 nonce 与 cspSource，CSP 默认锁死网络', () => {
    const html = buildWikiPanelHtml(input(), 'NONCE123', 'vscode-resource://x');
    expect(html).toContain('nonce-NONCE123');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('vscode-resource://x');
    expect(html).toContain('<title>DevSeeker · Wiki</title>');
  });

  it('渲染模型内容与产物元信息', () => {
    const html = buildWikiPanelHtml(input(), 'n', 'csp');
    expect(html).toContain('src/core');
    expect(html).toContain('foo');
    expect(html).toContain('距上次生成 1 分钟前');
    expect(html).toContain('.devseeker/knowledge/wiki');
    expect(html).toContain('id="regen"');
  });

  it('结果横幅：成功/失败不同 pill，且消息被转义', () => {
    const ok = buildWikiPanelHtml(input(), 'n', 'csp', { ok: true, message: '已生成 1 个模块' });
    expect(ok).toContain('pill ok');
    expect(ok).toContain('完成');

    const bad = buildWikiPanelHtml(input(), 'n', 'csp', {
      ok: false,
      message: '生成失败：<script>x</script>',
    });
    expect(bad).toContain('pill warn');
    expect(bad).not.toContain('<script>x</script>');
    expect(bad).toContain('&lt;script&gt;x&lt;/script&gt;');
  });
});

describe('buildWikiEmptyPanelHtml', () => {
  it('未生成时给出"立即生成"与目录说明（不出现空白页）', () => {
    const html = buildWikiEmptyPanelHtml('n', 'csp');
    expect(html).toContain('仓库 Wiki 尚未生成');
    expect(html).toContain('id="regen"');
    expect(html).toContain('.devseeker/knowledge/wiki');
    expect(html).toContain('search_knowledge');
  });
});
