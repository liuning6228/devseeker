/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * MemoryStore —— 分类记忆存储层（W4 批次 2）
 *
 * 存储格式：每条记忆一行 JSON（JSONL），便于追加写、避免整表重写风险
 * 默认路径：
 * - workspace scope: `<workspaceRoot>/.devseeker/memories.jsonl`
 * - global scope:    `<os.homedir()>/.devseeker/memories.jsonl`
 *
 * 工具层不直接操作文件，全部经由 MemoryStore 方法。
 *
 * 并发（M6-1 · D-02）：同一文件可能被多个 MemoryStore 实例（panel / context-panel /
 * builtin-provider）与多个窗口同时写入。因此：
 * - 读：文件签名（mtime+size）变化即重新读盘，不再「只读一次」；
 * - 写：只把**本次变更**（upsert / remove）应用到「当前磁盘内容」上再原子写回，
 *   而不是用本实例的内存快照整表覆盖（否则会回滚别的实例刚写入的条目）；
 * - 同进程内按文件路径串行化，临时文件名带随机后缀，避免互相踩踏。
 */

import { promises as fs } from 'node:fs';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ALL_CATEGORIES, isValidCategory, isWritableCategory } from './categories.js';
import type { MemoryCategory } from './categories.js';
import type { MemoryRecord, MemoryScope } from './types.js';
import { normalizeMemoryRecordPaths } from './path-normalize.js';
import { withFileLock } from './file-lock.js';
import { scanMemoryFields } from './scan.js';
import { AgentError, ErrorCodes } from '../errors/index.js';
import type { Embedder } from '../index/embedder.js';

export interface MemoryStoreOptions {
  /** workspace scope 的根目录（可选；不提供则不支持 workspace 作用域） */
  workspaceRoot?: string;
  /** global scope 的根目录（默认 os.homedir()） */
  globalRoot?: string;
  /** 自定义文件名（默认 memories.jsonl） */
  fileName?: string;
  /** v1.8.0：可选 embedder，用于写入时自动计算 _embedding */
  embedder?: Embedder;
}

const DEFAULT_FILE = 'memories.jsonl';
const DEFAULT_DIR = '.devseeker';

/** 一次持久化只携带本次变更；`reset` 仅供 clear()（测试用） */
type PersistChange =
  | { kind: 'upsert'; record: MemoryRecord }
  | { kind: 'patch'; id: string; patch: MemoryUpdatePatch; now: number }
  | { kind: 'remove'; id: string }
  | { kind: 'hits'; ids: readonly string[]; now: number }
  | { kind: 'reset' };

export interface MemoryUpdatePatch {
  title?: string;
  content?: string;
  category?: string;
  keywords?: string[];
  confidence?: number;
  source?: string;
  supersededBy?: string | null;
}

/** 文件不存在时的签名 */
const MISSING_SIG = 'missing';

export class MemoryStore {
  private readonly workspaceRoot: string | undefined;
  private readonly workspacePath: string | undefined;
  private readonly globalPath: string;
  private readonly embedder: Embedder | undefined;
  /** 缓存：id → record */
  private records = new Map<string, MemoryRecord>();
  private loaded = false;
  /** M6-1 · 上次读/写后的文件签名：变化即说明有别的实例写过 */
  private readonly fileSigs = new Map<string, string>();

  constructor(opts: MemoryStoreOptions) {
    const file = opts.fileName ?? DEFAULT_FILE;
    this.workspaceRoot = opts.workspaceRoot;
    this.workspacePath = opts.workspaceRoot
      ? path.join(opts.workspaceRoot, DEFAULT_DIR, file)
      : undefined;
    const globalDir = opts.globalRoot ?? process.env.HOME ?? process.env.USERPROFILE ?? '.';
    this.globalPath = path.join(globalDir, DEFAULT_DIR, file);
    this.embedder = opts.embedder;
  }

