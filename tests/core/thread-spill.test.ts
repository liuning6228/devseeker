/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * 线程缓冲落盘（v2.4.2）的集成测试 —— 全部走真实文件系统。
 *
 * 这里锁的是「会随时间劣化」的行为，单看代码很难发现：
 * 1. 文件无限增长（必须有阈值压缩）；
 * 2. 读取随文件增长（必须块读，且多字节字符不能跨块被截坏）；
 * 3. 并发写交错（append 与压缩必须串行）；
 * 4. 缓存没有生命周期（删会话/删线程/GC 必须带走文件）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __clearSpillTombstones,
  appendSpill,
  gcSpill,
  maybeCompact,
  migrateDefaultSpillDir,
  purgeSpill,
  readTail,
  sessionSpillDir,
  spillRootDir,
  threadSpillPath,
  waitForSpillIdle,
} from '../../src/core/collab/thread-spill.js';

interface Row {
  seq: number;
  messageId: string;
  text: string;
}

const row = (seq: number, text = `m${seq}`): Row => ({
  seq,
  messageId: `msg-${seq}`,
  text,
});

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ds-spill-'));
  file = threadSpillPath(dir, 's1', 'dm--user--agent-1');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  __clearSpillTombstones();
});

describe('appendSpill / readTail', () => {
  it('追加后能按 seq 升序读回', async () => {
    await appendSpill(file, [row(1), row(2), row(3)]);
    await waitForSpillIdle(file);
    expect((await readTail<Row>(file)).map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it('文件不存在 → 空数组（不抛）', async () => {
    expect(await readTail(join(dir, 'nope.jsonl'))).toEqual([]);
  });

  it('坏行跳过，不影响其它行', async () => {
    await fsp.mkdir(join(dir, '.devseeker'), { recursive: true }).catch(() => {});
    await fsp.mkdir(join(file, '..'), { recursive: true });
    await fsp.writeFile(file, `${JSON.stringify(row(1))}\nnot-json\n${JSON.stringify(row(2))}\n`, 'utf8');

    expect((await readTail<Row>(file)).map((r) => r.seq)).toEqual([1, 2]);
  });

  it('同一 seq 重复写入只保留一条（淘汰批次可能重复落盘）', async () => {
    await appendSpill(file, [row(1), row(2)]);
    await appendSpill(file, [row(2), row(3)]);
    await waitForSpillIdle(file);
    expect((await readTail<Row>(file)).map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it('并发 append 全部落地（per-file 串行队列）', async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => appendSpill(file, [row(i + 1)])),
    );
    await waitForSpillIdle(file);
    expect((await readTail<Row>(file)).map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('块读不截坏多字节字符（中文跨块边界）', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => row(i + 1, '汉'.repeat(10)));
    await appendSpill(file, rows);
    await waitForSpillIdle(file);

    // 故意把块压到 16 字节，让 UTF-8 三字节字符落在块边界上
    const tail = await readTail<Row>(file, { maxLines: 5, chunkBytes: 16 });
    expect(tail.map((r) => r.seq)).toEqual([16, 17, 18, 19, 20]);
    for (const r of tail) {
      expect(r.text).toBe('汉'.repeat(10));
      expect(r.text).not.toContain('\uFFFD');
    }
  });

  it('maxLines 只取尾部，且按升序返回', async () => {
    await appendSpill(file, Array.from({ length: 30 }, (_, i) => row(i + 1)));
    await waitForSpillIdle(file);
    expect((await readTail<Row>(file, { maxLines: 5 })).map((r) => r.seq)).toEqual([26, 27, 28, 29, 30]);
  });
});

describe('maybeCompact', () => {
  it('超过阈值 → 文件缩小且保留最后 maxLines 条', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => row(i + 1, 'x'.repeat(200)));
    await appendSpill(file, rows);
    await waitForSpillIdle(file);

    const before = (await fsp.stat(file)).size;
    const did = await maybeCompact(file, { minBytes: 1000, maxLines: 10, maxBytes: 1024 * 1024 });
    expect(did).toBe(true);

    const after = (await fsp.stat(file)).size;
    expect(after).toBeLessThan(before);
    expect((await readTail<Row>(file)).map((r) => r.seq)).toEqual([91, 92, 93, 94, 95, 96, 97, 98, 99, 100]);
  });

  it('未超过阈值 → 不动文件', async () => {
    await appendSpill(file, [row(1)]);
    await waitForSpillIdle(file);
    expect(await maybeCompact(file, { minBytes: 10 * 1024 * 1024 })).toBe(false);
  });

  it('压缩后保留的是最新 seq（不是文件最前面那批）', async () => {
    await appendSpill(file, Array.from({ length: 100 }, (_, i) => row(i + 1, 'x'.repeat(200))));
    await waitForSpillIdle(file);
    await maybeCompact(file, { minBytes: 1000, maxLines: 10 });

    const seqs = (await readTail<Row>(file)).map((r) => r.seq);
    expect(seqs).toEqual([91, 92, 93, 94, 95, 96, 97, 98, 99, 100]);
  });

  it('重复纳入的旧批次不会把新消息挤出保留集', async () => {
    await appendSpill(file, Array.from({ length: 10 }, (_, i) => row(i + 1, 'x'.repeat(100))));
    await appendSpill(file, Array.from({ length: 10 }, (_, i) => row(i + 11, 'x'.repeat(100))));
    await appendSpill(file, Array.from({ length: 5 }, (_, i) => row(i + 1, 'x'.repeat(100))));
    await waitForSpillIdle(file);

    await maybeCompact(file, { minBytes: 500, maxLines: 10 });
    const seqs = (await readTail<Row>(file)).map((r) => r.seq);
    expect(seqs).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  });

  it('大消息线程：压缩后受字节约束，不会反复超阈值重写', async () => {
    // 每条约 12KB；maxBytes=64KB → 保留集最多 5 条
    const rows = Array.from({ length: 40 }, (_, i) => row(i + 1, 'x'.repeat(12_000)));
    await appendSpill(file, rows, { compact: false });
    await waitForSpillIdle(file);

    const did = await maybeCompact(file, { minBytes: 100_000, maxLines: 200, maxBytes: 64 * 1024 });
    expect(did).toBe(true);
    const size = (await fsp.stat(file)).size;
    expect(size).toBeLessThanOrEqual(80 * 1024); // 预算 + 单行溢出余量
    // 再压一次：已经很小，不应重复
    expect(await maybeCompact(file, { minBytes: 100_000, maxLines: 200, maxBytes: 64 * 1024 })).toBe(false);
  });

  it('emoji 与 CRLF 跨块也不破损', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i + 1, '🎯汉'.repeat(4)));
    await appendSpill(file, rows);
    await waitForSpillIdle(file);
    // 手工改写成 CRLF，模拟 Windows 侧写入的文件
    const raw = await fsp.readFile(file, 'utf8');
    await fsp.writeFile(file, raw.replace(/\n/g, '\r\n'), 'utf8');

    const tail = await readTail<Row>(file, { maxLines: 3, chunkBytes: 12 });
    expect(tail.map((r) => r.seq)).toEqual([8, 9, 10]);
    for (const r of tail) {
      expect(r.text).toBe('🎯汉'.repeat(4));
      expect(r.text).not.toContain('\uFFFD');
    }
  });

  it('压缩后再次追加仍可读（tmp 不残留）', async () => {
    await appendSpill(file, Array.from({ length: 50 }, (_, i) => row(i + 1, 'y'.repeat(100))));
    await waitForSpillIdle(file);
    await maybeCompact(file, { minBytes: 500, maxLines: 5 });
    await appendSpill(file, [row(51)]);
    await waitForSpillIdle(file);

    const seqs = (await readTail<Row>(file)).map((r) => r.seq);
    expect(seqs[seqs.length - 1]).toBe(51);

    const leftovers = (await fsp.readdir(join(file, '..'))).filter((n) => n.includes('.tmp.'));
    expect(leftovers).toEqual([]);
  });
});

