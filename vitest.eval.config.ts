import { defineConfig } from 'vitest/config';

/**
 * WP-01 · 真实模型评测专用配置。
 * 与默认 `npm test` 分开：真实评测需要 API Key 且耗时长，不进入日常单测池。
 */
export default defineConfig({
  test: {
    include: ['evals/**/*.spec.ts'],
    environment: 'node',
    testTimeout: 600_000,
    hookTimeout: 120_000,
    pool: 'forks',
    alias: {
      vscode: new URL('./tests/__mocks__/vscode.ts', import.meta.url).pathname,
    },
  },
});
