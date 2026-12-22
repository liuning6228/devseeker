// M7-3 · e2e smoke ②③：脚本化 provider 一轮工具 + checkpoint 落盘回滚。
//
// 两条用例都通过 `ExtensionMode.Test` 才注册的 seam（`src/test-seams/e2e-seams.ts`）
// 驱动**生产同一套代码路径**：
//   - `devSeeker.__e2e.echoRound`：真 `TaskLoop` + 脚本化 provider + 只读探针工具，
//     断言 `task_end` 以 `stop` 结束且工具真的执行过；
//   - `devSeeker.__e2e.checkpointRound`：真 `SqliteCheckpointStore`，写文件 → 落盘 →
//     改文件 → revert → 读回，断言内容回到写前。
// CI 用 `--forbid-pending` 兜底：任何人把这两条退回 `this.skip()`，流水线立即红。
const assert = require('assert');
const vscode = require('vscode');

describe('DevSeeker e2e · scripted provider round (smoke②)', function () {
  this.timeout(120_000);

  it('echo provider drives one tool round to task_end', async () => {
    const res = await vscode.commands.executeCommand('devSeeker.__e2e.echoRound');
    assert.ok(res, 'echoRound 应返回结果');
    assert.strictEqual(res.taskEnded, true, `task_end 应为 stop，实际 ${res.turnEndReason}`);
    assert.ok(res.toolCalls >= 1, `e2e_echo 应至少执行 1 次，实际 ${res.toolCalls}`);
    assert.strictEqual(res.echo, 'pong', '工具回显内容应进入消息历史');
  });
});

describe('DevSeeker e2e · checkpoint persist & rollback (smoke③)', function () {
  this.timeout(120_000);

  it('write persists a checkpoint and revert restores prior content', async () => {
    const res = await vscode.commands.executeCommand('devSeeker.__e2e.checkpointRound');
    assert.ok(res, 'checkpointRound 应返回结果');
    assert.strictEqual(res.restored, true, '回滚后文件内容应回到 checkpoint 时刻');
    assert.strictEqual(res.after, res.before);
    assert.ok(res.filesApplied >= 1, `应至少恢复 1 个文件，实际 ${res.filesApplied}`);
  });
});
