/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../../src/core/memory/store.js';
import { searchMemories } from '../../src/core/memory/search.js';
import {
  buildFrozenSnapshot,
  memoryDecayScore,
  sortRecordsByDecay,
} from '../../src/core/memory/snapshot.js';
import type { MemoryRecord } from '../../src/core/memory/types.js';
import type { MemoryManager } from '../../src/core/memory/provider.js';
import { SearchMemoryTool } from '../../src/core/tools/search_memory.js';

let tmpRoot: string;
let globalRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(join(os.tmpdir(), 'memgov-ws-'));
  globalRoot = await fs.mkdtemp(join(os.tmpdir(), 'memgov-gl-'));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await fs.rm(globalRoot, { recursive: true, force: true });
});

function makeStore(): MemoryStore {
  return new MemoryStore({ workspaceRoot: tmpRoot, globalRoot });
}

function rec(over: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: over.id ?? 'm1',
    title: over.title ?? 't',
    content: over.content ?? 'content',
    category: over.category ?? 'expert_experience',
    keywords: over.keywords ?? ['k'],
    scope: over.scope ?? 'workspace',
    createdAt: over.createdAt ?? 1,
    updatedAt: over.updatedAt ?? 1,
    ...over,
  };
}

describe('WP-09 memory governance · store', () => {
  it('同 scope/category 标题重复时合并（不新增记录）并合并关键词', async () => {
    const store = makeStore();
    const a = await store.create({
      title: 'DeepSeek 流式坑',
      content: 'reasoning_content 可能为空',
      category: 'common_pitfalls_experience',
      keywords: ['deepseek', 'reasoning', 'stream', 'bug'],
      source: 'user',
    });
    const b = await store.create({
      title: '  deepseek 流式坑  ',
      content: 'reasoning_content 可能为空，需要补空串',
      category: 'common_pitfalls_experience',
      keywords: ['DeepSeek', 'extra', 'kw', 'two'],
      source: 'extraction',
    });
    expect(b.id).toBe(a.id);
    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]!.content).toContain('需要补空串');
    expect(list[0]!.keywords).toEqual(expect.arrayContaining(['deepseek', 'extra', 'kw', 'two']));
    expect(list[0]!.hitCount).toBe(0);
    // 用户手工写入的来源不应被自动提炼降级（provenance 优先级）
    expect(list[0]!.source).toBe('user');
    // 合并保留两条事实的内容
    expect(list[0]!.content).toContain('reasoning_content 可能为空');
    expect(list[0]!.content).toContain('需要补空串');
  });

  it('update 支持 confidence/source/supersededBy，被取代后不再参与检索', async () => {
    const store = makeStore();
    const a = await store.create({
      title: '旧结论', content: '使用旧方案实现登录', category: 'important_decision_experience', keywords: ['login'],
    });
    const updated = await store.update(a.id, { confidence: 0.3, source: 'manual', supersededBy: 'mem_new' });
    expect(updated.confidence).toBe(0.3);
    expect(updated.source).toBe('manual');
    expect(updated.supersededBy).toBe('mem_new');
    expect(await store.recordHits([a.id])).toBeUndefined();
    const reloaded = makeStore();
    const fresh = await reloaded.getById(a.id);
    expect(fresh?.supersededBy).toBe('mem_new');
  });

  it('两个 store 实例连续 recordHits 会基于磁盘累加而不是互相覆盖', async () => {
    const a = makeStore();
    const created = await a.create({
      title: '命中测试',
      content: '并发命中的记忆内容',
      category: 'expert_experience',
      keywords: ['hit'],
    });
    const b = makeStore();
    await b.recordHits([created.id]);
    await a.recordHits([created.id]);
    const reloaded = makeStore();
    expect((await reloaded.getById(created.id))?.hitCount).toBe(2);
  });

  it('不同 category 或不同 scope 不合并', async () => {
    const store = makeStore();
    const a = await store.create({
      title: '同名', content: '内容', category: 'user_info', keywords: ['a'],
    });
    const b = await store.create({
      title: '同名', content: '内容', category: 'project_tech_stack', keywords: ['a'],
    });
    await store.create({
      title: '同名', content: '内容', category: 'project_tech_stack', keywords: ['a'], scope: 'global',
    });
    expect(b.id).not.toBe(a.id);
    expect((await store.list()).length).toBe(3);
  });

  it('recordHits 累计 hitCount/lastUsedAt 并持久化', async () => {
    const store = makeStore();
    const r = await store.create({
      title: '命中测试', content: 'content body', category: 'expert_experience', keywords: ['a', 'b', 'c', 'd'],
    });
    await store.recordHits([r.id], 1000);
    await store.recordHits([r.id], 2000);

    const reloaded = makeStore();
    const fresh = await reloaded.getById(r.id);
    expect(fresh?.hitCount).toBe(2);
    expect(fresh?.lastUsedAt).toBe(2000);

    const tool = new SearchMemoryTool({ getStore: () => reloaded });
    const res = await tool.execute({ depth: 'shallow', query: '命中测试' }, {
      workspaceRoot: tmpRoot,
      signal: new AbortController().signal,
      taskId: 't',
      toolCallId: 'c',
    });
    expect(res.ok).toBe(true);
    const after = await reloaded.getById(r.id);
    expect(after?.hitCount).toBe(3);
  });
});

