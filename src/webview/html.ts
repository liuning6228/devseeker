/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * Webview HTML 生成器
 *
 * 加载 Vite 构建产物（out/webview/main.js + main.css）
 * CSP 关键约束（DESIGN §M11）：
 * - default-src 'none'
 * - script-src 仅允许 nonce + webview 源
 * - style-src 允许 nonce + 'unsafe-inline'（Vite 注入的 inline style） + webview 源
 * - img-src 允许 webview 资源 + data:（头像 / 图标）
 * - 不允许 eval / inline script（除 nonce 标记）
 */

import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';

export function genNonce(): string {
  return randomBytes(16).toString('base64');
}

export function getWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  nonce: string,
): string {
  const jsUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'out', 'webview', 'main.js'),
  );
  const cssUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'out', 'webview', 'main.css'),
  );
  const cspSource = webview.cspSource;
  // W-UI2 · 破缓存：用 mtime 做指纹，避免 VSCode webview 缓存旧 bundle
  //   （不用进程启动时间，避免开发期 reload window 后没换成新 bundle）
  let assetVer = Date.now().toString(36);
  try {
    const fs = require('node:fs') as typeof import('node:fs');
    const jsPath = vscode.Uri.joinPath(extensionUri, 'out', 'webview', 'main.js').fsPath;
    assetVer = fs.statSync(jsPath).mtimeMs.toString(36);
  } catch {
    /* ignore, fallback 到进程启动时间戳 */
  }
  const jsUrl = `${jsUri.toString()}?v=${assetVer}`;
  const cssUrl = `${cssUri.toString()}?v=${assetVer}`;

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="
    default-src 'none';
    img-src ${cspSource} https: data:;
    style-src ${cspSource} 'unsafe-inline';
    script-src 'nonce-${nonce}' ${cspSource};
    font-src ${cspSource};
    connect-src 'none';
  " />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>DevSeeker</title>
  <link rel="stylesheet" href="${cssUrl}" />
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}">
    // v2.3.4 · 注销残留 Service Worker 的时机改到“页面加载完成之后”。
    //
    // 旧实现是文档一开始就 getRegistrations() + unregister()，
    // 而 VS Code 的 webview 正是靠它自己的 SW 去服务 vscode-webview:// 下的
    // main.js / main.css。启动瞬间就注销会与这次加载的注册竞争，
    // 在部分 VS Code 版本上直接报：
    //   Could not register service worker: InvalidStateError:
    //   Failed to register a ServiceWorker: The document is in an invalid state.
    //
    // 现在只在 load 完 5s 后清一次（仅清理，不重载）：本次加载不受影响，
    // 若上次真的残留了坏 SW，下次打开就是干净的。
    window.addEventListener('load', function() {
      setTimeout(function() {
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.getRegistrations().then(function(regs) {
            for (var i = 0; i < regs.length; i++) { regs[i].unregister(); }
          }).catch(function() {});
        }
      }, 5000);
    });
  </script>
  <script type="module" nonce="${nonce}" src="${jsUrl}"></script>
</body>
</html>`;
}
