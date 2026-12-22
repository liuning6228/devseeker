/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 方案 A · 行内补全（ghost text）
 *
 * 分层：
 * - `CompletionEngine`：**不依赖 vscode 运行时**（只用鸭子类型的最小 Document/Position/Token），
 *   依赖全部从构造函数注入 → 可白盒单测（A1~A10）。补全的一切"手艺"都在这层。
 * - `registerInlineCompletion(context)`：薄适配 —— 把 `vscode.InlineCompletionItemProvider`
 *   接到引擎上，并在配置变化时**注册/注销 provider 本身**（关掉即零开销，不是回调里 return）。
 *
 * 三条硬约束（与路线原则一致）：
 * 1. 默认关：`devSeeker.general.completions` 默认 false，关着时 provider 根本不注册；
 * 2. 失败静默：任何异常/超时/限流都只写 debug 日志，不弹任何 UI 打断输入；
 * 3. 不做乐观显示：拿不到合法补全就返回 undefined（返回空串会吞掉 Tab）。
 *
 * 关键取舍（依据见方案 §A.3）：不用 FIM 特殊 token（DeepSeek FIM 走 `/beta/completions`，
 * 与 `IProvider` 抽象不兼容），改用 chat 形式把前后缀拼进 user 消息 + `temperature: 0`。
 * 必须显式 `thinking:'off'` / `reasoningEffort:'low'`：不传会走 Provider 自身配置，
 * 用户把该档配成 reasoner 时 128 token 会在 reasoning 阶段烧完，补全恒为空。
 */

import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { getLogger } from '../infra/logger.js';
import { getProviderRegistry } from '../providers/registry.js';
import { getLevelProviderId, type ProviderType } from '../providers/model-config.js';
import type { CreateMessageOptions, Message } from '../providers/types.js';
import type { IProvider } from '../providers/base.js';
import { getCostTrackerRef } from '../core/cost/shared.js';
import { readGeneralPrefs } from './general-prefs.js';
import type { WritableConfig } from './general-prefs.js';

const log = getLogger('inline-completion');

// ─────────── 配置 ───────────

export interface CompletionConfig {
  /** 总开关（`devSeeker.general.completions`） */
  enabled: boolean;
  /** 用哪一档模型（默认 2 = 备选档，避免补全抢占主力档配额） */
  modelLevel: 1 | 2 | 3;
  maxTokens: number;
  debounceMs: number;
  timeoutMs: number;
  /** false = 只保留首个非空行（默认 false，多行灰影更容易打断输入） */
  multiLine: boolean;
  maxPrefixLines: number;
  maxSuffixLines: number;
}

/** 与 package.json 的 default 严格一致 */
export const COMPLETION_DEFAULTS: Readonly<CompletionConfig> = {
  enabled: false,
  modelLevel: 2,
  maxTokens: 128,
  debounceMs: 300,
  timeoutMs: 1500,
  multiLine: false,
  maxPrefixLines: 60,
  maxSuffixLines: 20,
};

/** 前缀字符硬限（行数限制之外的第二道闸门，防超大文件把 prompt 撑爆） */
export const MAX_PREFIX_CHARS = 6000;
/** 后缀字符硬限 */
export const MAX_SUFFIX_CHARS = 2000;
/** import 头只扫前 60 行（与 `extension.ts` 的 inlineEdit 上下文提取同口径） */
export const IMPORT_SCAN_LINES = 60;
/** 无凭证/限流后的静默窗口 */
export const NO_CREDENTIAL_COOLDOWN_MS = 60_000;

/** 连续 3 次可重试失败后的冷却时长（到期自动恢复，不永久停用） */
export const FAILURE_COOLDOWN_MS = 10 * 60_000;

type Getter = (key: string, dflt?: unknown) => unknown;