describe('purgeSpill', () => {
  it('删单个文件', async () => {
    await appendSpill(file, [row(1)]);
    await waitForSpillIdle(file);
    expect(await purgeSpill(file)).toBe(1);
    expect((await readTail(file)).length).toBe(0);
  });

  it('purge 后 5 分钟内的 append 不会重建已删文件（墓碑）', async () => {
    await appendSpill(file, [row(1)]);
    await waitForSpillIdle(file);
    expect(await purgeSpill(file)).toBe(1);

    const ok = await appendSpill(file, [row(2)]);
    expect(ok).toBe(false);
    expect((await readTail<Row>(file))).toEqual([]);
  });

  it('递归删会话目录，幂等', async () => {
    const f2 = threadSpillPath(dir, 's1', 'dm--user--agent-2');
    await appendSpill(file, [row(1)]);
    await appendSpill(f2, [row(1)]);
    await waitForSpillIdle(file);
    await waitForSpillIdle(f2);

    expect(await purgeSpill(sessionSpillDir(dir, 's1'))).toBe(2);
    expect(await purgeSpill(sessionSpillDir(dir, 's1'))).toBe(0);
  });
});

describe('gcSpill', () => {
  it('清超期的压缩残留，保留新残留', async () => {
    const stale = `${file}.tmp.111.1`;
    const fresh = `${file}.tmp.222.2`;
    await fsp.mkdir(join(file, '..'), { recursive: true });
    await fsp.writeFile(stale, 'x'.repeat(100), 'utf8');
    await fsp.writeFile(fresh, 'x'.repeat(100), 'utf8');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fsp.utimes(stale, old, old);

    const res = await gcSpill(dir, { tmpTtlMs: 60 * 60 * 1000, budgetBytes: 10 * 1024 * 1024 });
    expect(res.deletedFiles).toBe(1);
    await expect(fsp.stat(stale)).rejects.toThrow();
    await expect(fsp.stat(fresh)).resolves.toBeTruthy();
  });

  it('总大小超预算 → 按 mtime 最久优先删到预算内', async () => {
    const files = [1, 2, 3].map((i) => threadSpillPath(dir, 's1', `dm--user--agent-${i}`));
    for (let i = 0; i < files.length; i++) {
      await fsp.mkdir(join(files[i]!, '..'), { recursive: true });
      await fsp.writeFile(files[i]!, 'x'.repeat(200), 'utf8');
      const t = new Date(Date.now() - (files.length - i) * 1000);
      await fsp.utimes(files[i]!, t, t);
    }

    const res = await gcSpill(dir, { budgetBytes: 300, tmpTtlMs: 60 * 60 * 1000 });
    expect(res.deletedFiles).toBeGreaterThan(0);
    expect(res.remainingBytes).toBeLessThanOrEqual(300);
    // 最旧的先被删
    await expect(fsp.stat(files[0]!)).rejects.toThrow();
  });

  it('目录不存在 → 零删除不抛', async () => {
    rmSync(spillRootDir(dir), { recursive: true, force: true });
    await expect(gcSpill(dir)).resolves.toMatchObject({ deletedFiles: 0 });
  });
});

