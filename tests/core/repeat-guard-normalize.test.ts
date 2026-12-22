/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, expect, it } from 'vitest';
import {
  RepeatReminderTracker,
  buildStuckBlockMessage,
  fingerprintToolCall,
  normalizeCommandForFingerprint,
  shouldBlockStuckCommand,
} from '../../src/core/task/repeat-guard.js';

const ROOT = '/home/liuning/workspace/DraftPort';

const VARIANT_A = 'pwd; ls -d /home/liuning/workspace/DraftPort 2>/dev/null; '
  + 'ls -d /home/liuning/workplace/DraftPort 2>/dev/null; '
  + 'ls -d /media/liuning/work/workplace/DraftPort 2>/dev/null';
const VARIANT_B = 'pwd && ls -d /home/liuning/workspace/DraftPort '
  + '/home/liuning/workplace/DraftPort /media/liuning/work/workplace/DraftPort 2>&1';

describe('bash 指纹归一化', () => {
  it('把路径探测的不同写法归一为同一指纹', () => {
    expect(normalizeCommandForFingerprint(VARIANT_A, ROOT))
      .toBe(normalizeCommandForFingerprint(VARIANT_B, ROOT));
    expect(fingerprintToolCall('bash', { command: VARIANT_A }, ROOT))
      .toBe(fingerprintToolCall('bash', { command: VARIANT_B }, ROOT));
  });

  it('保留语义不同的命令区分', () => {
    expect(normalizeCommandForFingerprint('npm test', ROOT))
      .not.toBe(normalizeCommandForFingerprint('npm run build', ROOT));
  });
});

describe('连续失败命令硬拦截', () => {
  it('同一 bash 连续失败达到阈值才拦截', () => {
    const prev = { count: 0, lastOk: false };
    expect(shouldBlockStuckCommand('bash', prev, 7)).toBe(false);
    expect(shouldBlockStuckCommand('bash', prev, 8)).toBe(true);
  });

  it('上次成功、非 bash 或没有历史时不拦截', () => {
    expect(shouldBlockStuckCommand('bash', { count: 0, lastOk: true }, 8)).toBe(false);
    expect(shouldBlockStuckCommand('read_file', { count: 0, lastOk: false }, 8)).toBe(false);
    expect(shouldBlockStuckCommand('bash', undefined, 8)).toBe(false);
  });

  it('拦截消息包含工作区根与替代建议', () => {
    const text = buildStuckBlockMessage('bash', 8, { command: 'ls -d /old' }, ROOT);
    expect(text).toContain('累计失败 8 次');
    expect(text).toContain(ROOT);
    expect(text).toContain('read_file');
  });
});

describe('连续重复计数', () => {
  it('第 3 次触发提醒并可读取当前计数', () => {
    const tracker = new RepeatReminderTracker();
    const fp = 'bash::same';
    expect(tracker.observe('bash', { command: 'x' }, fp)).toBeNull();
    expect(tracker.observe('bash', { command: 'x' }, fp)).toBeNull();
    expect(tracker.observe('bash', { command: 'x' }, fp)).toContain('repeat-guard');
    expect(tracker.getConsecutiveCount()).toBe(3);
    tracker.reset();
    expect(tracker.getConsecutiveCount()).toBe(0);
  });
});