/** 从 `getConfiguration('devSeeker')` 读出补全配置（缺键走 `COMPLETION_DEFAULTS`） */
export function readCompletionConfig(get: Getter): CompletionConfig {
  const num = (key: string, dflt: number): number => {
    const v = get(key, dflt);
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : dflt;
  };
  const level = num('completion.modelLevel', COMPLETION_DEFAULTS.modelLevel);
  return {
    enabled: Boolean(get('general.completions', COMPLETION_DEFAULTS.enabled)),
    modelLevel: (level === 1 || level === 3 ? level : 2) as 1 | 2 | 3,
    maxTokens: Math.max(1, num('completion.maxTokens', COMPLETION_DEFAULTS.maxTokens)),
    debounceMs: num('completion.debounceMs', COMPLETION_DEFAULTS.debounceMs),
    timeoutMs: Math.max(1, num('completion.timeoutMs', COMPLETION_DEFAULTS.timeoutMs)),
    multiLine: Boolean(get('completion.multiLine', COMPLETION_DEFAULTS.multiLine)),
    maxPrefixLines: Math.max(1, num('completion.maxPrefixLines', COMPLETION_DEFAULTS.maxPrefixLines)),
    maxSuffixLines: Math.max(0, num('completion.maxSuffixLines', COMPLETION_DEFAULTS.maxSuffixLines)),
  };
}

// ─────────── 鸭子类型（便于单测注入假 document / 假 token） ───────────

export interface DocLike {
  uri?: { fsPath?: string };
  fileName?: string;
  languageId: string;
  version: number;
  lineCount: number;
  lineAt(line: number): { text: string };
}

export interface PosLike {
  line: number;
  character: number;
}

export interface TokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

// ─────────── 上下文构建（A1） ───────────

export interface ContextSlices {
  prefix: string;
  suffix: string;
  imports: string;
}

const importLineRe = /^\s*(?:import\s|from\s|require\s*\(|use\s+|using\s+|#include\s)/;
const importStopRe = /^\s*(?:import|from|require|use|using|#include|\/\/|\/\*|\*|#)/;

/** 提取文件头部的 import/require 块（与 `extension.ts` inlineEdit 的提取规则一致） */
export function extractImports(doc: DocLike, maxLines = IMPORT_SCAN_LINES): string {
  const lines: string[] = [];
  const end = Math.min(doc.lineCount, maxLines);
  for (let i = 0; i < end; i++) {
    const text = doc.lineAt(i).text;
    if (importLineRe.test(text)) {
      lines.push(text);
      continue;
    }
    // 已经收集到 import 后，遇到第一条"非空且非注释"的行就停止（import 块结束）
    if (lines.length > 0 && text.trim() && !importStopRe.test(text)) break;
  }
  return lines.join('\n');
}

/**
 * 按行数与字符数双限截断前后缀。
 *
 * 前缀取 `[line - maxPrefixLines, cursor]`，再**从尾部**截到 `MAX_PREFIX_CHARS`
 * （越靠近光标的内容越重要）；后缀取 `[cursor, line + maxSuffixLines]`，再**从头部**截。
 */
export function collectContext(doc: DocLike, pos: PosLike, cfg: CompletionConfig): ContextSlices {
  const line = Math.min(Math.max(0, pos.line), Math.max(0, doc.lineCount - 1));
  const current = doc.lineAt(line).text;
  const char = Math.min(Math.max(0, pos.character), current.length);

  const firstLine = Math.max(0, line - cfg.maxPrefixLines);
  const head: string[] = [];
  for (let i = firstLine; i < line; i++) head.push(doc.lineAt(i).text);
  head.push(current.slice(0, char));

  const tail: string[] = [current.slice(char)];
  const lastLine = Math.min(doc.lineCount - 1, line + cfg.maxSuffixLines);
  for (let i = line + 1; i <= lastLine; i++) tail.push(doc.lineAt(i).text);

  let prefix = head.join('\n');
  if (prefix.length > MAX_PREFIX_CHARS) prefix = prefix.slice(prefix.length - MAX_PREFIX_CHARS);
  let suffix = tail.join('\n');
  if (suffix.length > MAX_SUFFIX_CHARS) suffix = suffix.slice(0, MAX_SUFFIX_CHARS);

  return { prefix, suffix, imports: extractImports(doc) };
}

const SYSTEM_PROMPT = [
  'You are a code completion engine inside an IDE.',
  'Continue the code at the <CURSOR> marker.',
  'Output ONLY the code that belongs at the cursor — no explanations, no markdown fences, no repetition of existing code.',
  'Match the surrounding indentation and keep the existing comment language.',
  'If nothing should be inserted, output nothing at all.',
].join('\n');

/** 拼出补全请求（A1：`<<<CURSOR>>>` 必须落在前后缀交界处） */
export function buildCompletionPrompt(
  doc: DocLike,
  pos: PosLike,
  cfg: CompletionConfig,
): { messages: Message[]; slices: ContextSlices } {
  const slices = collectContext(doc, pos, cfg);
  const path = doc.uri?.fsPath ?? doc.fileName ?? 'untitled';
  const parts = [`<file path="${path}" lang="${doc.languageId}">`];
  if (slices.imports) parts.push(slices.imports, '');
  parts.push(slices.prefix, '<<<CURSOR>>>', slices.suffix, '</file>');
  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: parts.join('\n') },
    ],
    slices,
  };
}

