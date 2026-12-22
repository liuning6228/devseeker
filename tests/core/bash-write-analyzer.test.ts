/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import { analyzeBashWrites, isDependencyWriteTarget } from '../../src/core/collab/bash-write-analyzer.js';

describe('analyzeBashWrites', () => {
  it('识别重定向、sed -i、tee 与 mv/cp 目标', () => {
    expect(analyzeBashWrites('echo hi > src/a.txt')).toMatchObject({
      mayWrite: true,
      paths: ['src/a.txt'],
    });
    expect(analyzeBashWrites('sed -i "s/a/b/" src/b.ts')).toMatchObject({
      mayWrite: true,
      paths: ['src/b.ts'],
    });
    expect(analyzeBashWrites('echo hi | tee -a logs/out.log')).toMatchObject({
      mayWrite: true,
      paths: ['logs/out.log'],
    });
    expect(analyzeBashWrites('mv old.ts src/new.ts')).toMatchObject({
      mayWrite: true,
      paths: ['src/new.ts'],
    });
    expect(analyzeBashWrites('node build.js 2>build.err')).toMatchObject({
      mayWrite: true,
      paths: ['build.err'],
    });
  });

  it('包管理器安装标记锁文件并保持不确定', () => {
    const result = analyzeBashWrites('npm install lodash');
    expect(result.mayWrite).toBe(true);
    expect(result.uncertain).toBe(true);
    expect(result.paths).toContain('package-lock.json');
  });

  it('动态脚本/无法解析路径时 uncertain', () => {
    const result = analyzeBashWrites('bash -c "rm -rf src"');
    expect(result.mayWrite).toBe(true);
    expect(result.uncertain).toBe(true);
    expect(result.paths).toEqual([]);
  });

  it('引号内的写命令不误报', () => {
    expect(analyzeBashWrites('echo "cp is a command"').mayWrite).toBe(false);
  });

  it('路径里出现 rm/cp 不误报为写命令', () => {
    expect(analyzeBashWrites('cat src/rm.ts').mayWrite).toBe(false);
    expect(analyzeBashWrites('grep cp src/index.ts').mayWrite).toBe(false);
  });

  it('命令替换中的写命令仍标记 uncertain', () => {
    const result = analyzeBashWrites('echo $(rm -rf src)');
    expect(result.mayWrite).toBe(true);
    expect(result.uncertain).toBe(true);
  });
});

describe('isDependencyWriteTarget · v3.9.4', () => {
  it('只把 lockfile / node_modules 视为依赖写入目标', () => {
    expect(isDependencyWriteTarget('package-lock.json')).toBe(true);
    expect(isDependencyWriteTarget('pnpm-lock.yaml')).toBe(true);
    expect(isDependencyWriteTarget('node_modules/foo/index.js')).toBe(true);
    expect(isDependencyWriteTarget('src/app.ts')).toBe(false);
    expect(isDependencyWriteTarget('../../tmp/x.ts')).toBe(false);
  });

  it('混合命令同时提取 lockfile 与越界 cp 目标', () => {
    const result = analyzeBashWrites('pnpm install && cp src/a.ts /outside/a.ts');
    expect(result.paths).toContain('pnpm-lock.yaml');
    expect(result.paths).toContain('/outside/a.ts');
    expect(isDependencyWriteTarget('/outside/a.ts')).toBe(false);
  });
});