  /**
   * 懒加载：按需读取两个 JSONL 文件到内存。
   * M6-1 · D-02：已加载后若磁盘签名变化（其他实例/窗口写过）则重新读盘。
   */
  async load(): Promise<void> {
    if (this.loaded && !(await this.diskChanged())) return;
    const all: MemoryRecord[] = [];
    if (this.workspacePath) {
      all.push(...(await readJsonl(this.workspacePath)));
    }
    all.push(...(await readJsonl(this.globalPath)));
    // 规范化 + 去重（以 id 为键，后者覆盖前者：workspace 在前，被 global 同 id 覆盖）
    const next = new Map<string, MemoryRecord>();
    for (const r of all) {
      if (!this.isValidRecord(r)) continue;
      // 工作区 JSONL 可能是手工编辑/迁移的不可信输入；不安全的记录不进入缓存与 prompt。
      if (scanMemoryFields(r)) continue;
      // 工作区迁移后，记忆里的旧绝对路径会让模型反复探测；加载时归一到当前根。
      const normalized = this.workspaceRoot && r.scope !== 'global'
        ? normalizeMemoryRecordPaths(r, this.workspaceRoot)
        : r;
      next.set(r.id, normalized);
    }
    this.records = next;
    for (const file of this.files()) {
      this.fileSigs.set(file, await fileSignature(file));
    }
    this.loaded = true;
  }

