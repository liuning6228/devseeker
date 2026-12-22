/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 *
 * M7-3 - packaging invariant machine gate self-test
 *
 * Exercises scripts/assert-native-deps.mjs through its CLI contract (spawn node),
 * avoiding pulling a .mjs through the vitest transform:
 * - default run (three native deps present on this box) -> exit 0
 * - appending a bogus module -> exit 1 and names the missing module
 *   (this is exactly the path that refuses to ship a broken VSIX)
 */

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'assert-native-deps.mjs');

describe('M7-3 native-dep packaging gate', () => {
  it('default run exits 0 when the three native deps load', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('lightningcss');
    expect(r.stdout).toContain('@tailwindcss/oxide');
    expect(r.stdout).toContain('sharp');
  });

  it('bogus module forces a non-zero exit that names the missing dep', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '__definitely_not_a_real_pkg__'], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('__definitely_not_a_real_pkg__');
    expect(r.stderr).toMatch(/Cannot find module/);
  });
});
