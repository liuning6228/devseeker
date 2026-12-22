import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 说明：webview-ui 是独立包，自身 node_modules 里的 vitest 依赖不全（缺 `obug`，
    // 启动即 ERR_MODULE_NOT_FOUND）无法运行；其用例一并在这里跑。
    // 组件用例（.tsx）需 DOM，靠文件头 `// @vitest-environment jsdom` 单独切环境，
    // 其余用例仍是 node。
    include: [
      'tests/**/*.test.ts',
      'src/**/*.test.ts',
      'webview-ui/src/**/*.test.ts',
      'webview-ui/src/**/*.test.tsx',
    ],
    environment: 'node',
    testTimeout: 10_000,
    // better-sqlite3 为原生 C 模块，与 worker_threads 池在进程/线程退出时会触发
    // 原生段错误（0xC0000005 ACCESS_VIOLATION）。改用 forks 池（子进程隔离）
    // 是官方推荐的做法，可彻底消除该崩溃，并使 SQLite 相关用例稳定通过。
    pool: 'forks',
    // vscode 模块在单测中以 mock 替代
    alias: {
      vscode: new URL('./tests/__mocks__/vscode.ts', import.meta.url).pathname,
    },
  },
});