  /** 列出（按 scope/category 过滤，可选） */
  async list(filter?: { scope?: MemoryScope; category?: MemoryCategory }): Promise<MemoryRecord[]> {
    await this.load();
    const out: MemoryRecord[] = [];
    for (const r of this.records.values()) {
      if (filter?.scope && r.scope !== filter.scope) continue;
      if (filter?.category && r.category !== filter.category) continue;
      out.push(r);
    }
    // 按 updatedAt 倒序
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  async getById(id: string): Promise<MemoryRecord | undefined> {
    await this.load();
    return this.records.get(id);
  }

  /** 创建新记忆（同 scope/category 下标题或内容重复时自动合并，不产生重复记录） */
  async create(input: {
    title: string;
    content: string;
    category: string;
    keywords: string[];
    scope?: MemoryScope;
    confidence?: number;
    source?: string;
  }): Promise<MemoryRecord> {
    this.assertWritableCategory(input.category);
    this.assertField('title', input.title);
    this.assertField('content', input.content);
    const scope = input.scope ?? 'workspace';
    if (scope === 'workspace' && !this.workspacePath) {
      throw new AgentError({
        code: ErrorCodes.MEMORY_CATEGORY_NOT_WRITABLE,
        message: '未打开工作区，无法写入 workspace 作用域的记忆',
      });
    }
    // 去重与写入必须在同一把跨进程锁内完成，否则并发同标题 create 会各自判空后各写一条。
    return await this.withScopeLock(scope, async () => {
      await this.load();
      const duplicate = this.findDuplicate(scope, input.category, input.title, input.content);
      if (duplicate) {
        return this.mergeDuplicate(duplicate, { ...input, source: input.source ?? 'user' }, true);
      }
      const now = Date.now();
      const rec: MemoryRecord = {
        id: generateId(),
        title: input.title.trim(),
        content: input.content,
        category: input.category as MemoryCategory,
        keywords: normalizeKeywords(input.keywords),
        scope,
        createdAt: now,
        updatedAt: now,
        hitCount: 0,
        confidence: input.confidence ?? 1,
        source: input.source ?? 'user',
      };
      // v1.8.0：自动计算 embedding（非阻塞，失败静默跳过）
      await this.computeEmbedding(rec).catch(() => {});
      // v1.8.0：keywords 不足时自动从 content 提取关键术语
      if (rec.keywords.length <= 3) {
        const extracted = extractKeywords(rec.content);
        const merged = [...rec.keywords];
        for (const kw of extracted) {
          if (!merged.some((k) => k.toLowerCase() === kw.toLowerCase())) {
            merged.push(kw);
          }
        }
        rec.keywords = merged;
      }
      await this.persist(rec.scope, { kind: 'upsert', record: rec }, true);
      return rec;
    });
  }

  /**
   * 系统沉淀写入（P0 自动提炼专用）。
   * 与 create() 的区别：跳过 isWritableCategory 检查，允许写入 SYSTEM_CATEGORIES。
   * 仅供 BuiltinMemoryProvider 内部提炼逻辑使用，工具层不允许调用。
   */
  async createSystem(input: {
    title: string;
    content: string;
    category: string;
    keywords: string[];
    scope?: MemoryScope;
    confidence?: number;
    source?: string;
  }): Promise<MemoryRecord> {
    // 仅校验类别合法性，不校验是否可写（系统沉淀类别允许写入）
    if (!isValidCategory(input.category)) {
      throw new AgentError({
        code: ErrorCodes.MEMORY_CATEGORY_INVALID,
        message: `非法类别 "${input.category}"。合法类别：${ALL_CATEGORIES.join(', ')}`,
      });
    }
    this.assertField('title', input.title);
    this.assertField('content', input.content);
    const scope = input.scope ?? 'workspace';
    if (scope === 'workspace' && !this.workspacePath) {
      throw new AgentError({
        code: ErrorCodes.MEMORY_CATEGORY_NOT_WRITABLE,
        message: '未打开工作区，无法写入 workspace 作用域的记忆',
      });
    }
    return await this.withScopeLock(scope, async () => {
      await this.load();
      const duplicate = this.findDuplicate(scope, input.category, input.title, input.content);
      if (duplicate) {
        return this.mergeDuplicate(duplicate, { ...input, source: input.source ?? 'extraction' }, true);
      }
      const now = Date.now();
      const rec: MemoryRecord = {
        id: generateId(),
        title: input.title.trim(),
        content: input.content,
        category: input.category as MemoryCategory,
        keywords: normalizeKeywords(input.keywords),
        scope,
        createdAt: now,
        updatedAt: now,
        hitCount: 0,
        confidence: input.confidence ?? 1,
        source: input.source ?? 'extraction',
      };
      // 自动计算 embedding（非阻塞）
      await this.computeEmbedding(rec).catch(() => {});
      // keywords 不足时自动补充
      if (rec.keywords.length <= 3) {
        const extracted = extractKeywords(rec.content);
        const merged = [...rec.keywords];
        for (const kw of extracted) {
          if (!merged.some((k) => k.toLowerCase() === kw.toLowerCase())) {
            merged.push(kw);
          }
        }
        rec.keywords = merged;
      }
      await this.persist(rec.scope, { kind: 'upsert', record: rec }, true);
      return rec;
    });
  }

  /** WP-09 · 记录检索命中（累计 hitCount / lastUsedAt，语义写入不改变 updatedAt） */
  async recordHits(ids: readonly string[], now = Date.now()): Promise<void> {
    if (!ids || ids.length === 0) return;
    await this.load();
    const unique = Array.from(new Set(ids));
    const byScope = new Map<MemoryScope, string[]>();
    for (const id of unique) {
      const existing = this.records.get(id);
      if (!existing) continue;
      const list = byScope.get(existing.scope) ?? [];
      list.push(id);
      byScope.set(existing.scope, list);
    }
    // 每个文件只做一次读-改-写；在队列内基于磁盘当前 hitCount 叠加，
    // 避免同一搜索返回多个命中时逐条全量重写与丢更新。
    for (const [scope, scopeIds] of byScope) {
      await this.persist(scope, { kind: 'hits', ids: scopeIds, now });
    }
  }

  private findDuplicate(
    scope: MemoryScope,
    category: string,
    title: string,
    content: string,
  ): MemoryRecord | undefined {
    const titleKey = normalizeKey(title);
    const contentKey = normalizeKey(content);
    for (const r of this.records.values()) {
      if (r.supersededBy) continue;
      if (r.scope !== scope || r.category !== category) continue;
      if (titleKey && normalizeKey(r.title) === titleKey) return r;
      if (contentKey.length >= 8 && normalizeKey(r.content) === contentKey) return r;
    }
    return undefined;
  }

  private async mergeDuplicate(
    existing: MemoryRecord,
    input: {
      title: string;
      content: string;
      keywords: string[];
      confidence?: number;
      source?: string;
    },
    alreadyLocked = false,
  ): Promise<MemoryRecord> {
    const next: MemoryRecord = { ...existing };
    let changed = false;
    const incomingContent = input.content.trim();
    const existingContent = existing.content.trim();
    if (incomingContent && incomingContent !== existingContent) {
      // 合并而不是覆盖：两条事实若只有标题相同，直接替换会丢历史信息。
      // 若一方包含另一方，保留更完整的那条，避免重复追加。
      if (existingContent && existingContent.includes(incomingContent)) {
        // no-op
      } else if (!existingContent || incomingContent.includes(existingContent)) {
        next.content = input.content;
        changed = true;
      } else {
        next.content = `${existing.content.trimEnd()}\n${input.content.trimStart()}`;
        changed = true;
      }
    }
    // provenance 优先级：用户显式写入 > 其他非提取来源 > extraction。
    // 旧实现无条件用 incoming 覆盖，自动提炼可能把用户手工维护的 source 降级。
    const preferredSource =
      input.source === 'user'
        ? 'user'
        : (existing.source && existing.source !== 'extraction'
            ? existing.source
            : (input.source ?? existing.source));
    if (preferredSource && preferredSource !== existing.source) {
      next.source = preferredSource;
      changed = true;
    }
    const mergedKeywords = normalizeKeywords([...existing.keywords, ...input.keywords]);
    if (mergedKeywords.length > 0 && mergedKeywords.join('\u0000') !== existing.keywords.join('\u0000')) {
      next.keywords = mergedKeywords;
      changed = true;
    }
    if (input.confidence !== undefined) {
      const c = Math.max(0, Math.min(1, input.confidence));
      if (c !== existing.confidence) { next.confidence = c; changed = true; }
    }
    if (!changed) return existing;
    next.updatedAt = Math.max(Date.now(), existing.updatedAt + 1);
    if (next.content !== existing.content || next.title !== existing.title) {
      await this.computeEmbedding(next).catch(() => {});
    }
    await this.persist(next.scope, { kind: 'upsert', record: next }, alreadyLocked);
    return next;
  }

  /** 更新已有记忆（按 id） */
  async update(
    id: string,
    patch: MemoryUpdatePatch,
  ): Promise<MemoryRecord> {
    await this.load();
    const existing = this.records.get(id);
    if (!existing) {
      throw new AgentError({
        code: ErrorCodes.MEMORY_ID_NOT_FOUND,
        message: `记忆 id 不存在：${id}`,
      });
    }
    // 系统沉淀类别对工具层只读；更新时也必须校验原类别，避免通过 patch 绕过。
    this.assertWritableCategory(existing.category);
    if (patch.category !== undefined) {
      this.assertWritableCategory(patch.category);
    }
    if (patch.title !== undefined) {
      this.assertField('title', patch.title);
    }
    if (patch.content !== undefined) {
      this.assertField('content', patch.content);
    }
    // 补丁在跨进程锁内应用到磁盘上的最新记录：不同进程同时改标题/正文/关键词时
    // 不会用旧缓存整条覆盖对方的字段。
    await this.persist(existing.scope, {
      kind: 'patch',
      id,
      patch,
      now: Date.now(),
    });
    const updated = this.records.get(id);
    if (!updated) {
      throw new AgentError({
        code: ErrorCodes.MEMORY_ID_NOT_FOUND,
        message: `记忆 id 已被其他实例删除：${id}`,
      });
    }
    return updated;
  }

  /** 删除记忆 */
  async remove(id: string): Promise<void> {
    await this.load();
    const existing = this.records.get(id);
    if (!existing) {
      throw new AgentError({
        code: ErrorCodes.MEMORY_ID_NOT_FOUND,
        message: `记忆 id 不存在：${id}`,
      });
    }
    this.assertWritableCategory(existing.category);
    await this.persist(existing.scope, { kind: 'remove', id });
  }

  /** 清空（测试用） */
  async clear(): Promise<void> {
    this.records.clear();
    this.loaded = true;
    await this.persist('workspace', { kind: 'reset' }).catch(() => {});
    await this.persist('global', { kind: 'reset' }).catch(() => {});
  }

  // ─────────── internals ───────────

  private assertWritableCategory(c: string): void {
    if (!isValidCategory(c)) {
      throw new AgentError({
        code: ErrorCodes.MEMORY_CATEGORY_INVALID,
        message: `非法类别 "${c}"。合法类别：${ALL_CATEGORIES.join(', ')}`,
      });
    }
    if (!isWritableCategory(c)) {
      throw new AgentError({
        code: ErrorCodes.MEMORY_CATEGORY_NOT_WRITABLE,
        message: `类别 "${c}" 属于系统沉淀，工具层不允许写入`,
      });
    }
  }

  private assertField(name: 'title' | 'content', v: string): void {
    if (typeof v !== 'string' || !v.trim()) {
      throw new AgentError({
        code: ErrorCodes.TOOL_ARGS_INVALID,
        message: `${name} 不能为空`,
      });
    }
  }

  private files(): string[] {
    return this.workspacePath ? [this.workspacePath, this.globalPath] : [this.globalPath];
  }

  private async diskChanged(): Promise<boolean> {
    for (const file of this.files()) {
      if ((await fileSignature(file)) !== (this.fileSigs.get(file) ?? MISSING_SIG)) return true;
    }
    return false;
  }

  /** v1.8.0：计算记忆的 embedding 向量 */
  private async computeEmbedding(rec: MemoryRecord): Promise<void> {
    await computeEmbeddingForRecord(rec, this.embedder);
  }

  private isValidRecord(r: unknown): r is MemoryRecord {
    if (!r || typeof r !== 'object') return false;
    const rr = r as Partial<MemoryRecord>;
    return (
      typeof rr.id === 'string' &&
      typeof rr.title === 'string' &&
      typeof rr.content === 'string' &&
      typeof rr.category === 'string' &&
      Array.isArray(rr.keywords) &&
      (rr.scope === 'workspace' || rr.scope === 'global') &&
      typeof rr.createdAt === 'number' &&
      typeof rr.updatedAt === 'number' &&
      isValidCategory(rr.category)
    );
  }

  /**
   * 把一次变更写入某 scope 对应的 JSONL（原子写）。
   *
   * M6-1 · D-02：以「当前磁盘内容」为基准应用本次变更，而不是用内存快照整表覆盖：
   * - upsert：磁盘上同 id 的 `updatedAt` 更新时保留磁盘版本（更新者胜）
   * - remove：只删除该 id，不会连带回滚别的实例刚写入的条目
   * - 不在磁盘上且不是本次变更的缓存条目视为已被别处删除，不会被复活
   * 写完用合并结果刷新本实例该 scope 的缓存。失败时缓存保持不变。
   */
  private async persist(
    scope: MemoryScope,
    change: PersistChange,
    alreadyLocked = false,
  ): Promise<boolean> {
    const file = scope === 'workspace' ? this.workspacePath : this.globalPath;
    if (!file) return false;
    const body = async (): Promise<boolean> => {
        let tmpFile: string | undefined;
        let applied = true;
        try {
          await fs.mkdir(path.dirname(file), { recursive: true });

          const merged = new Map<string, MemoryRecord>();
          let invalidLines: string[] = [];
          if (change.kind !== 'reset') {
            const disk = await readJsonlDetailed(file);
            invalidLines = disk.invalidLines;
            for (const r of disk.records) {
              if (this.isValidRecord(r) && r.scope === scope) {
                merged.set(r.id, r);
              } else if (!this.isValidRecord(r)) {
                // 坏记录不静默丢弃：写入旁路 quarantine 文件，主文件继续前进。
                invalidLines.push(JSON.stringify(r));
              }
            }
          }
          if (change.kind === 'upsert') {
            const onDisk = merged.get(change.record.id);
            if (!onDisk || onDisk.updatedAt <= change.record.updatedAt) {
              merged.set(change.record.id, change.record);
            } else {
              // 磁盘上有更新版本：不静默丢弃调用方变更，调用方可根据 false 重试/重读。
              applied = false;
            }
          } else if (change.kind === 'patch') {
            const current = merged.get(change.id);
            if (!current) {
              applied = false;
            } else {
              // 在锁内把 patch 应用到磁盘最新记录；并发修改不同字段不会互相覆盖。
              const { record: next, contentChanged } = applyUpdatePatch(
                current,
                change.patch,
                change.now,
              );
              if (contentChanged) {
                // embedding 调用在锁内完成：保证落盘记录与向量一致；失败则保留无向量记录。
                await this.computeEmbedding(next).catch(() => {});
              }
              merged.set(change.id, next);
            }
          } else if (change.kind === 'remove') {
            merged.delete(change.id);
          } else if (change.kind === 'hits') {
            const idSet = new Set(change.ids);
            for (const [id, rec] of merged) {
              if (!idSet.has(id)) continue;
              merged.set(id, {
                ...rec,
                hitCount: (rec.hitCount ?? 0) + 1,
                lastUsedAt: Math.max(rec.lastUsedAt ?? 0, change.now),
              });
            }
          }

          if (invalidLines.length > 0) {
            // 先落 quarantine，再覆盖主文件；quarantine 写失败则主文件保持不变。
            const quarantine = file.replace(/\.jsonl$/i, '.invalid.jsonl');
            await fs.mkdir(path.dirname(quarantine), { recursive: true });
            await fs.appendFile(quarantine, `${invalidLines.join('\n')}\n`, 'utf-8');
          }

          const lines = Array.from(merged.values(), (r) => JSON.stringify(r));
          const body = lines.join('\n') + (lines.length > 0 ? '\n' : '');

          // 原子写：tempfile → writeSync → fsync → rename（同文件系统原子操作）
          // 临时名带随机后缀：同进程多实例 / 多进程并发时不会写到同一个 tmp
          tmpFile = path.join(
            path.dirname(file),
            `.tmp_${path.basename(file)}_${process.pid}_${Math.random().toString(36).slice(2, 10)}`,
          );
          const fd = fsSync.openSync(tmpFile, 'w');
          try {
            fsSync.writeFileSync(fd, body, 'utf-8');
            fsSync.fsyncSync(fd);
          } finally {
            fsSync.closeSync(fd);
          }
          // Windows 下目标文件可能被短暂占用（刚关闭的句柄/杀软扫描），rename 会瞬时
          // 报 EPERM/EBUSY；做有限退避重试，避免一次抖动就抛“记忆持久化失败”。
          await renameWithRetry(tmpFile, file);
          tmpFile = undefined;

          // 刷新本 scope 缓存：顺带吸收其他实例的写入，并保持工作区路径归一化
          for (const [id, r] of this.records) {
            if (r.scope === scope) this.records.delete(id);
          }
          for (const r of merged.values()) {
            if (scanMemoryFields(r)) continue;
            const normalized = this.workspaceRoot && r.scope !== 'global'
              ? normalizeMemoryRecordPaths(r, this.workspaceRoot)
              : r;
            this.records.set(r.id, normalized);
          }
          this.fileSigs.set(file, await fileSignature(file));
          return applied;
        } catch (e) {
          if (tmpFile) await fs.unlink(tmpFile).catch(() => {});
          throw new AgentError({
            code: ErrorCodes.MEMORY_STORE_CORRUPTED,
            message: `记忆持久化失败：${(e as Error).message}`,
            cause: e,
          });
        }
    };
    if (alreadyLocked) return await body();
    return await withFileQueue(file, async () => {
      // 跨进程互斥：同进程由 withFileQueue 串行，跨 VS Code 窗口由 .lock 文件互斥。
      return await withFileLock(file, body);
    });
  }

  /** 在进程内队列 + 跨进程文件锁内执行一个 scope 的读-判重-写事务 */
  private async withScopeLock<T>(
    scope: MemoryScope,
    fn: () => Promise<T>,
  ): Promise<T> {
    const file = scope === 'workspace' ? this.workspacePath : this.globalPath;
    if (!file) return await fn();
    return await withFileQueue(file, async () =>
      await withFileLock(file, fn));
  }
}

// ─────────── helpers ───────────

function applyUpdatePatch(
  existing: MemoryRecord,
  patch: MemoryUpdatePatch,
  now: number,
): { record: MemoryRecord; contentChanged: boolean } {
  const next: MemoryRecord = { ...existing };
  if (patch.category !== undefined) next.category = patch.category as MemoryCategory;
  if (patch.title !== undefined) next.title = patch.title.trim();
  if (patch.content !== undefined) next.content = patch.content;
  if (patch.keywords !== undefined) next.keywords = normalizeKeywords(patch.keywords);
  if (patch.confidence !== undefined) {
    next.confidence = Math.max(0, Math.min(1, patch.confidence));
  }
  if (patch.source !== undefined) next.source = patch.source;
  if (patch.supersededBy !== undefined) {
    if (patch.supersededBy === null) delete next.supersededBy;
    else next.supersededBy = patch.supersededBy;
  }
  const contentChanged = patch.content !== undefined || patch.title !== undefined;
  if (contentChanged) {
    // 内容已变更，旧向量不能继续用于深度检索；下面在锁内重算，失败则保持无向量。
    delete next._embedding;
  }
  next.updatedAt = Math.max(now, existing.updatedAt + 1);
  return { record: next, contentChanged };
}

function normalizeKey(text: string): string {
  return String(text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** M6-1 · 同进程内按文件串行化读-合并-写（跨 MemoryStore 实例共享） */
const fileQueues = new Map<string, Promise<void>>();

async function withFileQueue<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(file);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const prev = fileQueues.get(key) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  fileQueues.set(key, tail);
  try {
    return await run;
  } finally {
    if (fileQueues.get(key) === tail) fileQueues.delete(key);
  }
}

/** 文件签名（mtime + size）；不存在返回 MISSING_SIG */
async function fileSignature(file: string): Promise<string> {
  try {
    const st = await fs.stat(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return MISSING_SIG;
  }
}

/** Windows 下 rename 可能因目标被瞬时占用报 EPERM/EBUSY：有限退避重试 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  const delaysMs = [10, 30, 80, 150];
  for (let attempt = 0; ; attempt++) {
    try {
      fsSync.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < delaysMs.length) {
        await new Promise((r) => setTimeout(r, delaysMs[attempt]));
        continue;
      }
      throw e;
    }
  }
}

interface JsonlReadResult {
  records: MemoryRecord[];
  /** 无法解析的原始行（后续写入时 quarantine，不能静默丢） */
  invalidLines: string[];
}

async function readJsonlDetailed(file: string): Promise<JsonlReadResult> {
  let content: string;
  try {
    content = await fs.readFile(file, 'utf-8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { records: [], invalidLines: [] };
    throw new AgentError({
      code: ErrorCodes.MEMORY_STORE_CORRUPTED,
      message: `读取记忆文件失败 ${file}：${(e as Error).message}`,
      cause: e,
    });
  }
  const records: MemoryRecord[] = [];
  const invalidLines: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      records.push(JSON.parse(s) as MemoryRecord);
    } catch {
      invalidLines.push(s);
    }
  }
  return { records, invalidLines };
}

async function readJsonl(file: string): Promise<MemoryRecord[]> {
  return (await readJsonlDetailed(file)).records;
}

/** v1.8.0：计算记忆内容的 embedding（非阻塞，失败静默） */
async function computeEmbeddingForRecord(
  rec: MemoryRecord,
  embedder?: Embedder,
): Promise<void> {
  if (!embedder || !rec.content) return;
  try {
    const result = await embedder.embed([`${rec.title}: ${rec.content}`], { kind: 'passage' });
    if (result.vectors.length > 0) {
      rec._embedding = result.vectors[0];
    }
  } catch {
    // embedding 失败静默跳过（旧记录/无 embedder 时正常退化）
  }
}

/**
 * v1.8.0：从文本中提取 Top-5 关键词（轻量词频，零依赖）。
 * - 中文按单字 unigram 拆
 * - 英文按 [a-zA-Z0-9_]+ tokenize
 * - 过滤中英停用词，按 TF 降序取 Top-5
 */
export function extractKeywords(text: string, maxCount = 5): string[] {
  if (!text) return [];
  const freq = new Map<string, number>();

  // 英文 tokenize
  const enTokens = text.match(/[a-zA-Z0-9_]+/g) ?? [];
  for (const t of enTokens) {
    const lc = t.toLowerCase();
    if (lc.length < 3 || ENGLISH_STOPWORDS.has(lc)) continue;
    freq.set(lc, (freq.get(lc) ?? 0) + 1);
  }

  // 中文 unigram（长度 ≥ 2 的连续中文字符的 2-gram）
  const zhChars = text.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g) ?? [];
  for (const chunk of zhChars) {
    if (chunk.length < 2) continue;
    for (let i = 0; i < chunk.length - 1; i++) {
      const bigram = chunk.slice(i, i + 2);
      if (CHINESE_STOPWORDS.has(bigram)) continue;
      freq.set(bigram, (freq.get(bigram) ?? 0) + 1);
    }
  }

