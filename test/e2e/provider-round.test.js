// M7-3 · e2e smoke ②③：脚本化 provider 一轮工具 + checkpoint 落盘回滚。
//
// 诚实标注：这两条需要扩展暴露一个"测试接缝"（test seam）才能在真实宿主里驱动，
// 当前 `activate()` 返回 void、面板/任务循环无对外可编程入口，故先 this.skip()，
// 绝不用假断言换取"绿色"。待补的接缝（后续里程碑，需 e2e 环境联调）：
//   - 注册隐藏命令 `devSeeker.__e2e.echoRound`：注入一个本地 echo provider（复用
//     ScriptedProvider 形状的 StreamEvent 序列）跑完一轮工具，回传 `{ taskEnded: boolean }`；
//     smoke② 断言 taskEnded===true。
//   - 注册隐藏命令 `devSeeker.__e2e.checkpointRound`：在临时 workspace 写一个文件 →
//     触发 checkpoint 落盘 → 调 `devSeeker.revertCheckpoint` → 断言文件回到写前状态；
//     smoke③ 断言回滚后内容一致。
// 补齐接缝后，把下面两个 `it` 换成 executeCommand 驱动即可（CI 里随 smoke① 一起绿）。
const assert = require('assert');
const vscode = require('vscode');

describe('DevSeeker e2e · scripted provider round (smoke②)', function () {
  this.timeout(120_000);

  it('echo provider drives one tool round to task_end', async () => {
    // TODO(M7-3 seam): 依赖 devSeeker.__e2e.echoRound（见文件头）。未就绪前跳过，避免假绿。
    this.skip();
    const res = await vscode.commands.executeCommand('devSeeker.__e2e.echoRound');
    assert.strictEqual(res.taskEnded, true);
  });
});

describe('DevSeeker e2e · checkpoint persist & rollback (smoke③)', function () {
  this.timeout(120_000);

  it('write persists a checkpoint and revert restores prior content', async () => {
    // TODO(M7-3 seam): 依赖 devSeeker.__e2e.checkpointRound（见文件头）。未就绪前跳过，避免假绿。
    this.skip();
    const res = await vscode.commands.executeCommand('devSeeker.__e2e.checkpointRound');
    assert.strictEqual(res.restored, true);
  });
});
