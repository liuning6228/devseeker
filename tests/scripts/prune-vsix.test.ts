/**
 * Copyright (c) 2026 DevSeeker Contributors
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'prune-vsix.mjs');

function run(js: string): unknown {
  const code =
    `import(${JSON.stringify(pathToFileURL(SCRIPT).href)}).then(m=>process.stdout.write(JSON.stringify(${js})));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  return JSON.parse(out);
}

describe('prune-vsix', () => {
  it('解析版本与平台', () => {
    expect(run('m.parseVsixName("devseeker-3.6.2-linux-x64.vsix")')).toMatchObject({
      version: '3.6.2',
      target: 'linux-x64',
    });
    expect(run('m.parseVsixName("README.md") ?? null')).toBeNull();
  });

  it('只保留最近 2 个版本，同版本多平台全部保留', () => {
    const names = [
      'devseeker-3.5.0-linux-x64.vsix',
      'devseeker-3.6.0-linux-x64.vsix',
      'devseeker-3.6.0-win32-x64.vsix',
      'devseeker-3.6.1-linux-x64.vsix',
      'devseeker-3.6.2-linux-x64.vsix',
      'devseeker-3.6.2-win32-x64.vsix',
    ];
    const remove = run(`m.selectVsixToRemove(${JSON.stringify(names)}, 2)`) as string[];
    expect(remove).toEqual([
      'devseeker-3.5.0-linux-x64.vsix',
      'devseeker-3.6.0-linux-x64.vsix',
      'devseeker-3.6.0-win32-x64.vsix',
    ]);
  });

  it('keep 至少为 1', () => {
    const names = [
      'devseeker-1.0.0-linux-x64.vsix',
      'devseeker-1.0.1-linux-x64.vsix',
    ];
    expect(run(`m.selectVsixToRemove(${JSON.stringify(names)}, 0)`)).toEqual([
      'devseeker-1.0.0-linux-x64.vsix',
    ]);
  });
});
