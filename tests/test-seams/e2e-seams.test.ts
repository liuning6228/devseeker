/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * e2e seam 的挂载纪律单测。
 *
 * 这些断言守的是「seam 不许泄漏到生产」：门控一旦被放宽成配置开关或
 * `mode !== Production`，生产环境就多出可编程入口。用例本身不驱动真机，
 * 真机行为由 `test/e2e/*.test.js` 在扩展宿主内验证。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  E2E_COMMAND,
  registerE2eSeams,
  shouldRegisterE2eSeams,
} from '../../src/test-seams/e2e-seams.js';

vi.mock('vscode', async () => await import('../__mocks__/vscode.ts'));

import * as vscode from 'vscode';

const mock = vscode as unknown as {
  ExtensionMode: { Production: number; Development: number; Test: number };
  __getRegisteredCommands(): string[];
  __resetRegisteredCommands(): void;
};

beforeEach(() => {
  mock.__resetRegisteredCommands();
});

describe('shouldRegisterE2eSeams', () => {
  it('只在 ExtensionMode.Test 下为 true', () => {
    expect(shouldRegisterE2eSeams(mock.ExtensionMode.Test as never)).toBe(true);
  });

  it('Production / Development 都为 false', () => {
    expect(shouldRegisterE2eSeams(mock.ExtensionMode.Production as never)).toBe(false);
    expect(shouldRegisterE2eSeams(mock.ExtensionMode.Development as never)).toBe(false);
  });
});

describe('registerE2eSeams', () => {
  it('注册五条 seam 命令，命令名都带 __e2e 前缀', () => {
    const d = registerE2eSeams({} as never);
    const ids = mock.__getRegisteredCommands();
    expect(ids).toEqual([
      E2E_COMMAND.echoRound,
      E2E_COMMAND.checkpointRound,
      E2E_COMMAND.browserRound,
      E2E_COMMAND.completionProbe,
      E2E_COMMAND.wikiGenerate,
    ]);
    for (const id of ids) expect(id.startsWith('devSeeker.__e2e.')).toBe(true);
    d.dispose();
  });

  it('dispose 后命令全部注销（扩展重载不残留旧 handler）', () => {
    const d = registerE2eSeams({} as never);
    expect(mock.__getRegisteredCommands()).toHaveLength(5);
    d.dispose();
    expect(mock.__getRegisteredCommands()).toHaveLength(0);
  });

  it('重复 dispose 不抛错', () => {
    const d = registerE2eSeams({} as never);
    d.dispose();
    expect(() => d.dispose()).not.toThrow();
  });
});
