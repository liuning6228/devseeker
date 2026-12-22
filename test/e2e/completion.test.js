/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 方案 A · 行内补全真机链路（扩展宿主内）。
 *
 * 通过 `devSeeker.__e2e.completionProbe`（仅 `ExtensionMode.Test` 注册，见
 * `src/test-seams/e2e-seams.ts`）用固定脚本 provider 驱动一次完整引擎调用：
 * 文本 → 缓存 → 取消不计费。**不测灰影渲染**：VS Code 没有可断言的公开 API。
 */

const assert = require('node:assert');
const vscode = require('vscode');

describe('E2E · 行内补全引擎（seam）', () => {
  it('completionProbe：文本正确 + 缓存命中 + 取消零计费', async () => {
    const res = await vscode.commands.executeCommand(
      'devSeeker.__e2e.completionProbe',
      'console.log(42)',
    );

    assert.ok(res, 'completionProbe 应返回结果');
    // 引擎把脚本 provider 的输出原样交付
    assert.strictEqual(res.text, 'console.log(42)');
    // 两次同前缀调用只发一次请求（第二次命中 LRU）
    assert.strictEqual(res.requests, 1, `期望 1 次请求，实际 ${res.requests}`);
    assert.strictEqual(res.recorded, 1, `期望 1 条计费，实际 ${res.recorded}`);
    assert.strictEqual(res.cacheHit, true, '第二次调用应命中缓存');
    // 预取消的 token 不改动请求数/计费数
    assert.strictEqual(res.cancelSilent, true, '取消后不应再发请求或计费');
  });

  it('completionProbe 透传自定义脚本文本', async () => {
    const res = await vscode.commands.executeCommand(
      'devSeeker.__e2e.completionProbe',
      'return 0;',
    );
    assert.strictEqual(res.text, 'return 0;');
  });
});
