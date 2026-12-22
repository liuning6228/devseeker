import { defineConfig } from 'vitest/config';

/**
 * M7-A · 基准专用配置
 *
 * 与 vitest.config.ts 分离的理由：
 * - 基准不是断言模型行为的单测，不能混进 `npm test` 的 200+ 用例池（跑批口径不同）；
 * - 基准需要 `bench/out` 落盘权限与更长的 timeout；
 * - pool 同样必须为 forks（better-sqlite3 原生模块约束，见 vitest.config.ts 注释）。
 */
export default defineConfig({
  test: {
    include: ['bench/**/*.spec.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 30_000,
    pool: 'forks',
    alias: {
      vscode: new URL('./tests/__mocks__/vscode.ts', import.meta.url).pathname,
    },
  },
});