describe('WP-09 memory governance · decay & superseded', () => {
  it('衰减排序：近期使用/高置信/高命中的记忆靠前，被取代记录剔除', () => {
    const base = 1_700_000_000_000;
    const day = 86_400_000;
    const old = rec({ id: 'old', title: 'old', updatedAt: base - 90 * day, confidence: 0.5, hitCount: 0 });
    const fresh = rec({ id: 'fresh', title: 'fresh', updatedAt: base, confidence: 1, hitCount: 0 });
    const used = rec({ id: 'used', title: 'used', updatedAt: base - 60 * day, lastUsedAt: base, hitCount: 5, confidence: 1 });
    const superseded = rec({ id: 'dead', title: 'dead', updatedAt: base, supersededBy: 'fresh' });

    expect(memoryDecayScore(fresh, base)).toBeGreaterThan(memoryDecayScore(old, base));
    const sorted = sortRecordsByDecay([old, fresh, used, superseded], base);
    expect(sorted.map((r) => r.id)).not.toContain('dead');
    expect(sorted.map((r) => r.id).indexOf('old')).toBeGreaterThan(sorted.map((r) => r.id).indexOf('fresh'));
    expect(sorted.map((r) => r.id).indexOf('used')).toBeLessThan(sorted.map((r) => r.id).indexOf('old'));
  });

  it('衰减时间取 max(lastUsedAt, updatedAt)，并容忍非法 confidence', () => {
    const base = 1_700_000_000_000;
    const day = 86_400_000;
    const updatedButOldHit = rec({
      updatedAt: base,
      lastUsedAt: base - 90 * day,
      confidence: 1,
    });
    const stale = rec({ updatedAt: base - 90 * day, confidence: 1 });
    expect(memoryDecayScore(updatedButOldHit, base)).toBeGreaterThan(memoryDecayScore(stale, base));
    expect(Number.isFinite(memoryDecayScore(rec({ confidence: Number.NaN }), base))).toBe(true);
  });

  it('buildFrozenSnapshot 使用衰减排序并排除被取代记忆', async () => {
    const base = 1_700_000_000_000;
    const old = rec({ id: 'old', title: '旧记忆', updatedAt: base - 90 * 86_400_000, confidence: 0.2 });
    const fresh = rec({ id: 'fresh', title: '新记忆', updatedAt: base, confidence: 1 });
    const dead = rec({ id: 'dead', title: '被取代', updatedAt: base, supersededBy: 'fresh' });
    const fakeManager = {
      list: async () => [old, dead, fresh],
    } as unknown as MemoryManager;
    const snap = await buildFrozenSnapshot(fakeManager, base);
    expect(snap.memories.map((r) => r.id)).toEqual(['fresh', 'old']);
    expect(snap.systemPromptBlock).toContain('新记忆');
    expect(snap.systemPromptBlock).not.toContain('被取代');
    expect(snap.timestamp).toBe(base);
  });

  it('检索排除被取代记忆', () => {
    const recs = [
      rec({ id: 'a', title: 'Token 刷新', content: '旧方案' }),
      rec({ id: 'b', title: 'Token 刷新', content: '新方案', supersededBy: 'a' }),
    ];
    const out = searchMemories(recs, { depth: 'shallow', query: 'Token 刷新' });
    if (out.kind !== 'hits') throw new Error('expected hits');
    expect(out.hits.map((h) => h.record.id)).toEqual(['a']);
  });
});