  // 取 Top-5
  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxCount)
    .map(([k]) => k);
}

/** 英文停用词（常用 100+） */
const ENGLISH_STOPWORDS = new Set([
  'the','a','an','and','or','but','in','on','at','to','for','of','with','by',
  'from','as','is','it','its','this','that','are','was','were','be','been',
  'being','have','has','had','do','does','did','will','would','could','should',
  'may','might','shall','can','not','no','nor','if','so','up','down','out',
  'off','over','under','again','further','then','once','here','there','when',
  'where','why','how','all','each','every','both','few','more','most','other',
  'some','such','only','own','same','too','very','just','about','above',
  'after','before','between','through','during','without','within','along',
  'around','because','until','while','get','got','make','made','use','used',
  'set','put','take','go','come','see','know','like','well','way','new','now',
  'one','two','also','much','many','still','even','back','here','into','than',
]);

/** 中文停用词（高频虚词） */
const CHINESE_STOPWORDS = new Set([
  '的','了','在','是','我','有','和','就','不','人','都','一','个','上','也',
  '很','到','说','要','去','你','会','着','没有','看','好','自己','这','他',
  '她','它','们','那','些','什么','怎么','因为','所以','如果','虽然','但是',
  '可以','这个','那个','这些','那些','已经','正在','之后','之前','关于',
  '对于','通过','使用','进行','包括','其中','以及','或者','不是','就是',
  '还是','只是','但是','然而','因此','而且','并且','或者','虽然','尽管',
  '无论','不过','否则','假如','除非','因为','由于','所以','于是',
]);

function normalizeKeywords(kws: string[] | undefined): string[] {
  if (!Array.isArray(kws)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of kws) {
    if (typeof k !== 'string') continue;
    const t = k.trim();
    if (!t) continue;
    const lc = t.toLowerCase();
    if (seen.has(lc)) continue;
    seen.add(lc);
    out.push(t);
  }
  return out;
}

function generateId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `mem_${ts}_${rand}`;
}
