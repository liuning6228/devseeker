// B8 · CDP 真机回归：navigate / console / snapshot ref / click / Target 域。
//
// 这条用例存在的唯一理由：v1.1.1 有三个"单测全绿、真机必挂"的阻断——
//   1. `Page.navigate` 发到 browser 级会话 → `-32601 'Page.navigate' wasn't found`；
//   2. `Log.enable` / `Runtime.enable` 同样发错会话 → `browser_console` 恒空；
//   3. 快照 ref 与点击坐标没打通 → 点不到目标元素。
// 假 spawn 的单测无法证伪这三条（假连接什么都不校验），只有真 Chrome 可以。
//
// 失败必须 `throw` 而不是 `skip`：探测不到浏览器就说明 CI 镜像变了，
// 那是需要修的事，不是可以静默跳过的噪声。CI 另用 `--forbid-pending` 兜底。
const assert = require('assert');
const vscode = require('vscode');

describe('DevSeeker e2e · real CDP browser round', function () {
  this.timeout(120_000);

  let res;

  before(async () => {
    res = await vscode.commands.executeCommand('devSeeker.__e2e.browserRound', {});
    assert.ok(res, 'browserRound 应返回结果（未返回说明 seam 未注册或命令抛错）');
  });

  it('probes Chrome successfully (capability notes empty)', () => {
    // capabilityNotes 非空 = Log/Runtime 域没订阅上，后面的 console 断言会假阴性
    assert.deepStrictEqual(
      res.capabilityNotes,
      [],
      `浏览器能力降级：${JSON.stringify(res.capabilityNotes)}`,
    );
  });

  it('navigates on the page session (v1.1.1 blocking #1)', () => {
    assert.strictEqual(res.navigated, true, 'Page.navigate 未返回 frameId');
    assert.ok(typeof res.frameId === 'string' && res.frameId.length > 0, 'frameId 应为非空字符串');
  });

  it('collects console errors from the page (v1.1.1 blocking #2)', () => {
    assert.ok(
      res.consoleErrors >= 1,
      `页面已调用 console.error，但采集到 ${res.consoleErrors} 条（Log/Runtime 未在 page 会话 enable）`,
    );
  });

  it('snapshots refs and clicks the first one (blocking #3 + B2 ref mapping)', () => {
    assert.ok(res.snapshotRefs >= 1, `快照应至少含 1 个可交互元素，实际 ${res.snapshotRefs}`);
    assert.ok(res.clickedRef, '应点击过快照中的首个 ref');
    assert.strictEqual(res.domChanged, true, '点击后页面 DOM 未发生变化（ref → 坐标 → 事件 链条断开）');
  });

  it('captures a non-empty screenshot', () => {
    assert.ok(res.screenshotBytes > 1000, `截图像节数异常：${res.screenshotBytes}`);
  });

  it('queries Target domain on the browser session (P1-1)', () => {
    assert.strictEqual(res.targetsOk, true, 'browser 级 Target.getTargets 未返回任何 target');
    assert.ok(res.targetCount >= 1);
  });
});
