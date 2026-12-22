/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect } from 'vitest';
import {
  resolveOsSandboxBackend,
  buildOsSandboxSpawn,
  buildOsSandboxSpawnForOptions,
  OsSandboxUnavailableError,
} from '../../src/core/tools/os-sandbox.js';

describe('os-sandbox · backend resolution', () => {
  it('off 永远返回 none（即使存在后端）', () => {
    expect(resolveOsSandboxBackend({ mode: 'off', commandExists: () => true }, 'linux')).toBe('none');
    expect(resolveOsSandboxBackend({ mode: 'off', commandExists: () => true }, 'darwin')).toBe('none');
  });

  it('linux 检测 bwrap / darwin 检测 sandbox-exec / 其他平台 none', () => {
    expect(resolveOsSandboxBackend({ mode: 'auto', commandExists: (c) => c === 'bwrap' }, 'linux')).toBe('bwrap');
    expect(resolveOsSandboxBackend({ mode: 'auto', commandExists: () => false }, 'linux')).toBe('none');
    expect(resolveOsSandboxBackend({ mode: 'auto', commandExists: (c) => c === 'sandbox-exec' }, 'darwin')).toBe('sandbox-exec');
    expect(resolveOsSandboxBackend({ mode: 'auto', commandExists: () => true }, 'win32')).toBe('none');
  });

  it('enforce 且无后端 → 抛 OsSandboxUnavailableError；auto 无后端 → undefined', () => {
    const base = { shell: '/bin/sh', shellArgs: ['-c', 'echo hi'], cwd: '/ws', workspaceRoot: '/ws' };
    expect(buildOsSandboxSpawnForOptions({
      options: { mode: 'auto', commandExists: () => false },
      ...base,
      platformOverride: 'linux',
    })).toBeUndefined();
    expect(() => buildOsSandboxSpawnForOptions({
      options: { mode: 'enforce', commandExists: () => false },
      ...base,
      platformOverride: 'linux',
    })).toThrow(OsSandboxUnavailableError);
  });
});

describe('os-sandbox · spawn spec', () => {
  it('bwrap：根只读 + 工作区/tmp 可写 + 默认禁网 + 保留 shell 参数', () => {
    const spec = buildOsSandboxSpawn({
      backend: 'bwrap',
      shell: '/bin/bash',
      shellArgs: ['-c', 'echo hi'],
      cwd: '/ws/sub',
      workspaceRoot: '/ws',
    });
    expect(spec.file).toBe('bwrap');
    expect(spec.args).toEqual(expect.arrayContaining([
      '--ro-bind', '/', '/',
      '--bind', '/ws', '/ws',
      '--tmpfs', '/tmp',
      '--unshare-pid',
      '--unshare-ipc',
      '--chdir', '/ws/sub',
      '--unshare-net',
      '--',
      '/bin/bash', '-c', 'echo hi',
    ]));
  });

  it('sanitizeSandboxEnv 移除常见凭据环境变量', async () => {
    const { sanitizeSandboxEnv } = await import('../../src/core/tools/os-sandbox.js');
    const clean = sanitizeSandboxEnv({
      PATH: '/bin',
      DEEPSEEK_API_KEY: 'secret',
      GITHUB_TOKEN: 'ghp_x',
      HOME: '/home/u',
      DB_PASSWORD: 'pw',
    });
    expect(clean).toEqual({ PATH: '/bin', HOME: '/home/u' });
  });

  it('bwrap：allowNetwork=true 时移除 --unshare-net', () => {
    const spec = buildOsSandboxSpawn({
      backend: 'bwrap',
      shell: '/bin/sh',
      shellArgs: ['-c', 'curl x'],
      cwd: '/ws',
      workspaceRoot: '/ws',
      allowNetwork: true,
    });
    expect(spec.args).not.toContain('--unshare-net');
  });

  it('sandbox-exec：profile 允许工作区写 + 默认禁网，路径做引号转义', () => {
    const spec = buildOsSandboxSpawn({
      backend: 'sandbox-exec',
      shell: '/bin/zsh',
      shellArgs: ['-c', 'echo hi'],
      cwd: '/ws/a "b"',
      workspaceRoot: '/ws/a "b"',
    });
    expect(spec.file).toBe('sandbox-exec');
    expect(spec.args[0]).toBe('-p');
    const profile = spec.args[1]!;
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(allow file-write*');
    expect(profile).toContain('/ws/a \\"b\\"');
    expect(profile).toContain('(deny network*)');
    expect(spec.args.slice(2)).toEqual(['/bin/zsh', '-c', 'echo hi']);

    const net = buildOsSandboxSpawn({
      backend: 'sandbox-exec',
      shell: '/bin/zsh',
      shellArgs: ['-c', 'x'],
      cwd: '/ws',
      workspaceRoot: '/ws',
      allowNetwork: true,
    });
    expect(net.args[1]!).not.toContain('(deny network*)');
  });
});
