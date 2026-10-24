/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * createOnce 幂等守卫单测（M4-B4 · D8）
 */

import { describe, it, expect } from 'vitest';
import { createOnce } from '../../src/core/util/once.js';

describe('createOnce', () => {
  it('只执行一次；后续 run 返回 false 且不再执行', () => {
    const once = createOnce();
    let n = 0;
    expect(once.fired).toBe(false);
    expect(once.run(() => n++)).toBe(true);
    expect(once.run(() => n++)).toBe(false);
    expect(once.run(() => n++)).toBe(false);
    expect(n).toBe(1);
    expect(once.fired).toBe(true);
  });

  it('独立实例互不影响', () => {
    const a = createOnce();
    const b = createOnce();
    let n = 0;
    expect(a.run(() => n++)).toBe(true);
    expect(b.run(() => n++)).toBe(true);
    expect(n).toBe(2);
  });

  it('回调抛错也已置位（不会因异常重复触发）', () => {
    const once = createOnce();
    expect(() =>
      once.run(() => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(once.fired).toBe(true);
    let ran = false;
    expect(once.run(() => { ran = true; })).toBe(false);
    expect(ran).toBe(false);
  });
});
