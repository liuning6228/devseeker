/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { evaluateVerifyScope, partitionVerifyFiles } from '../../src/core/collab/verification.js';

describe('evaluateVerifyScope（v3.9.3）', () => {
  it('成员 scope 内全部通过', () => {
    const r = evaluateVerifyScope({
      changedFiles: ['src/core/a.ts', './src/core/b.ts'],
      allowedScope: ['src/core'],
    });
    expect(r.scopeOk).toBe(true);
    expect(r.outOfScope).toEqual([]);
  });

  it('越界文件默认失败并列出', () => {
    const r = evaluateVerifyScope({
      changedFiles: ['src/a.ts', 'modules/devseeker/package.json'],
      allowedScope: ['src'],
    });
    expect(r.scopeOk).toBe(false);
    expect(r.outOfScope).toEqual(['modules/devseeker/package.json']);
  });

  it('Leader 代改路径可豁免其余越界文件', () => {
    const r = evaluateVerifyScope({
      changedFiles: ['src/a.ts', 'modules/devseeker/package.json', 'tsconfig.json'],
      allowedScope: ['src'],
      leaderOwnedPaths: ['./modules/devseeker/package.json', 'tsconfig.json'],
    });
    expect(r.scopeOk).toBe(true);
    expect(r.exempted.sort()).toEqual(['modules/devseeker/package.json', 'tsconfig.json']);
  });

  it('v3.9.4 · 工作区外文件需 Leader 显式认领，未认领则 scope 失败', () => {
    const denied = evaluateVerifyScope({
      changedFiles: ['src/a.ts', '../../../../tmp/preflight.ts', '/tmp/out.log'],
      allowedScope: ['src'],
      leaderOwnedPaths: ['../../../../tmp/preflight.ts'],
    });
    expect(denied.scopeOk).toBe(false);
    expect(denied.externalFiles).toEqual(['../../../../tmp/preflight.ts', '/tmp/out.log']);
    expect(denied.externalUnapproved).toEqual(['/tmp/out.log']);
    expect(denied.exempted).toEqual(['../../../../tmp/preflight.ts']);

    const allowed = evaluateVerifyScope({
      changedFiles: ['src/a.ts', '../../../../tmp/preflight.ts', '/tmp/out.log'],
      allowedScope: ['src'],
      leaderOwnedPaths: ['../../../../tmp/preflight.ts', '/tmp/out.log'],
    });
    expect(allowed.scopeOk).toBe(true);
    expect(allowed.externalUnapproved).toEqual([]);
    expect(allowed.externalFiles).toHaveLength(2);
  });

  it('只读成员（空 scope）有越界仍需失败，除非全部由 Leader 认领', () => {
    const fail = evaluateVerifyScope({
      changedFiles: ['a.ts', 'b.ts'],
      allowedScope: [],
      leaderOwnedPaths: ['a.ts'],
    });
    expect(fail.scopeOk).toBe(false);
    expect(fail.outOfScope).toEqual(['b.ts']);

    const pass = evaluateVerifyScope({
      changedFiles: ['a.ts'],
      allowedScope: [],
      leaderOwnedPaths: ['a.ts'],
    });
    expect(pass.scopeOk).toBe(true);
  });
});

describe('partitionVerifyFiles · v3.9.4', () => {
  it('拆分工作区内/外路径并去重归一化', () => {
    const r = partitionVerifyFiles(['./src/a.ts', 'src/a.ts', '../../tmp/x.ts', '/tmp/y.log']);
    expect(r.internal).toEqual(['src/a.ts']);
    expect(r.external).toEqual(['../../tmp/x.ts', '/tmp/y.log']);
  });
});
