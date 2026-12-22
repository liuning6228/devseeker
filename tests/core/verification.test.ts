/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { classifyVerificationTier } from '../../src/core/collab/verification.js';

describe('classifyVerificationTier', () => {
  it('classifies docs-only changes as T0', () => {
    expect(classifyVerificationTier({
      changedFiles: ['docs/guide.md', 'README.md'],
    })).toBe(0);
  });

  it('classifies single-module code as T1', () => {
    expect(classifyVerificationTier({
      changedFiles: ['src/core/a.ts', 'src/core/b.ts'],
    })).toBe(1);
  });

  it('classifies cross-module/interface work as T2', () => {
    expect(classifyVerificationTier({
      changedFiles: ['src/a.ts', 'tests/a.test.ts'],
    })).toBe(2);
    expect(classifyVerificationTier({
      changedFiles: ['src/a.ts'],
      interfaces: ['fn a() 签名不变'],
    })).toBe(2);
  });

  it('classifies auth/db/migration/release/package as T3', () => {
    for (const file of [
      'src/auth/token.ts',
      'src/db/migrate.ts',
      'migrations/001.sql',
      'package.json',
      '.github/workflows/release.yml',
    ]) {
      expect(classifyVerificationTier({ changedFiles: [file] }), file).toBe(3);
    }
    expect(classifyVerificationTier({
      changedFiles: ['src/a.ts'],
      prompt: '做一次 security 加固',
    })).toBe(3);
  });
});