describe('migrateDefaultSpillDir（会话归属修正）', () => {
  it("把 default/ 的缓存并入真实会话目录", async () => {
    const from = threadSpillPath(dir, 'default', 'dm--user--agent-1');
    await appendSpill(from, [row(1)]);
    await waitForSpillIdle(from);

    expect(await migrateDefaultSpillDir(dir, 's-real')).toBe(1);

    const to = threadSpillPath(dir, 's-real', 'dm--user--agent-1');
    expect((await readTail<Row>(to)).map((r) => r.seq)).toEqual([1]);
    await expect(fsp.stat(from)).rejects.toThrow();
  });

  it('目标已有同名文件 → 不覆盖（目标更新）', async () => {
    const from = threadSpillPath(dir, 'default', 'dm--user--agent-1');
    const to = threadSpillPath(dir, 's-real', 'dm--user--agent-1');
    await appendSpill(from, [row(1)]);
    await appendSpill(to, [row(1), row(2)]);
    await waitForSpillIdle(from);
    await waitForSpillIdle(to);

    expect(await migrateDefaultSpillDir(dir, 's-real')).toBe(0);
    expect((await readTail<Row>(to)).map((r) => r.seq)).toEqual([1, 2]);
  });

  it('sessionId 为 default 或空 → 不动', async () => {
    expect(await migrateDefaultSpillDir(dir, 'default')).toBe(0);
    expect(await migrateDefaultSpillDir(dir, '')).toBe(0);
  });
});
