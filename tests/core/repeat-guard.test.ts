/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * M5-U5 / M5-C5 白盒 · 重复调用机械防护 + 并行组并发语义。
 *
 * 缺陷复现（修复前必失败）：
 * 模型在工具失败后经常**原样重试**（同 tool、同参数），结果必然相同，
 * 纯耗轮次。提示词层面的 failure-policy 实测拦不住（一次调研任务里同一
 * `read_file` 连续出现 3–4 次）。
 *
 * 设计边界（必须被用例锁住）：
 * - 只拦「只读发现类」工具，且「上一次就失败」；
 * - 每个指纹最多拦 1 次 —— 改完代码重跑同一条测试是正当行为；
 * - `bash` / 编辑类 / 上次成功的调用一律放行。
 */

import { describe, it, expect } from 'vitest';
import {
  MAX_BLOCKS_PER_FINGERPRINT,
  REPEAT_GUARDED_TOOLS,
  applyRepeatBlock,
  buildRepeatBlockMessage,
  fingerprintToolCall,
  shouldBlockRepeat,
} from '../../src/core/task/repeat-guard.js';
import { MAX_AGENT_PARALLEL_HARD_CAP, resolveGroupConcurrency } from '../../src/core/task/loop.js';

describe('fingerprintToolCall', () => {
  it('参数顺序不影响指纹（key 排序）', () => {
    const a = fingerprintToolCall('read_file', { file_path: 'a.ts', start_line: 1, end_line: 9 });
    const b = fingerprintToolCall('read_file', { end_line: 9, file_path: 'a.ts', start_line: 1 });
    expect(a).toBe(b);
  });

  it('任一参数不同 → 指纹不同', () => {
    const a = fingerprintToolCall('read_file', { file_path: 'a.ts', start_line: 1 });
    const b = fingerprintToolCall('read_file', { file_path: 'a.ts', start_line: 2 });
    expect(a).not.toBe(b);
  });

  it('超长参数值被截断但保留长度（指纹不成为内存负担）', () => {
    const long = 'x'.repeat(500);
    const fp = fingerprintToolCall('search_replace', { old: long, new: 'y' });
    expect(fp).toContain('#500');
    expect(fp.length).toBeLessThan(300);
  });

  it('忽略 undefined / null 参数（同一调用的两种序列化写法等价）', () => {
    const a = fingerprintToolCall('read_file', { file_path: 'a.ts', start_line: undefined });
    const b = fingerprintToolCall('read_file', { file_path: 'a.ts' });
    expect(a).toBe(b);
  });
});

describe('shouldBlockRepeat', () => {
  it('首次调用（无记账）不拦', () => {
    expect(shouldBlockRepeat('read_file', undefined)).toBe(false);
  });

  it('上次失败 + 只读发现类 → 拦', () => {
    expect(shouldBlockRepeat('read_file', { count: 1, lastOk: false })).toBe(true);
    expect(shouldBlockRepeat('grep_code', { count: 1, lastOk: false })).toBe(true);
    expect(shouldBlockRepeat('search_codebase', { count: 1, lastOk: false })).toBe(true);
  });

  it('上次成功不拦（文件可能已变更，重读是正当行为）', () => {
    expect(shouldBlockRepeat('read_file', { count: 1, lastOk: true })).toBe(false);
  });

  it('bash / 编辑类不在守卫集：失败后原样重跑是正当行为', () => {
    for (const name of ['bash', 'get_terminal_output', 'write_file', 'search_replace', 'todo_write']) {
      expect(REPEAT_GUARDED_TOOLS.has(name), `${name} 不应被机械防护`).toBe(false);
      expect(shouldBlockRepeat(name, { count: 1, lastOk: false })).toBe(false);
    }
  });

  it('每个指纹最多拦 1 次（之后交给模型自行判断）', () => {
    const once = applyRepeatBlock({ count: 1, lastOk: false });
    expect(once.blocked).toBe(MAX_BLOCKS_PER_FINGERPRINT);
    expect(shouldBlockRepeat('read_file', once)).toBe(false);
  });

  it('拦截记账保留累计次数', () => {
    expect(applyRepeatBlock({ count: 3, lastOk: false })).toMatchObject({ count: 4, lastOk: false });
    expect(applyRepeatBlock(undefined)).toMatchObject({ count: 1, blocked: 1 });
  });
});

describe('buildRepeatBlockMessage', () => {
  it('说明为什么拦 + 给出换角度/换工具的替代路径', () => {
    const msg = buildRepeatBlockMessage('read_file', 1);
    expect(msg).toContain('重复调用');
    expect(msg).toContain('第 2 次');
    expect(msg).toContain('相同调用会得到相同结果');
    expect(msg).toContain('list_dir');
    expect(msg).toContain('grep_code');
  });
});

describe('resolveGroupConcurrency（M5-C5）', () => {
  it('不含 Agent 的组保持基础并发 4', () => {
    expect(resolveGroupConcurrency([{ name: 'read_file' }, { name: 'grep_code' }], 8)).toBe(4);
  });

  it('含 Agent 的组尊重 parallelLimit（修复前写死 4，配置 5–8 不生效）', () => {
    expect(resolveGroupConcurrency([{ name: 'Agent' }, { name: 'Agent' }], 5)).toBe(5);
    expect(resolveGroupConcurrency([{ name: 'Agent' }], 8)).toBe(8);
  });

  it('高于硬上限的配置被夹到硬上限', () => {
    expect(resolveGroupConcurrency([{ name: 'Agent' }], 99)).toBe(MAX_AGENT_PARALLEL_HARD_CAP);
  });

  it('非法 / 缺省 parallelLimit 退化为 3，且不低于基础并发', () => {
    expect(resolveGroupConcurrency([{ name: 'Agent' }], 0)).toBe(4);
    expect(resolveGroupConcurrency([{ name: 'Agent' }], Number.NaN)).toBe(4);
  });
});
