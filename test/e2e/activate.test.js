// M7-3 · e2e smoke ①：扩展能激活，公共命令注册齐全，openPanel 能拉起 webview 面板。
// 运行在真实扩展宿主内（@vscode/test-cli），因此可直接 require('vscode')。
const assert = require('assert');
const vscode = require('vscode');

const EXT_ID = 'devseeker.devseeker';

describe('DevSeeker e2e · activate & public surface', function () {
  this.timeout(120_000);

  /** 等待扩展被 onStartupFinished 激活（最多 30s） */
  async function getActivatedExtension() {
    const ext = vscode.extensions.getExtension(EXT_ID);
    assert.ok(ext, `扩展 ${EXT_ID} 应已安装`);
    if (!ext.isActive) {
      await ext.activate();
    }
    return ext;
  }

  it('activates without throwing', async () => {
    const ext = await getActivatedExtension();
    assert.strictEqual(ext.isActive, true, '扩展激活后 isActive 应为 true');
  });

  it('registers the core public commands', async () => {
    await getActivatedExtension();
    const commands = await vscode.commands.getCommands(true);
    for (const cmd of [
      'devSeeker.openPanel',
      'devSeeker.showMetrics',
      'devSeeker.revertCheckpoint',
    ]) {
      assert.ok(commands.includes(cmd), `应注册命令 ${cmd}`);
    }
  });

  it('openPanel reveals a DevSeeker webview-backed editor', async () => {
    await getActivatedExtension();
    await vscode.commands.executeCommand('devSeeker.openPanel');
    // 面板以 WebviewPanel / WebviewView 呈现；断言存在带 DevSeeker 标题的 webview 视图
    const visible = await waitForWebviewPanel(/DevSeeker|devseeker/i, 15_000);
    assert.ok(visible, 'openPanel 应打开一个 DevSeeker webview 面板');
  });
});

/** 轮询等待匹配的 webview 面板出现（不依赖内部 API，仅走 VS Code 公共视图状态） */
async function waitForWebviewPanel(titleRe, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tabs = await vscode.window.tabGroups.all.flatMap((g) => g.tabs);
      const hit = tabs.some((t) => {
        const label = typeof t.label === 'string' ? t.label : '';
        const input = t.input;
        const isWebview =
          (input && input.viewType && /webview/i.test(input.viewType)) ||
          /devseeker/i.test(label);
        return isWebview && (titleRe.test(label) || /devseeker/i.test(String(input?.viewType || '')));
      });
      if (hit) return true;
    } catch {
      /* tabGroups 在某些宿主版本可能不可用，继续轮询 */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
