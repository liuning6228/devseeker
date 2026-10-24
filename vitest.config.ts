import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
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
