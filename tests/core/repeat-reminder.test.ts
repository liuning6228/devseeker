/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 重复调用提醒（v2.8.6，对齐 harness guard/repeat-tool-reminder）单测。
 */

import { describe, it, expect } from 'vitest';
import {
  RepeatReminderTracker,
  renderRepeatReminder,
  fingerprintToolCall,
} from '../../src/core/task/repeat-guard.js';

describe('renderRepeatReminder', () => {
  it('escalates wording with count and adds args preview at 5+', () => {
    const a3 = renderRepeatReminder('read_file', 3, { path: 'a.ts' });
    expect(a3).toContain('第 3 次');
    expect(a3).not.toContain('调用参数');
    const a5 = renderRepeatReminder('read_file', 5, { path: 'a.ts' });
    expect(a5).toContain('调用参数');
    const a8 = renderRepeatReminder('read_file', 8, { path: 'a.ts' });
    expect(a8).toContain('请停止重复');
  });
});

describe('RepeatReminderTracker', () => {
  const fp = (name: string, args: Record<string, unknown>) => fingerprintToolCall(name, args);

  it('fires only at thresholds for consecutive identical calls', () => {
    const t = new RepeatReminderTracker();
    const args = { path: 'a.ts' };
    const out: Array<string | null> = [];
    for (let i = 1; i <= 9; i++) out.push(t.observe('read_file', args, fp('read_file', args)));
    expect(out[0]).toBeNull();
    expect(out[1]).toBeNull();
    expect(out[2]).toContain('第 3 次');
    expect(out[3]).toBeNull();
    expect(out[4]).toContain('已连续 5 次');
    expect(out[7]).toContain('已连续 8 次');
  });

  it('a different call restarts the run', () => {
    const t = new RepeatReminderTracker();
    const a = { path: 'a.ts' };
    const b = { path: 'b.ts' };
    t.observe('read_file', a, fp('read_file', a));
    t.observe('read_file', a, fp('read_file', a));
    expect(t.observe('read_file', b, fp('read_file', b))).toBeNull();
    expect(t.observe('read_file', b, fp('read_file', b))).toBeNull();
    expect(t.observe('read_file', b, fp('read_file', b))).toContain('第 3 次');
  });

  it('excluded tools neither count nor break the run', () => {
    const t = new RepeatReminderTracker();
    const a = { path: 'a.ts' };
    t.observe('read_file', a, fp('read_file', a));
    t.observe('read_file', a, fp('read_file', a));
    expect(t.observe('todo_write', {}, fp('todo_write', {}))).toBeNull();
    expect(t.observe('read_file', a, fp('read_file', a))).toContain('第 3 次');
  });

  it('restart tools reset the count', () => {
    const t = new RepeatReminderTracker();
    const a = { path: 'a.ts' };
    t.observe('read_file', a, fp('read_file', a));
    t.observe('read_file', a, fp('read_file', a));
    expect(t.observe('get_terminal_output', {}, fp('get_terminal_output', {}))).toBeNull();
    expect(t.observe('read_file', a, fp('read_file', a))).toBeNull();
  });

  it('reset clears state (new user message)', () => {
    const t = new RepeatReminderTracker();
    const a = { path: 'a.ts' };
    t.observe('read_file', a, fp('read_file', a));
    t.observe('read_file', a, fp('read_file', a));
    t.reset();
    expect(t.observe('read_file', a, fp('read_file', a))).toBeNull();
  });
});