// ─────────── 后处理（A6 / A7 / A8） ───────────

/** 去掉模型习惯性包的 ``` 围栏（未包则原样返回） */
export function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[^\n`]*\n([\s\S]*?)\n?```$/.exec(trimmed);
  if (fenced) return fenced[1];
  // 只开不闭的围栏也算脏输出
  const openOnly = /^```[^\n`]*\n([\s\S]*)$/.exec(trimmed);
  if (openOnly) return openOnly[1];
  return text;
}

/** 逐行去尾空白 + 整体去尾空白 */
export function trimTrailingWhitespace(text: string): string {
  return text
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\s+$/, '');
}

/** 光标左侧已输入的标识符尾巴（`cons|ole` → `cons`） */
export function trailingWord(linePrefix: string): string {
  return /[A-Za-z0-9_$]+$/.exec(linePrefix)?.[0] ?? '';
}

/**
 * 计算 range 左移量（A8）。
 *
 * 模型常见行为是把光标左边的半截单词也重打一遍（`cons` + `console.log()`），
 * 若 range 用默认的 `Range(position, position)`，结果会拼成 `consconsole.log()`。
 * 这里按"补全文本以已输入串开头"判定重复，返回重复长度；调用方据此把 range 左移，
 * 同时 `insertText` 仍用完整文本（用户看到的不是被裁掉半截的鬼影）。
 */
export function duplicateHeadLength(text: string, linePrefix: string): number {
  const word = trailingWord(linePrefix);
  return word && text.startsWith(word) ? word.length : 0;
}

export interface CleanedCompletion {
  text: string;
  /** range 需要左移的字符数（0 = 纯插入） */
  replaceLength: number;
}

/** 清洗模型输出；返回 undefined 表示"不该显示补全" */
export function postProcess(
  raw: string,
  linePrefix: string,
  multiLine: boolean,
): CleanedCompletion | undefined {
  const unescaped = raw.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  const unfenced = stripCodeFence(unescaped);
  const deduped = unfenced.replace(/^\n+/, '');
  let text = trimTrailingWhitespace(deduped);
  if (!text) return undefined;

  if (!multiLine) {
    const first = text.split('\n').find((l) => l.trim().length > 0);
    if (!first) return undefined;
    text = first.trimEnd();
  }
  if (!text.trim()) return undefined;

  return { text, replaceLength: duplicateHeadLength(text, linePrefix) };
}

// ─────────── 缓存（A4） ───────────

export class LruCache<V> {
  private readonly map = new Map<string, V>();
  constructor(private readonly capacity = 64) {}

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (hit === undefined) return undefined;
    // 命中即刷新为最近使用
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

// ─────────── 引擎 ───────────

export interface ResolvedCompletionProvider {
  provider: IProvider;
  /** `hasUsableCredentials(provider.id)` 的结果（Ollama 恒 true） */
  usable: boolean;
  /** 实际使用的模型名（用于成本分项） */
  model?: string;
}

export interface CompletionEngineDeps {
  /** 解析"本次该用哪个 provider"；返回 undefined = 没有任何可用 provider */
  resolveProvider(cfg: CompletionConfig): ResolvedCompletionProvider | undefined;
  getConfig(): CompletionConfig;
  now?(): number;
  /** 记账入口；缓存命中/被取消时不应调用（A3/A4 断言点） */
  record?(info: {
    provider: IProvider;
    model?: string;
    promptTokens: number;
    completionTokens: number;
  }): void;
  /** 状态栏一次性提示（限流停用等），默认走 vscode.window */
  notify?(text: string): void;
}

export interface ProvideExtras {
  /** 触发方式；`Invoke` 手动触发时放宽 debounce */
  triggerKind?: 'invoke' | 'automatic';
}

export interface ProvidedCompletion {
  text: string;
  replaceLength: number;
}

function sleep(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, ms));
}

