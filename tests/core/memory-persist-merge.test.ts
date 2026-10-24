/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * tests/core/memory-persist-merge.test.ts
 *
 * M6-1 · D-02 白盒用例：同一记忆文件被多个 MemoryStore 实例交错写入时不丢条目。
 *
 * 背景：panel / context-panel / builtin-provider 各持一个实例；旧实现只读一次盘、
 * 用内存快照整表覆盖 → 后写者把先写者的条目静默回滚掉。
 *
 * 覆盖：
 * 1. A、B 都已加载后交替 create → 两边的条目都保留
 * 2. A 删除后，持有旧缓存的 B 再写入 → 被删条目不复活
 * 3. 同一实例并发 create（Promise.all）→ 全部落盘，无 tmp 残留
 * 4. B 写入后，A 的 list() 能感知（读盘签名变化即刷新）
 * 5. 两实例并发 update 同一条 → 落盘的是 updatedAt 更大的版本
 */

import { describe, it, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { MemoryStore } from '../../src/core/memory/store.js';
import { makeTempDir } from '../helpers/tmp.js';

async function makePair(): Promise<{
  a: MemoryStore;
  b: MemoryStore;
  file: string;
  dir: string;
  fresh: () => MemoryStore;
}> {
  const ws = await makeTempDir('mem-merge-ws-');
  const gl = await makeTempDir('mem-merge-gl-');
  const opts = { workspaceRoot: ws, globalRoot: gl };
  const dir = path.join(ws, '.devseeker');
  return {
    a: new MemoryStore(opts),
    b: new MemoryStore(opts),
    file: path.join(dir, 'memories.jsonl'),
    dir,
    fresh: () => new MemoryStore(opts),
  };
}

async function idsOnDisk(file: string): Promise<string[]> {
  const raw = await fs.readFile(file, 'utf-8');
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => (JSON.parse(l) as { id: string }).id)
    .sort();
}

function input(title: string) {
  return { title, content: `${title} content`, category: 'user_info', keywords: ['k1', 'k2', 'k3', 'k4'] };
}

describe('MemoryStore · 多实例交错写入（M6-1 / D-02）', () => {
  it('两实例都已加载后交替 create → 条目全部保留', async () => {
    const { a, b, file, fresh } = await makePair();
    await a.load();
    await b.load();

    const r1 = await a.create(input('from-a-1'));
    const r2 = await b.create(input('from-b-1')); // 旧实现：B 用空快照覆盖 → r1 丢失
    const r3 = await a.create(input('from-a-2')); // 旧实现：A 不知道 r2 → r2 丢失

    expect(await idsOnDisk(file)).toEqual([r1.id, r2.id, r3.id].sort());

    expect((await fresh().list()).map((r) => r.id).sort()).toEqual([r1.id, r2.id, r3.id].sort());
  });

  it('A 删除后，持有旧缓存的 B 再写入 → 被删条目不复活', async () => {
    const { a, b, file } = await makePair();
    const keep = await a.create(input('keep'));
    const gone = await a.create(input('gone'));
    await b.load(); // B 缓存里有 keep + gone

    await a.remove(gone.id);
    const added = await b.create(input('added-by-b'));

    expect(await idsOnDisk(file)).toEqual([keep.id, added.id].sort());
    expect(await b.getById(gone.id)).toBeUndefined();
  });

  it('同实例并发 create → 全部落盘且无 tmp 残留', async () => {
    const { a, file, dir } = await makePair();
    const recs = await Promise.all(Array.from({ length: 8 }, (_, i) => a.create(input(`c${i}`))));

    expect(await idsOnDisk(file)).toEqual(recs.map((r) => r.id).sort());
    const leftovers = (await fs.readdir(dir)).filter((n) => n.startsWith('.tmp_'));
    expect(leftovers).toEqual([]);
  });

  it('两实例并发 create → 全部落盘', async () => {
    const { a, b, file } = await makePair();
    await a.load();
    await b.load();
    const recs = await Promise.all([
      a.create(input('pa1')),
      b.create(input('pb1')),
      a.create(input('pa2')),
      b.create(input('pb2')),
    ]);
    expect(await idsOnDisk(file)).toEqual(recs.map((r) => r.id).sort());
  });

  it('B 写入后 A 的 list() 能感知（读盘签名变化即刷新）', async () => {
    const { a, b } = await makePair();
    expect(await a.list()).toEqual([]);

    const r = await b.create(input('visible-to-a'));

    expect((await a.list()).map((x) => x.id)).toEqual([r.id]);
  });

  it('并发 update 同一条 → 保留 updatedAt 更大的版本', async () => {
    const { a, b, file } = await makePair();
    const r = await a.create(input('shared'));
    await b.load();

    await a.update(r.id, { content: 'from-a' });
    // 确保 B 的时间戳严格更大
    await new Promise((res) => setTimeout(res, 5));
    await b.update(r.id, { content: 'from-b' });

    const raw = await fs.readFile(file, 'utf-8');
    const onDisk = raw
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { id: string; content: string });
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0].content).toBe('from-b');
    expect((await a.getById(r.id))?.content).toBe('from-b');
  });
});
