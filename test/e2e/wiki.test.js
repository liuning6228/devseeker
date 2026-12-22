/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 方案 C · Repo Wiki 真机链路（扩展宿主内）。
 *
 * 通过 `devSeeker.__e2e.wikiGenerate`（仅 `ExtensionMode.Test` 注册，见
 * `src/test-seams/e2e-seams.ts`）在**临时工作区**里跑真 SQLite 图索引 →
 * build → render → 落盘 → 增量，断言：
 *   - `files > 0`（方案 §C.4 的 e2e 验收口径）；
 *   - 模块数与文件数一致（一个模块目录一页）；
 *   - **第二次同输入 `written === 0`**（增量不是"每次都重写"）。
 *
 * 不测面板渲染：Webview 内容没有可断言的公开 API（与 completion 用例同一取舍）。
 */

const assert = require('node:assert');
const vscode = require('vscode');

describe('E2E · Repo Wiki（seam）', () => {
  it('wikiGenerate：有产物且增量正确', async () => {
    const res = await vscode.commands.executeCommand('devSeeker.__e2e.wikiGenerate');

    assert.ok(res, 'wikiGenerate 应返回结果');
    assert.ok(res.files > 0, `期望收录文件 > 0，实际 ${res.files}`);
    assert.strictEqual(res.modules, 3, `期望 3 个模块页，实际 ${res.modules}`);
    assert.strictEqual(res.written, res.modules, '首次生成应写出每一个模块页');
    assert.strictEqual(res.secondWritten, 0, '同输入第二次生成不应再写模块页');
  });
});