export class CompletionEngine {
  private readonly cache = new LruCache<ProvidedCompletion>(64);
  private readonly docGen = new Map<string, number>();
  private readonly now: () => number;
  /** 无凭证/上游不可用时的静默截止时间 */
  private disabledUntil = 0;
  /** 限流退避截止时间 */
  private pausedUntil = 0;
  /** 连续可重试失败次数（>=3 → 冷却一段时间，见 `FAILURE_COOLDOWN_MS`） */
  private failureStreak = 0;

  constructor(private readonly deps: CompletionEngineDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** 供单测断言/重置内部状态 */
  get state(): { disabledUntil: number; pausedUntil: number; failureStreak: number; cacheSize: number } {
    return {
      disabledUntil: this.disabledUntil,
      pausedUntil: this.pausedUntil,
      failureStreak: this.failureStreak,
      cacheSize: this.cache.size,
    };
  }

  resetSession(): void {
    this.disabledUntil = 0;
    this.pausedUntil = 0;
    this.failureStreak = 0;
    this.cache.clear();
    this.docGen.clear();
  }

  /**
   * 主入口。**永不抛错**（异常在内部吞掉并返回 undefined）：
   * provider 内抛出的同步异常会被 VS Code 静默吞掉，表现为"补全偶尔完全不出现且无任何线索"。
   */
  async provide(
    doc: DocLike,
    pos: PosLike,
    token: TokenLike,
    extras: ProvideExtras = {},
  ): Promise<ProvidedCompletion | undefined> {
    const cfg = this.deps.getConfig();
    if (!cfg.enabled) return undefined;

    const linePrefix = doc.lineAt(pos.line).text.slice(0, pos.character);
    if (isCommentOrUnbalancedQuote(linePrefix)) return undefined;

    const key = doc.uri?.fsPath ?? doc.fileName ?? 'untitled';
    const gen = (this.docGen.get(key) ?? 0) + 1;
    this.docGen.set(key, gen);

    const v0 = doc.version;
    const debounce = extras.triggerKind === 'invoke' ? 0 : cfg.debounceMs;
    try {
      await sleep(debounce);
      // 双重校验：防 debounce 期间文本已改 / 调用已被更新的请求顶掉
      if (token.isCancellationRequested) return undefined;
      if (this.docGen.get(key) !== gen) return undefined;
      if (doc.version !== v0) return undefined;

      const cacheKey = this.cacheKey(doc, pos, linePrefix, cfg);
      const hit = this.cache.get(cacheKey);
      if (hit) return hit; // 命中直接返回：不发请求、不计费（避免撤销/重做反复计费）

      const resolved = this.resolveUsable(cfg);
      if (!resolved) return undefined;

      const raw = await this.request(doc, pos, cfg, resolved, token);
      if (raw === undefined) return undefined;
      // 取值后再比一次版本：模型响应期间用户可能已经继续输入
      if (doc.version !== v0 || token.isCancellationRequested) return undefined;

      const cleaned = postProcess(raw.text, linePrefix, cfg.multiLine);
      if (!cleaned) return undefined;

      this.cache.set(cacheKey, cleaned);
      this.failureStreak = 0;
      this.deps.record?.({
        provider: resolved.provider,
        ...(resolved.model !== undefined ? { model: resolved.model } : {}),
        promptTokens: raw.promptTokens,
        completionTokens: raw.completionTokens,
      });
      return cleaned;
    } catch (e) {
      log.debug({ err: e instanceof Error ? e.message : String(e) }, 'completion failed (silent)');
      return undefined;
    }
  }

  /** 解析可用 provider；无凭证时静默 60s（A5 / A10） */
  private resolveUsable(cfg: CompletionConfig): ResolvedCompletionProvider | undefined {
    const t = this.now();
    if (t < this.disabledUntil || t < this.pausedUntil) return undefined;

    const resolved = this.deps.resolveProvider(cfg);
    if (!resolved) return undefined;
    if (!resolved.usable) {
      // 不发请求、不弹提示（无 key 是常见状态，弹窗会变成骚扰）
      this.disabledUntil = t + NO_CREDENTIAL_COOLDOWN_MS;
      log.debug({ provider: resolved.provider.id }, 'completion skipped: no usable credentials');
      return undefined;
    }
    return resolved;
  }

  private cacheKey(doc: DocLike, pos: PosLike, linePrefix: string, cfg: CompletionConfig): string {
    const slices = collectContext(doc, pos, cfg);
    // 上文的**内容**参与 key（不是长度）：只用长度会让“同构代码块”（复制粘贴的
    // `it(...)`、模板化 index.ts）互相命中，把别的文件的补全插到当前光标处。
    // 文件路径也参与：跨文件复用同一条补全没有意义（`replaceLength` 是按当前行算的）。
    const material = [
      doc.uri?.fsPath ?? doc.fileName ?? 'untitled',
      doc.languageId,
      cfg.modelLevel,
      cfg.maxTokens,
      cfg.multiLine ? '1' : '0',
      linePrefix.slice(-400),
      slices.suffix.slice(0, 200),
      createHash('sha1').update(slices.prefix).digest('hex'),
    ].join('|');
    return createHash('sha1').update(material).digest('hex');
  }

  /**
   * 发一次请求并聚合文本。
   *
   * - `stream_restart` 必须清空已累积文本（否则重试会把同一段内容交付两次）；
   * - 只认 `text_delta`，`reasoning_delta` 一律忽略（显式关思考后本不该出现）；
   * - 被取消时返回 undefined 且**不产生计费**（A3）。
   */
  private async request(
    doc: DocLike,
    pos: PosLike,
    cfg: CompletionConfig,
    resolved: ResolvedCompletionProvider,
    token: TokenLike,
  ): Promise<{ text: string; promptTokens: number; completionTokens: number } | undefined> {
    const { messages } = buildCompletionPrompt(doc, pos, cfg);
    const ac = new AbortController();
    const cancelSub = token.onCancellationRequested(() => ac.abort());
    const timer = setTimeout(() => ac.abort(), cfg.timeoutMs);

    let text = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let failed = false;

    try {
      const options: CreateMessageOptions = {
        messages,
        maxTokens: cfg.maxTokens,
        temperature: 0,
        signal: ac.signal,
        // 必传（A9）：不传会走 Provider 自身配置，reasoning 模型会把 128 token 烧在思考上
        thinking: 'off',
        reasoningEffort: 'low',
      };
      for await (const ev of resolved.provider.createMessage(options)) {
        if (ev.type === 'text_delta') {
          text += ev.text;
        } else if (ev.type === 'stream_restart') {
          text = '';
          promptTokens = 0;
          completionTokens = 0;
        } else if (ev.type === 'usage') {
          promptTokens = ev.promptTokens;
          completionTokens = ev.completionTokens;
        } else if (ev.type === 'error') {
          failed = true;
          this.noteFailure(ev.error.retryable);
        }
      }
    } finally {
      clearTimeout(timer);
      cancelSub.dispose();
    }

    // 超时（`timer` → `abort`）也算丢弃：provider 可能忽略 signal 把流跑完，
    // 那份文本是迟到的，显示出来会“跳一下”，且 CHANGELOG 已声明超时不计费。
    if (ac.signal.aborted) return undefined;
    if (token.isCancellationRequested) return undefined;
    if (failed && !text) return undefined;
    if (!text) {
      // 空输出不视为失败（模型只是判断此处不需要补全）
      return undefined;
    }
    return {
      text,
      promptTokens: promptTokens || 0,
      completionTokens: completionTokens || 0,
    };
  }

  /** 429/5xx：退避 5s；连续 3 次 → 冷却 10 分钟（到期自动恢复，不永久停用） */
  private noteFailure(retryable: boolean): void {
    if (!retryable) return;
    this.failureStreak += 1;
    this.pausedUntil = this.now() + 5_000;
    if (this.failureStreak >= 3) {
      this.disabledUntil = this.now() + FAILURE_COOLDOWN_MS;
      this.deps.notify?.('补全已暂停 10 分钟（上游持续限流）');
    }
  }
}

/**
 * 快速闸门：注释/字符串里不补全。
 *
 * 只做行内廉价判断（**不做词法分析**）：`getWordRangeAtPosition` 返回的是"光标处单词范围"，
 * 与词法上下文无关；要真判断注释/字符串得引 `executeHoverProvider` 之类的高延迟调用，不值。
 * 宁可偶尔在注释里补一次，也不能让每次按键都多一跳 RPC。
 */
export function isCommentOrUnbalancedQuote(linePrefix: string): boolean {
  const t = linePrefix.trimStart();
  if (/^(\/\/|\/\*|\*|#)/.test(t)) return true; // 行注释 / 块注释行 / Python 注释
  if (/^\s*"""/.test(linePrefix)) return true;
  // 引号计数为奇数 = 光标在字符串里（只统计裸引号，不算转义）
  const unescaped = linePrefix.replace(/\\['"`]/g, '');
  for (const q of ['"', "'", '`']) {
    const count = unescaped.split(q).length - 1;
    if (count % 2 === 1) return true;
  }
  return false;
}

// ─────────── 默认依赖（真实 provider / 真实记账） ───────────

/**
 * 解析本次补全使用的 provider（§A.3.7，零新增 API）。
 *
 * `modelLevel` 指向的档位**可能根本没注册**：注册侧 `readLevelConfig` 在 provider 为空时
 * 对 L2/L3 返回 undefined，于是 `xxx:llm:L2` 不存在、`get()` 必返 undefined。
 * 此时必须显式降级到 `getDefaultProvider('llm')`，不能假设它存在。
 */
export function resolveCompletionProvider(
  cfg: CompletionConfig,
): ResolvedCompletionProvider | undefined {
  const registry = getProviderRegistry();
  const config = vscode.workspace.getConfiguration('devSeeker');
  const raw = registry.readRawLevelSettings(config, 'llm', cfg.modelLevel);
  // `readRawLevelSettings` 不做 trim（makeInspectors 原样返回），而注册侧是 trim 过的：
  // 用户只输了空格时必须视为"未配置"。
  const providerType = (raw.provider ?? '').trim();

  let provider: IProvider | undefined;
  if (providerType) {
    const id = getLevelProviderId(providerType as ProviderType, cfg.modelLevel, 'llm');
    provider = registry.get(id);
  }
  provider ??= registry.getDefaultProvider('llm');
  if (!provider) return undefined;

  const model = (raw.model ?? '').trim() || undefined;
  return {
    provider,
    usable: registry.hasUsableCredentials(provider.id),
    ...(providerType ? { model } : {}),
  };
}

/** 默认记账：走进程级 CostTracker 门面（面板没开也能记账） */
export function recordCompletionCost(info: {
  provider: IProvider;
  model?: string;
  promptTokens: number;
  completionTokens: number;
}): void {
  try {
    getCostTrackerRef().record(
      info.provider.id,
      { promptTokens: info.promptTokens, completionTokens: info.completionTokens },
      info.provider.pricing,
      {
        operation: 'completion',
        ...(info.model !== undefined ? { model: info.model } : {}),
      },
    );
  } catch (e) {
    log.debug({ err: e instanceof Error ? e.message : String(e) }, 'completion cost record failed');
  }
}

/** 构造一个用真实 provider / 真实配置 / 真实记账的引擎 */
export function createCompletionEngine(): CompletionEngine {
  return new CompletionEngine({
    getConfig: () => {
      const config = vscode.workspace.getConfiguration('devSeeker');
      const general = readGeneralPrefs(config);
      const cfg = readCompletionConfig((k, d) => config.get(k, d as never));
      // 总开关以 general-prefs 为准（面板 Switch / VS Code 设置 / 命令写的是同一个键）
      return { ...cfg, enabled: cfg.enabled && general.completions };
    },
    resolveProvider: (cfg) => resolveCompletionProvider(cfg),
    record: recordCompletionCost,
    notify: (text) => {
      void vscode.window.setStatusBarMessage(`[DevSeeker] ${text}`, 4000);
    },
  });
}

// ─────────── VS Code 适配层 ───────────

/** 引擎结果 → VS Code 的补全项（A8：range 必须显式给，且首尾同行） */
export function toInlineCompletionItem(
  result: ProvidedCompletion,
  position: vscode.Position,
): vscode.InlineCompletionItem {
  const start =
    result.replaceLength > 0
      ? new vscode.Position(position.line, Math.max(0, position.character - result.replaceLength))
      : position;
  // range 缺省语义是"光标处的单词"（@types/vscode:5363），不传会把 `cons|ole` 补成
  // `consconsole.log`；且 range 必须首尾同行（:5347-5348）。
  return new vscode.InlineCompletionItem(
    result.text,
    new vscode.Range(start, position),
  );
}

function countSelections(): number {
  return vscode.window.activeTextEditor?.selections.length ?? 1;
}

function makeProvider(engine: CompletionEngine): vscode.InlineCompletionItemProvider {
  return {
    async provideInlineCompletionItems(document, position, context, token) {
      try {
        // 多光标/多选区时语义不明，直接不补（否则会在每个光标各发一次请求）
        if (countSelections() > 1) return undefined;
        const result = await engine.provide(
          document as unknown as DocLike,
          { line: position.line, character: position.character },
          token as unknown as TokenLike,
          { triggerKind: context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke ? 'invoke' : 'automatic' },
        );
        if (!result) return undefined;
        // 只返回 1 条（方案明确不做多候选切换）
        return [toInlineCompletionItem(result, position)];
      } catch (e) {
        log.debug({ err: e instanceof Error ? e.message : String(e) }, 'provideInlineCompletionItems failed');
        return undefined;
      }
    },
  };
}

/**
 * 注册补全：provider **本身**按开关注册/注销（关掉 = 零开销），并挂上总开关命令。
 *
 * 为什么不在回调里 `if (!enabled) return`：那样 provider 仍在每次输入时被调用，
 * 只是快速返回——用户关掉开关后仍要付出调用成本，与"关掉即零开销"的承诺不符。
 */
export function registerInlineCompletion(context: vscode.ExtensionContext): vscode.Disposable {
  const engine = createCompletionEngine();
  let providerDisposable: vscode.Disposable | undefined;

  const isEnabled = (): boolean => {
    const config = vscode.workspace.getConfiguration('devSeeker');
    return readGeneralPrefs(config).completions;
  };

  const sync = (): void => {
    const enabled = isEnabled();
    if (enabled && !providerDisposable) {
      providerDisposable = vscode.languages.registerInlineCompletionItemProvider(
        { pattern: '**/*' },
        makeProvider(engine),
      );
      log.info('inline completion provider registered');
    } else if (!enabled && providerDisposable) {
      providerDisposable.dispose();
      providerDisposable = undefined;
      engine.resetSession();
      log.info('inline completion provider disposed (disabled)');
    }
  };

  sync();

  const configSub = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('devSeeker.general.completions')) sync();
  });

  const toggleCmd = vscode.commands.registerCommand('devSeeker.completion.toggle', async () => {
    const config = vscode.workspace.getConfiguration('devSeeker');
    const { applyGeneralPref, pickConfigTarget } = await import('./general-prefs.js');
    const next = !readGeneralPrefs(config).completions;
    // 与面板 Switch 写同一个键、同一个 scope 规则（命令与 UI 同源）
    const res = await applyGeneralPref(
      { field: 'completions', value: next },
      {
        get: (key: string, dflt?: unknown) => config.get(key, dflt as never),
        inspect: (key: string) => config.inspect(key),
        update: (section: string, value: boolean, target?: vscode.ConfigurationTarget) =>
          config.update(section, value, target ?? pickConfigTarget(config, section)),
      } as unknown as WritableConfig,
    );
    const text = res.prefs.completions ? '行内补全：已开启' : '行内补全：已关闭';
    void vscode.window.setStatusBarMessage(`[DevSeeker] ${text}`, 2000);
  });

  context.subscriptions.push(toggleCmd);

  return {
    dispose() {
      configSub.dispose();
      providerDisposable?.dispose();
      providerDisposable = undefined;
    },
  };
}
