// M7-3 · 扩展宿主 e2e 配置（@vscode/test-cli）
// 由 `npm run test:e2e`（即 `vscode-test`）驱动；CI 在 ubuntu+xvfb / windows 上跑。
// files 用 CJS 版 mocha，测试文件在 test/e2e/**/*.test.js（运行在扩展宿主内，可直接 require('vscode')）。
import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  files: 'test/e2e/**/*.test.js',
  // 真实扩展宿主启动偏慢，给足超时
  mocha: { timeout: 120_000 },
  // 独立 user-data 目录，避免污染开发态、并保证 checkpoint/sqlite 用例隔离
  launchArgs: ['--disable-gpu'],
});
