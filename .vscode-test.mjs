// M7-3 · 扩展宿主 e2e 配置（@vscode/test-cli）
// 由 `npm run test:e2e`（即 `vscode-test`）驱动；CI 在 ubuntu+xvfb / windows 上跑。
// files 用 CJS 版 mocha，测试文件在 test/e2e/**/*.test.js（运行在扩展宿主内，可直接 require('vscode')）。
import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  files: 'test/e2e/**/*.test.js',
  // ui 必须显式写 bdd：@vscode/test-cli 的 runner 默认 `ui: 'tdd'`
  //（`out/runner.cjs:14` 硬编码），而 tdd 只注入 suite/test，不注入 describe/it——
  // 于是所有 e2e 文件在加载阶段就 `ReferenceError: describe is not defined`，
  // 一条用例也不会执行。此处的 mochaOpts 在 runner 里是后展开的，可覆盖它。
  mocha: { ui: 'bdd', timeout: 120_000 },
  // 独立 user-data 目录，避免污染开发态、并保证 checkpoint/sqlite 用例隔离
  launchArgs: ['--disable-gpu'],
});
